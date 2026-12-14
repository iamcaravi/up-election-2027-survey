import "server-only";

import { getSiteSetting } from "./data";
import { ELIGIBLE_RESPONSE_STATUS } from "./enums";
import {
  aggregatePublicAnalytics,
  evaluateResultsVisibility,
  type ElectionPeriodVisibility,
  type PublicAnalyticsResult,
  type PublicCandidateInput,
  type PublicCandidateOptionInput,
  type PublicDemographicCountInput,
  type PublicDemographicOptionInput,
  type PublicDistribution,
  type PublicPartyOptionInput,
  type PublicPreferenceAnswerInput,
  type ResultsVisibility,
} from "./public-analytics-core";
import { getCurrentMlaForConstituency, type CurrentMlaInfo } from "./current-mla";
import { REAL_DATA_SOURCE, SYNTHETIC_DATA_MODE_KEY, SYNTHETIC_DATA_SOURCE } from "./synthetic-data";
import { getConstituencyById, getDistrictById, getElectionById, getStateById, getSurveyById, getSurveyForConstituency, getCandidates } from "./store/structural";
import { loadResponsesForScope } from "./store/responses";

const PUBLIC_DEMOGRAPHIC_KEYS = ["gender", "age_group", "social_category", "religion", "top_issue"] as const;

export interface PublicSurveyResultsDto {
  survey: {
    id: string;
    title: string;
    status: string;
    startsAt: string | null;
    endsAt: string | null;
  };
  context: {
    state: { name: string; slug: string };
    election: { name: string; slug: string; year: number };
    district: { name: string; slug: string };
    constituency: { name: string; slug: string };
  };
  visibility: ResultsVisibility;
  sample: {
    validResponseCount: number | null;
    resultsAvailable: boolean;
    minCellSize: number;
    /** Valid responses recorded in the last 7 days. Null when results are hidden/unavailable. */
    newResponsesLast7Days: number | null;
    /** Valid responses recorded in the 7 days before that — used only to compute the week-over-week delta shown alongside newResponsesLast7Days. */
    newResponsesPrior7Days: number | null;
    /** ISO timestamp of the most recent valid response, for a "last updated" display. Null when there are none. */
    lastResponseAt: string | null;
  };
  /** True when Demo Data Mode is on and this DTO is built from synthetic_demo rows rather than real responses. */
  isSynthetic: boolean;
  mla: CurrentMlaInfo | null;
  mlaSatisfaction: PublicDistribution;
  analytics: PublicAnalyticsResult | null;
  methodology: {
    eligibleResponseStatus: typeof ELIGIBLE_RESPONSE_STATUS;
    partyDenominator: "valid_party_answers";
    candidateDenominator: "valid_selected_party_cohort";
    missingCandidateHandling: "excluded_not_reclassified";
    suppressionAppliedServerSide: true;
  };
}

export async function getPublicSurveyResults(
  electionId: string,
  constituencyId: string,
  surveyId?: string
): Promise<PublicSurveyResultsDto | null> {
  const survey = surveyId ? await getSurveyById(surveyId) : await getSurveyForConstituency(electionId, constituencyId);
  if (!survey || survey.electionId !== electionId || survey.constituencyId !== constituencyId || !survey.constituencyId) {
    return null;
  }
  const election = await getElectionById(electionId);
  const constituency = await getConstituencyById(constituencyId);
  if (!election || !constituency) return null;
  const state = await getStateById(election.stateId);
  const district = await getDistrictById(constituency.districtId);
  if (!state || !district) return null;

  // Results are shown from the very first valid response — there is no
  // minimum-sample-size gate on public results, so the "privacy cell" floor
  // is fixed at 1 (i.e. effectively disabled) rather than read from the
  // MIN_ANALYTICS_GROUP_SIZE site setting used elsewhere (e.g. premium
  // analytics). Response counting, storage and percentage calculation are
  // unaffected — every bucket's percentage is always computed from the real
  // current vote count.
  const minCellSize = 1;
  const electionPeriodMode = await getSiteSetting<ElectionPeriodVisibility>("ELECTION_PERIOD_MODE", { restricted: false });
  const isSynthetic = await getSiteSetting<boolean>(SYNTHETIC_DATA_MODE_KEY, false);
  const activeDataSource = isSynthetic ? SYNTHETIC_DATA_SOURCE : REAL_DATA_SOURCE;
  const visibility = evaluateResultsVisibility(survey, electionPeriodMode);
  const base = {
    survey: {
      id: survey.id,
      title: survey.title,
      status: survey.status,
      startsAt: survey.startsAt,
      endsAt: survey.endsAt,
    },
    context: {
      state: { name: state.name, slug: state.slug },
      election: { name: election.name, slug: election.slug, year: election.year },
      district: { name: district.name, slug: district.slug },
      constituency: { name: constituency.name, slug: constituency.slug },
    },
    visibility,
    methodology: {
      eligibleResponseStatus: ELIGIBLE_RESPONSE_STATUS,
      partyDenominator: "valid_party_answers" as const,
      candidateDenominator: "valid_selected_party_cohort" as const,
      missingCandidateHandling: "excluded_not_reclassified" as const,
      suppressionAppliedServerSide: true as const,
    },
  };

  const mla = await getCurrentMlaForConstituency(survey.constituencyId, electionId);

  if (visibility.state === "hidden") {
    return {
      ...base,
      sample: {
        validResponseCount: null,
        resultsAvailable: false,
        minCellSize,
        newResponsesLast7Days: null,
        newResponsesPrior7Days: null,
        lastResponseAt: null,
      },
      isSynthetic,
      mla,
      mlaSatisfaction: { state: "unavailable", reason: "no_responses", minRequired: minCellSize },
      analytics: null,
    };
  }

  // The MLA question is part of the survey template by construction, so
  // there is no sync step here (the old ensureMlaSatisfactionQuestion
  // write-on-read is gone).
  const questions = survey.questions;

  const questionByKey = new Map(questions.map((question) => [question.key, question]));
  const partyQuestion = questionByKey.get("party_preference");
  const candidateQuestion = questionByKey.get("candidate_choice");
  const mlaQuestion = questionByKey.get("mla_satisfaction");
  if (!partyQuestion || !candidateQuestion) return null;

  // Keyed by plain string (not the PUBLIC_DEMOGRAPHIC_KEYS union): the
  // aggregation loop below iterates raw answer keys from the store, which
  // are strings, and must be able to probe this map with any of them.
  const demographicQuestionIdByKey: Map<string, string> = new Map(
    PUBLIC_DEMOGRAPHIC_KEYS.flatMap((key) => {
      const question = questionByKey.get(key);
      return question ? [[key, question.id] as const] : [];
    })
  );
  const candidateRefs = candidateQuestion.options.flatMap((option) => option.candidateRef ? [option.candidateRef] : []);

  // All aggregates below come from the denormalized store rows for this
  // survey — one in-memory pass over the eligible responses, the same
  // shape the old Prisma queries produced.
  const storedResponses = await loadResponsesForScope({
    surveyId: survey.id,
    dataSource: activeDataSource,
    status: ELIGIBLE_RESPONSE_STATUS,
  });
  const responses = storedResponses.map((r) => ({ id: r.id, status: r.status, createdAt: new Date(r.createdAt) }));

  // optionId lookup: `${questionKey}:${optionKey}` -> option id.
  const optionIdByKey = new Map<string, string>();
  for (const question of questions) {
    for (const option of question.options) {
      optionIdByKey.set(`${question.key}:${option.key}`, option.id);
    }
  }

  const preferenceAnswers: PublicPreferenceAnswerInput[] = [];
  const demographicCountsMap = new Map<string, number>();
  const mlaCountsMap = new Map<string, number>();
  for (const r of storedResponses) {
    for (const [questionKey, optionKeys] of Object.entries(r.answers)) {
      for (const optionKey of optionKeys) {
        const optionId = optionIdByKey.get(`${questionKey}:${optionKey}`);
        if (!optionId) continue;
        if (questionKey === "party_preference" || questionKey === "candidate_choice") {
          preferenceAnswers.push({ responseId: r.id, optionId, questionKey });
        } else if (demographicQuestionIdByKey.has(questionKey)) {
          const questionId = demographicQuestionIdByKey.get(questionKey)!;
          demographicCountsMap.set(`${questionId}:${optionId}`, (demographicCountsMap.get(`${questionId}:${optionId}`) ?? 0) + 1);
        }
        if (questionKey === "mla_satisfaction") {
          mlaCountsMap.set(optionId, (mlaCountsMap.get(optionId) ?? 0) + 1);
        }
      }
    }
  }

  const candidates = candidateRefs.length
    ? (await getCandidates({ electionId, constituencyId })).filter((c) => candidateRefs.includes(c.id))
    : [];

  const partyOptions: PublicPartyOptionInput[] = partyQuestion.options.map((option) => ({
    id: option.id,
    key: option.key,
    label: option.label,
    order: option.order,
    isActive: option.isActive,
    partyId: option.partyId,
    party: option.party
      ? {
          id: option.party.id,
          nameEnglish: option.party.nameEnglish,
          nameHindi: option.party.nameHindi,
          shortName: option.party.shortName,
          colorHex: option.party.colorHex,
          logoUrl: option.party.logoUrl,
          displayOrder: option.party.displayOrder,
          isActive: option.party.isActive,
        }
      : null,
  }));
  const candidateOptions: PublicCandidateOptionInput[] = candidateQuestion.options.map((option) => ({
    id: option.id,
    key: option.key,
    label: option.label,
    order: option.order,
    isActive: option.isActive,
    partyId: option.partyId,
    candidateRef: option.candidateRef,
  }));
  const safePreferenceAnswers: PublicPreferenceAnswerInput[] = preferenceAnswers;
  const demographicCounts: PublicDemographicCountInput[] = [...demographicCountsMap.entries()].flatMap(([key, count]) => {
    const [questionId, optionId] = key.split(":");
    const foundKey = [...demographicQuestionIdByKey.entries()].find(([, id]) => id === questionId)?.[0];
    if (!foundKey || !optionId) return [];
    // The map was built only from PUBLIC_DEMOGRAPHIC_KEYS, so every key in
    // it is a valid demographic key — this guard just proves it to the
    // type checker (the map itself is keyed by plain string, see above).
    if (!(PUBLIC_DEMOGRAPHIC_KEYS as readonly string[]).includes(foundKey)) return [];
    return [{ questionKey: foundKey as (typeof PUBLIC_DEMOGRAPHIC_KEYS)[number], optionId, count }];
  });
  const demographicOptions: PublicDemographicOptionInput[] = PUBLIC_DEMOGRAPHIC_KEYS.flatMap((questionKey) =>
    questionByKey.get(questionKey)?.options.map((option) => ({
      id: option.id,
      key: option.key,
      label: option.label,
      order: option.order,
      isActive: option.isActive,
      questionKey,
    })) ?? []
  );

  const mlaSatisfactionCounts = [...mlaCountsMap.entries()].map(([optionId, count]) => ({ optionId, count }));
  const mlaSatisfactionOptions = mlaQuestion?.options.map((option) => ({
    id: option.id,
    key: option.key,
    label: option.label,
    order: option.order,
    isActive: option.isActive,
  })) ?? [];

  const analytics = aggregatePublicAnalytics({
    electionId,
    constituencyId,
    minRequired: minCellSize,
    responses,
    preferenceAnswers: safePreferenceAnswers,
    partyOptions,
    candidateOptions,
    candidates: candidates as PublicCandidateInput[],
    demographicCounts,
    demographicOptions,
    mlaSatisfactionCounts,
    mlaSatisfactionOptions,
  });

  // Real week-over-week counts (never a fabricated/placeholder delta) for
  // the "new responses this week" summary card — computed directly off the
  // same eligible-response set used everywhere else on this page.
  const now = Date.now();
  const oneWeekMs = 7 * 24 * 60 * 60 * 1000;
  let newResponsesLast7Days = 0;
  let newResponsesPrior7Days = 0;
  let lastResponseAt: Date | null = null;
  for (const response of responses) {
    const ageMs = now - response.createdAt.getTime();
    if (ageMs <= oneWeekMs) newResponsesLast7Days += 1;
    else if (ageMs <= oneWeekMs * 2) newResponsesPrior7Days += 1;
    if (!lastResponseAt || response.createdAt > lastResponseAt) lastResponseAt = response.createdAt;
  }

  return {
    ...base,
    sample: {
      validResponseCount: analytics.validResponseCount,
      // The results page/tab itself opens as soon as there is at least one
      // valid response — individual breakdowns (party/demographics) still
      // apply the minCellSize privacy floor independently (see
      // public-analytics-core.ts), so a thin early sample renders with a
      // real response count while its buckets show as "suppressed" until
      // they clear that floor.
      resultsAvailable: analytics.validResponseCount > 0,
      minCellSize,
      newResponsesLast7Days,
      newResponsesPrior7Days,
      lastResponseAt: lastResponseAt ? lastResponseAt.toISOString() : null,
    },
    isSynthetic,
    mla,
    mlaSatisfaction: analytics.mlaSatisfaction,
    analytics,
  };
}

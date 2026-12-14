import "server-only";
import { getMinCellSize } from "./analytics-privacy";
import { getAllElections, getSurveyById, getSurveyForConstituency, getOptionMeta, getPartyById } from "./store/structural";
import { loadResponsesForScope, loadResponsesForElection } from "./store/responses";
import type { StoredResponse } from "./store/types";
import type { SurveyRecord } from "./store/types";

export interface OptionTally {
  key: string;
  label: string;
  count: number;
  pct: number;
  colorHex?: string;
  candidateId?: string;
  partyId?: string;
}

export interface QuestionResult {
  questionKey: string;
  label: string;
  total: number;
  sufficientSample: boolean;
  minRequired: number;
  options: OptionTally[];
}

// Re-exported thin wrapper — analytics-privacy.ts is now the single source
// of truth for the suppression threshold; kept as a local name so the rest
// of this file (unchanged) doesn't need touching.
const getMinGroupSize = getMinCellSize;

/** Party colour for an option that carries a partyId but no nested party
 *  record (candidate options are built that way). */
async function partyColorHex(partyId: string | null | undefined): Promise<string | undefined> {
  if (!partyId) return undefined;
  const party = await getPartyById(partyId);
  return party?.colorHex ?? undefined;
}

async function tallyQuestion(surveyId: string, questionKey: string): Promise<QuestionResult | null> {
  const survey = await getSurveyById(surveyId);
  if (!survey) return null;
  const question = survey.questions.find((q) => q.key === questionKey);
  if (!question) return null;

  const minRequired = await getMinGroupSize();

  const responses = await loadResponsesForScope({ surveyId, status: "VALID" });
  const counts = new Map<string, number>();
  let total = 0;
  for (const r of responses) {
    for (const key of r.answers[questionKey] ?? []) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total += 1;
    }
  }

  const options: OptionTally[] = [];
  for (const o of question.options.filter((o) => o.key !== "prefer_not_to_say")) {
    options.push({
      key: o.key,
      label: o.label,
      count: counts.get(o.key) ?? 0,
      pct: total > 0 ? Math.round(((counts.get(o.key) ?? 0) / total) * 1000) / 10 : 0,
      colorHex: o.party?.colorHex ?? (await partyColorHex(o.partyId)),
      partyId: o.partyId ?? undefined,
      candidateId: o.candidateRef ?? undefined,
    });
  }
  options.sort((a, b) => b.count - a.count);

  return {
    questionKey,
    label: question.label,
    total,
    sufficientSample: total >= minRequired,
    minRequired,
    options,
  };
}

// electionId is required scoping: a constituency can in principle have more
// than one active survey across different elections (e.g. an Assembly and a
// Lok Sabha election both active at once), and results must never mix them.
export async function getConstituencyResults(constituencyId: string, electionId: string) {
  const survey = await getSurveyForConstituency(electionId, constituencyId);
  if (!survey) return null;

  const [candidateResult, partyResult, issueResult] = await Promise.all([
    tallyQuestion(survey.id, "candidate_choice"),
    tallyQuestion(survey.id, "party_preference"),
    tallyQuestion(survey.id, "top_issue"),
  ]);

  const responses = await loadResponsesForScope({ surveyId: survey.id, status: "VALID" });
  let latest: string | null = null;
  for (const r of responses) {
    if (!latest || r.createdAt > latest) latest = r.createdAt;
  }

  return {
    surveyId: survey.id,
    candidateResult,
    partyResult,
    issueResult,
    lastUpdated: latest ? new Date(latest) : null,
  };
}

export const DEMOGRAPHIC_DIMENSIONS = ["age_group", "gender", "social_category", "religion"] as const;
export type DemographicDimension = (typeof DEMOGRAPHIC_DIMENSIONS)[number];

export interface DemographicBreakdown {
  dimension: DemographicDimension;
  groups: Array<{
    groupKey: string;
    groupLabel: string;
    total: number;
    sufficientSample: boolean;
    minRequired: number;
    candidateOptions: OptionTally[];
    partyOptions: OptionTally[];
  }>;
}

/** VALID responses across every currently-active election (homepage /
 *  cross-state rollups). */
async function loadValidResponsesForActiveElections(): Promise<StoredResponse[]> {
  const elections = (await getAllElections()).filter((e) => e.isActive);
  const out: StoredResponse[] = [];
  for (const election of elections) {
    out.push(...(await loadResponsesForElection(election.id, { status: "VALID" })));
  }
  return out;
}

function tallyTopIssues(
  responses: StoredResponse[],
  limit: number,
  minRequired: number
): { total: number; sufficientSample: boolean; minRequired: number; issues: { key: string; label: string; count: number; pct: number }[] } {
  const counts = new Map<string, { label: string; count: number }>();
  let total = 0;
  for (const r of responses) {
    for (const key of r.answers.top_issue ?? []) {
      total += 1;
      if (key === "other") continue;
      const cur = counts.get(key) ?? { label: key, count: 0 };
      cur.count += 1;
      counts.set(key, cur);
    }
  }
  const sorted = Array.from(counts.entries())
    .map(([key, v]) => ({ key, label: v.label, count: v.count, pct: total ? Math.round((v.count / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
  return { total, sufficientSample: total >= minRequired, minRequired, issues: sorted };
}

// electionId is required scoping — without it this aggregates "top issue"
// answers across every election in every state, which is never the intended
// meaning of "statewide" despite the function's name (kept for the one
// election it was originally written against; a true multi-election
// statewide rollup would need to aggregate per-election explicitly).
export async function getStatewideTopIssues(electionId: string, limit = 6) {
  const minRequired = await getMinGroupSize();
  const responses = await loadResponsesForElection(electionId, { status: "VALID" });
  const result = tallyTopIssues(responses, limit, minRequired);
  // Labels come from the option metadata (same labels the survey shows),
  // not the raw key — the old version read them from the SurveyOption rows.
  for (const issue of result.issues) {
    const meta = await getOptionMeta("top_issue", issue.key);
    if (meta) issue.label = meta.label;
  }
  return result;
}

// Cross-state variant of getStatewideTopIssues: aggregates "top_issue"
// answers across every currently-active election rather than one. Used only
// by the homepage's "चुनावी मुद्दे" section, which has no single election to
// scope to. Kept as a separate function rather than changing the existing
// one's signature/behavior, since other callers depend on the single-election
// version exactly as it is.
export async function getTopIssuesOverall(limit = 6) {
  const minRequired = await getMinGroupSize();
  const responses = await loadValidResponsesForActiveElections();
  const result = tallyTopIssues(responses, limit, minRequired);
  for (const issue of result.issues) {
    const meta = await getOptionMeta("top_issue", issue.key);
    if (meta) issue.label = meta.label;
  }
  return result;
}

// Maps each homepage "मुद्दे जो मायने रखते हैं" card (src/components/home/
// IssuesSection.tsx) to the real Q2 top_issue option key(s) (src/lib/enums.ts
// DEFAULT_ISSUES) it aggregates. The two taxonomies are intentionally
// different — the homepage shows a small set of broad editorial categories,
// Q2 asks a longer specific list — so this mapping (not label-text matching)
// is the one place they're reconciled. `null` means there is no Q2 option
// this homepage card can honestly be backed by; that card shows a
// "no data source" state rather than a fabricated number. "mahangai" and
// "other" have no homepage card at all — their responses are still counted
// in the shared total, just not surfaced under any single card.
const HOMEPAGE_ISSUE_SOURCE_MAP: Record<string, string[] | null> = {
  rojgar: ["rojgar"],
  shiksha: ["shiksha"],
  kisan: ["krishi"],
  swasthya: ["swasthya"],
  infra: ["sadak", "bijli", "pani", "parivahan", "jal_nikasi"],
  kanoon: ["kanoon_vyavastha"],
  vikas: null,
  samajik_nyay: null,
};

export interface HomepageIssueStats {
  // Every valid Q2 (top_issue) answer across all active elections/surveys —
  // the shared denominator for every card's percentage.
  total: number;
  // One entry per HOMEPAGE_ISSUE_SOURCE_MAP key. `null` = no live Q2 source
  // (vikas/samajik_nyay) — render as "no data source", never a number.
  percentages: Record<string, number | null>;
}

export async function getHomepageIssueStats(): Promise<HomepageIssueStats> {
  const responses = await loadValidResponsesForActiveElections();

  const counts = new Map<string, number>();
  let total = 0;
  for (const r of responses) {
    for (const key of r.answers.top_issue ?? []) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total += 1;
    }
  }

  const percentages: Record<string, number | null> = {};
  for (const [cardKey, sourceKeys] of Object.entries(HOMEPAGE_ISSUE_SOURCE_MAP)) {
    if (!sourceKeys || total === 0) {
      percentages[cardKey] = null;
      continue;
    }
    const sum = sourceKeys.reduce((acc, key) => acc + (counts.get(key) ?? 0), 0);
    percentages[cardKey] = (sum / total) * 100;
  }

  return { total, percentages };
}

export async function getConstituencyDemographicBreakdown(
  constituencyId: string,
  electionId: string,
  dimension: DemographicDimension,
  target: "candidate_choice" | "party_preference" = "candidate_choice"
): Promise<DemographicBreakdown | null> {
  const survey: SurveyRecord | null = await getSurveyForConstituency(electionId, constituencyId);
  if (!survey) return null;

  const minRequired = await getMinGroupSize();

  const dimensionQuestion = survey.questions.find((q) => q.key === dimension);
  const targetQuestion = survey.questions.find((q) => q.key === target);
  if (!dimensionQuestion || !targetQuestion) return null;

  const responses = await loadResponsesForScope({ surveyId: survey.id, status: "VALID" });

  const dimensionMeta = new Map(dimensionQuestion.options.map((o) => [o.key, o]));
  const targetMeta = new Map(targetQuestion.options.map((o) => [o.key, o]));

  // response -> selected dimension option key (prefer_not_to_say excluded)
  const responseToGroup = new Map<string, { key: string; label: string }>();
  for (const r of responses) {
    const dimKey = r.answers[dimension]?.[0];
    if (!dimKey || dimKey === "prefer_not_to_say") continue;
    const opt = dimensionMeta.get(dimKey);
    if (opt) responseToGroup.set(r.id, { key: dimKey, label: opt.label });
  }

  const groupTally = new Map<string, { label: string; total: number; counts: Map<string, number> }>();
  for (const r of responses) {
    const group = responseToGroup.get(r.id);
    if (!group) continue;
    for (const targetKey of r.answers[target] ?? []) {
      if (!groupTally.has(group.key)) {
        groupTally.set(group.key, { label: group.label, total: 0, counts: new Map() });
      }
      const g = groupTally.get(group.key)!;
      g.total += 1;
      g.counts.set(targetKey, (g.counts.get(targetKey) ?? 0) + 1);
    }
  }

  const groups = [];
  for (const [groupKey, g] of groupTally.entries()) {
    const options: OptionTally[] = [];
    for (const [optionKey, count] of g.counts.entries()) {
      const opt = targetMeta.get(optionKey);
      options.push({
        key: opt?.key ?? optionKey,
        label: opt?.label ?? "?",
        count,
        pct: g.total > 0 ? Math.round((count / g.total) * 1000) / 10 : 0,
        colorHex: opt?.party?.colorHex ?? (await partyColorHex(opt?.partyId)),
        partyId: opt?.partyId ?? undefined,
      });
    }
    options.sort((a, b) => b.count - a.count);

    groups.push({
      groupKey,
      groupLabel: g.label,
      total: g.total,
      sufficientSample: g.total >= minRequired,
      minRequired,
      candidateOptions: target === "candidate_choice" ? options : [],
      partyOptions: target === "party_preference" ? options : [],
    });
  }

  return { dimension, groups };
}

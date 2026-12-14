import "server-only";

import { getSiteSetting } from "./data";
import { ELIGIBLE_RESPONSE_STATUS, MLA_SATISFACTION_OPTIONS } from "./enums";
import { protectPublicCells, type PublicDistribution } from "./public-analytics-core";
import { REAL_DATA_SOURCE, SYNTHETIC_DATA_MODE_KEY, SYNTHETIC_DATA_SOURCE } from "./synthetic-data";
import { getConstituenciesForState, getElectionById, getOptionMeta, getStateById } from "./store/structural";
import { loadResponsesForElection } from "./store/responses";

// A statewide (Uttar-Pradesh-wide) view of survey sentiment: the same
// party-preference + demographic distributions as a single constituency's
// results (public-survey-results.ts), but pooled across every constituency
// survey belonging to one election. There is no per-constituency candidate
// breakdown here — candidates are constituency-scoped and don't aggregate
// meaningfully at state level.
const STATEWIDE_DEMOGRAPHIC_KEYS = ["gender", "age_group", "religion", "top_issue"] as const;
type StatewideDemographicKey = (typeof STATEWIDE_DEMOGRAPHIC_KEYS)[number];

export interface PublicStatewideResultsDto {
  election: { name: string; slug: string; year: number };
  state: { name: string; slug: string };
  /** Present only when this DTO was scoped to one district (see the
   *  `district` param of getPublicStatewideResults) — every count/
   *  distribution below is then pooled across just that district's
   *  constituencies instead of the whole state. */
  district: { id: string; name: string; slug: string } | null;
  sample: {
    validResponseCount: number;
    resultsAvailable: boolean;
    minCellSize: number;
    /** Valid responses recorded in the last 7 days. */
    newResponsesLast7Days: number;
    /** Valid responses recorded in the 7 days before that — used only for the week-over-week delta. */
    newResponsesPrior7Days: number;
    /** ISO timestamp of the most recent valid response across the state. Null when there are none. */
    lastResponseAt: string | null;
  };
  /** Total constituencies belonging to this state (real count, not an estimate). */
  totalConstituencies: number;
  /** Distinct constituencies with at least one valid response so far. */
  respondingConstituencyCount: number;
  /** True when Demo Data Mode is on and this DTO is built from synthetic_demo rows rather than real responses. */
  isSynthetic: boolean;
  partyPreference: PublicDistribution;
  demographics: Record<StatewideDemographicKey, PublicDistribution>;
  mlaSatisfaction: PublicDistribution;
}

export async function getPublicStatewideResults(
  electionId: string,
  district?: { id: string; name: string; slug: string }
): Promise<PublicStatewideResultsDto | null> {
  const nowMs = Date.now();

  const election = await getElectionById(electionId);
  if (!election) return null;
  const state = await getStateById(election.stateId);
  if (!state) return null;

  // Same as public-survey-results.ts: statewide (or district-scoped) results
  // show from the first valid response, with no minimum-sample-size gate.
  const minRequired = 1;
  const isSynthetic = await getSiteSetting<boolean>(SYNTHETIC_DATA_MODE_KEY, false);
  const activeDataSource = isSynthetic ? SYNTHETIC_DATA_SOURCE : REAL_DATA_SOURCE;
  // When `district` is passed, every count below narrows from "every
  // constituency in the state" to "every constituency in that one district" —
  // the same aggregation logic, just pooled over a smaller constituency set.
  const constituencyScope = district ? { districtId: district.id } : undefined;

  const oneWeekMs = 7 * 24 * 60 * 60 * 1000;
  const oneWeekAgo = new Date(nowMs - oneWeekMs);
  const twoWeeksAgo = new Date(nowMs - 2 * oneWeekMs);

  // One in-memory pass over the election's eligible responses — the same
  // rows the old Prisma queries produced, aggregated here instead of SQL.
  const storedResponses = await loadResponsesForElection(electionId, {
    dataSource: activeDataSource,
    status: ELIGIBLE_RESPONSE_STATUS,
  });
  const scopedResponses = constituencyScope
    ? await filterByDistrict(storedResponses, constituencyScope.districtId)
    : storedResponses;

  const validResponseCount = scopedResponses.length;
  const lastResponseAt = scopedResponses.length
    ? new Date(scopedResponses.reduce((m, r) => (r.createdAt > m ? r.createdAt : m), scopedResponses[0].createdAt))
    : null;
  const newResponsesLast7Days = scopedResponses.filter((r) => new Date(r.createdAt) >= oneWeekAgo).length;
  const newResponsesPrior7Days = scopedResponses.filter((r) => {
    const t = new Date(r.createdAt);
    return t >= twoWeeksAgo && t < oneWeekAgo;
  }).length;

  const partyAnswers: PartyAnswerRow[] = [];
  const demographicAnswers: (DemographicAnswerRow & { questionKey: string })[] = [];
  const mlaSatisfactionAnswers: MlaSatisfactionAnswerRow[] = [];
  for (const r of scopedResponses) {
    for (const [questionKey, optionKeys] of Object.entries(r.answers)) {
      for (const optionKey of optionKeys) {
        const meta = await getOptionMeta(questionKey, optionKey);
        if (!meta) continue;
        if (questionKey === "party_preference") {
          partyAnswers.push({
            option: {
              key: optionKey,
              label: meta.label,
              order: meta.order,
              partyId: meta.party ? `party:${optionKey}` : null,
              party: meta.party
                ? {
                    nameEnglish: meta.party.nameEnglish,
                    nameHindi: meta.party.nameHindi,
                    shortName: meta.party.shortName,
                    colorHex: meta.party.colorHex,
                    logoUrl: meta.party.logoUrl,
                    displayOrder: meta.party.displayOrder,
                    isActive: true,
                  }
                : null,
            },
          });
        } else if ((STATEWIDE_DEMOGRAPHIC_KEYS as readonly string[]).includes(questionKey)) {
          demographicAnswers.push({ questionKey, option: { key: optionKey, label: meta.label, order: meta.order } });
        } else if (questionKey === "mla_satisfaction") {
          mlaSatisfactionAnswers.push({ option: { key: optionKey, label: meta.label, order: meta.order } });
        }
      }
    }
  }

  const stateConstituencies = await getConstituenciesForState(election.stateId);
  const totalConstituencies = constituencyScope
    ? stateConstituencies.filter((c) => c.districtId === constituencyScope.districtId).length
    : stateConstituencies.length;
  const respondingConstituencyCount = new Set(scopedResponses.map((r) => r.constituencyId)).size;

  const partyPreference = buildPartyDistribution(partyAnswers, minRequired);

  const demographics = Object.fromEntries(
    STATEWIDE_DEMOGRAPHIC_KEYS.map((key) => [
      key,
      buildDemographicDistribution(
        demographicAnswers.filter((a) => a.questionKey === key),
        minRequired
      ),
    ])
  ) as Record<StatewideDemographicKey, PublicDistribution>;

  const mlaSatisfaction = buildMlaSatisfactionDistribution(mlaSatisfactionAnswers, minRequired);

  const result: PublicStatewideResultsDto = {
    election: { name: election.name, slug: election.slug, year: election.year },
    state: { name: state.name, slug: state.slug },
    district: district ?? null,
    sample: {
      validResponseCount,
      resultsAvailable: validResponseCount > 0,
      minCellSize: minRequired,
      newResponsesLast7Days,
      newResponsesPrior7Days,
      lastResponseAt: lastResponseAt ? lastResponseAt.toISOString() : null,
    },
    totalConstituencies,
    respondingConstituencyCount,
    isSynthetic,
    partyPreference,
    demographics,
    mlaSatisfaction,
  };

  return result;
}

interface PartyAnswerRow {
  option: {
    key: string;
    label: string;
    order: number;
    partyId: string | null;
    party: { nameEnglish: string; nameHindi: string | null; shortName: string; colorHex: string; logoUrl: string | null; displayOrder: number; isActive: boolean } | null;
  } | null;
}

/** Narrows stored responses to one district via their constituency. */
async function filterByDistrict(
  rows: import("./store/types").StoredResponse[],
  districtId: string
): Promise<import("./store/types").StoredResponse[]> {
  const { getConstituencyById } = await import("./store/structural");
  const out: import("./store/types").StoredResponse[] = [];
  const districtByConstituency = new Map<string, string>();
  for (const r of rows) {
    let d = districtByConstituency.get(r.constituencyId);
    if (d === undefined) {
      const c = await getConstituencyById(r.constituencyId);
      d = c?.districtId ?? "";
      districtByConstituency.set(r.constituencyId, d);
    }
    if (d === districtId) out.push(r);
  }
  return out;
}

function buildPartyDistribution(rows: PartyAnswerRow[], minRequired: number): PublicDistribution {
  if (rows.length === 0) return { state: "unavailable", reason: "no_responses", minRequired };

  const counts = new Map<string, { label: string; nameHindi: string | null; logoUrl: string | null; colorHex: string | null; displayOrder: number; partyId: string | null; count: number }>();
  for (const row of rows) {
    const option = row.option;
    if (!option) continue;
    // Group by party identity when linked to a real Party row (active only);
    // special options (other/undecided) group by their own key instead.
    if (option.partyId && !option.party?.isActive) continue;
    const groupKey = option.partyId ?? option.key;
    const existing = counts.get(groupKey);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(groupKey, {
        label: option.party?.nameEnglish ?? option.label,
        nameHindi: option.party?.nameHindi ?? null,
        logoUrl: option.party?.logoUrl ?? null,
        colorHex: option.party?.colorHex ?? null,
        displayOrder: option.party?.displayOrder ?? option.order,
        partyId: option.partyId,
        count: 1,
      });
    }
  }

  const cells = Array.from(counts.entries())
    .map(([key, value]) => ({
      key,
      label: value.label,
      nameHindi: value.nameHindi,
      logoUrl: value.logoUrl,
      colorHex: value.colorHex,
      partyId: value.partyId,
      displayOrder: value.displayOrder,
      count: value.count,
    }))
    .sort((a, b) => b.count - a.count);

  const denominator = cells.reduce((sum, cell) => sum + cell.count, 0);
  if (denominator === 0) return { state: "unavailable", reason: "no_answers", minRequired };
  if (denominator < minRequired) return { state: "suppressed", minRequired };

  return {
    state: "available",
    denominator,
    minRequired,
    buckets: protectPublicCells(cells, denominator, minRequired),
  };
}

interface DemographicAnswerRow {
  option: { key: string; label: string; order: number } | null;
}

function buildDemographicDistribution(rows: DemographicAnswerRow[], minRequired: number): PublicDistribution {
  if (rows.length === 0) return { state: "unavailable", reason: "no_responses", minRequired };

  const counts = new Map<string, { label: string; order: number; count: number }>();
  for (const row of rows) {
    const option = row.option;
    if (!option) continue;
    const existing = counts.get(option.key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(option.key, { label: option.label, order: option.order, count: 1 });
    }
  }

  const cells = Array.from(counts.entries()).map(([key, value]) => ({
    key,
    label: value.label,
    displayOrder: value.order,
    count: value.count,
  }));

  const denominator = cells.reduce((sum, cell) => sum + cell.count, 0);
  if (denominator === 0) return { state: "unavailable", reason: "no_answers", minRequired };
  if (denominator < minRequired) return { state: "suppressed", minRequired };

  return {
    state: "available",
    denominator,
    minRequired,
    buckets: protectPublicCells(cells, denominator, minRequired),
  };
}

interface MlaSatisfactionAnswerRow {
  option: { key: string; label: string; order: number } | null;
}

function buildMlaSatisfactionDistribution(rows: MlaSatisfactionAnswerRow[], minRequired: number): PublicDistribution {
  if (rows.length === 0) return { state: "unavailable", reason: "no_responses", minRequired };

  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.option) continue;
    counts.set(row.option.key, (counts.get(row.option.key) ?? 0) + 1);
  }

  const cells = MLA_SATISFACTION_OPTIONS.map((opt, index) => ({
    key: opt.key,
    label: opt.label,
    colorHex: opt.colorHex,
    displayOrder: index + 1,
    count: counts.get(opt.key) ?? 0,
  }));

  const denominator = cells.reduce((sum, cell) => sum + cell.count, 0);
  if (denominator === 0) return { state: "unavailable", reason: "no_answers", minRequired };
  if (denominator < minRequired) return { state: "suppressed", minRequired };

  return {
    state: "available",
    denominator,
    minRequired,
    buckets: protectPublicCells(cells, denominator, minRequired),
  };
}


// Public data readers — now backed by the GitHub store (src/lib/store/)
// instead of Prisma. Every exported function keeps its old signature and
// return shape (including Date objects for DateTime fields, and the
// `_count` / nested-relation shapes callers already use), so pages and API
// routes change nothing. Admin-only flows that still need Prisma keep
// importing it directly; this module no longer does.

import "server-only";
import { getSetting } from "./store/settings";
import {
  getActiveElectionForState,
  getAllCandidates,
  getAllConstituencies,
  getAllDistricts,
  getAllParties,
  getAllStates,
  getConstituenciesForDistrict,
  getConstituenciesForElection as storeConstituenciesForElection,
  getConstituenciesForState,
  getConstituencyById,
  getConstituencyBySlug as storeConstituencyBySlug,
  getDistrictById,
  getDistrictBySlug as storeDistrictBySlug,
  getDistrictsForState,
  getElectionById,
  getElectionBySlug,
  getStateById,
  getStateBySlug as storeStateBySlug,
  getSurveyForConstituency,
  isElectionConstituencyActive,
} from "./store/structural";
import { loadAllResponses, loadResponsesForScope } from "./store/responses";
import { getSearchTerms } from "./search-normalization";
import type { ConstituencyRecord, DistrictRecord, ElectionRecord, StateRecord } from "./store/types";

// ── Date compatibility ────────────────────────────────────────────────────
// Prisma returned Date objects for DateTime columns; the store holds ISO
// strings. Convert at the boundary so no caller can tell the difference.

function asDate(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
}

function withRowDates<T extends { createdAt: string; updatedAt: string }>(row: T): T & { createdAt: Date; updatedAt: Date } {
  return { ...row, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt) };
}

function withStateDates(row: StateRecord) {
  return withRowDates(row);
}

function withElectionDates(row: ElectionRecord) {
  return { ...withRowDates(row), electionDate: asDate(row.electionDate) };
}

function withDistrictDates(row: DistrictRecord) {
  return withRowDates(row);
}

function withConstituencyDates(row: ConstituencyRecord) {
  return withRowDates(row);
}

async function countResponsesByConstituency(): Promise<Map<string, number>> {
  const all = await loadAllResponses();
  const map = new Map<string, number>();
  for (const r of all) map.set(r.constituencyId, (map.get(r.constituencyId) ?? 0) + 1);
  return map;
}

async function countValidResponsesByConstituency(): Promise<Map<string, number>> {
  const all = await loadAllResponses();
  const map = new Map<string, number>();
  for (const r of all) {
    if (r.status !== "VALID") continue;
    map.set(r.constituencyId, (map.get(r.constituencyId) ?? 0) + 1);
  }
  return map;
}

export async function getHomeStats() {
  const [parties, responses] = await Promise.all([getAllParties(), loadAllResponses()]);
  const { getStructureCounts } = await import("./store/structural");
  const counts = await getStructureCounts();
  return {
    states: counts.states,
    constituencies: counts.constituencies,
    districts: counts.districts,
    responses: responses.filter((r) => r.status === "VALID").length,
    activeSurveys: counts.activeSurveys,
    parties: parties.filter((p) => p.isActive).length,
  };
}

export async function getStates() {
  const states = await getAllStates();
  const out = [];
  for (const state of states) {
    const districts = await getDistrictsForState(state.id);
    const constituencies = await getConstituenciesForState(state.id);
    const elections = await getElectionsForState(state.id);
    out.push({
      ...withStateDates(state),
      _count: { districts: districts.length, constituencies: constituencies.length },
      elections,
    });
  }
  return out;
}

export async function getStateBySlug(slug: string) {
  const state = await storeStateBySlug(slug);
  return state ? withStateDates(state) : null;
}

export async function getElectionsForState(stateId: string) {
  const { getAllElections } = await import("./store/structural");
  const elections = (await getAllElections()).filter((e) => e.stateId === stateId && e.isActive);
  elections.sort((a, b) => b.year - a.year);
  return elections.map(withElectionDates);
}

// Resolves the state, then either the named election (by slug) or, if
// omitted, the most recent active election for that state.
export async function getStateAndElection(stateSlug: string, electionSlug?: string) {
  const state = await storeStateBySlug(stateSlug);
  if (!state) return null;

  const election = electionSlug
    ? await getElectionBySlug(state.id, electionSlug)
    : await getActiveElectionForState(state.id);

  if (!election || election.stateId !== state.id) return { state: withStateDates(state), election: null };
  return { state: withStateDates(state), election: withElectionDates(election) };
}

export async function getDistricts(stateSlug: string) {
  const state = await storeStateBySlug(stateSlug);
  if (!state) return { state: null, districts: [] };
  const districts = await getDistrictsForState(state.id);
  const out = [];
  for (const d of districts) {
    const constituencies = await getConstituenciesForDistrict(d.id);
    out.push({ ...withDistrictDates(d), _count: { constituencies: constituencies.length } });
  }
  return { state: withStateDates(state), districts: out };
}

// Districts with total survey-response counts across their constituencies —
// used for the state map explorer.
export async function getDistrictsWithResponseCounts(stateSlug: string) {
  const state = await storeStateBySlug(stateSlug);
  if (!state) return { state: null, districts: [] };
  const districts = await getDistrictsForState(state.id);
  const counts = await countResponsesByConstituency();
  const out = [];
  for (const d of districts) {
    const constituencies = await getConstituenciesForDistrict(d.id);
    out.push({
      slug: d.slug,
      name: d.name,
      constituencyCount: constituencies.length,
      responseCount: constituencies.reduce((sum, c) => sum + (counts.get(c.id) ?? 0), 0),
    });
  }
  return { state: withStateDates(state), districts: out };
}

// District detail, scoped to a state and (when provided) a specific election
// — only constituencies with an active ElectionConstituency link to that
// election are returned, so a constituency that isn't actually contesting
// this election never bleeds into the page.
export async function getDistrictBySlug(stateSlug: string, slug: string, electionId?: string) {
  const state = await storeStateBySlug(stateSlug);
  if (!state) return null;
  const district = await storeDistrictBySlug(state.id, slug);
  if (!district) return null;
  let constituencies = await getConstituenciesForDistrict(district.id);
  if (electionId) {
    const kept: ConstituencyRecord[] = [];
    for (const c of constituencies) {
      if (await isElectionConstituencyActive(electionId, c.id)) kept.push(c);
    }
    constituencies = kept;
  }
  const counts = await countResponsesByConstituency();
  const candidates = await getAllCandidates();
  const candidateCounts = new Map<string, number>();
  for (const c of candidates) candidateCounts.set(c.constituencyId, (candidateCounts.get(c.constituencyId) ?? 0) + 1);
  return {
    ...withDistrictDates(district),
    constituencies: constituencies.map((c) => ({
      ...withConstituencyDates(c),
      _count: { surveyResponses: counts.get(c.id) ?? 0, candidates: candidateCounts.get(c.id) ?? 0 },
    })),
  };
}

// Constituency detail, scoped to a state and (optionally) a specific
// election. When electionSlug is omitted, the state's current active
// election is used so existing single-election callers keep working.
export async function getConstituencyBySlug(stateSlug: string, slug: string, electionSlug?: string) {
  const state = await storeStateBySlug(stateSlug);
  if (!state) return null;

  const constituency = await storeConstituencyBySlug(state.id, slug);
  if (!constituency) return null;

  const district = await getDistrictById(constituency.districtId);
  if (!district) return null;

  const election = electionSlug
    ? await getElectionBySlug(state.id, electionSlug)
    : await getActiveElectionForState(state.id);

  // A constituency that exists in this state but isn't actually contesting
  // this election (no active ElectionConstituency link) must not resolve —
  // callers should treat this as "not found" rather than render empty data.
  if (election) {
    const membership = await isElectionConstituencyActive(election.id, constituency.id);
    if (!membership) return null;
  }

  // Single return shape (district/state always present, election null when
  // there is no active election): callers access c.district.name /
  // c.state.slug unconditionally, as they did with the old Prisma include.
  const allCandidates = await getAllCandidates();
  const candidates = election
    ? allCandidates
        .filter((c) => c.constituencyId === constituency.id && c.electionId === election.id && c.isActive)
        .sort((a, b) => {
          if (a.confidenceScore === null && b.confidenceScore !== null) return 1;
          if (a.confidenceScore !== null && b.confidenceScore === null) return -1;
          if (a.confidenceScore !== null && b.confidenceScore !== null && a.confidenceScore !== b.confidenceScore)
            return a.confidenceScore.localeCompare(b.confidenceScore);
          return a.name.localeCompare(b.name);
        })
    : [];
  const candidatePartyById = new Map((await getAllParties()).map((p) => [p.id, p]));
  const candidatesWithParty = candidates.map((c) => ({
    ...withRowDates(c),
    party: c.partyId ? candidatePartyById.get(c.partyId) ?? null : null,
  }));
  const survey = election ? await getSurveyForConstituency(election.id, constituency.id) : null;
  const surveys = survey ? [survey] : [];
  const responses = await loadResponsesForScope({ constituencyId: constituency.id });
  const responseCount = responses.filter((r) => surveys.some((s) => s.id === r.surveyId)).length;

  return {
    ...withConstituencyDates(constituency),
    district: withDistrictDates(district),
    state: withStateDates(state),
    election: election ? withElectionDates(election) : null,
    candidates: candidatesWithParty,
    surveys,
    _count: { surveyResponses: responseCount },
  };
}

// Every state's current active election, keyed by stateId — used to resolve
// an /elections/[slug] segment for search results and trending lists without
// hard-coding any one state's election.
async function getActiveElectionSlugsByState(): Promise<Map<string, string>> {
  const { getAllElections } = await import("./store/structural");
  const elections = (await getAllElections()).filter((e) => e.isActive);
  elections.sort((a, b) => b.year - a.year);
  const map = new Map<string, string>();
  for (const e of elections) {
    if (!map.has(e.stateId)) map.set(e.stateId, e.slug);
  }
  return map;
}

// Scoped to a single state — trending must never rank constituencies from
// different states against each other. Sorts/limits in memory (940 rows).
// All constituencies actively contesting a given election, across every
// district — scoped via ElectionConstituency so a constituency that exists
// in the state but isn't part of this election never appears.
export async function getConstituenciesForElection(electionId: string) {
  const constituencies = await storeConstituenciesForElection(electionId);
  const counts = await countResponsesByConstituency();
  const candidates = await getAllCandidates();
  const candidateCounts = new Map<string, number>();
  for (const c of candidates) candidateCounts.set(c.constituencyId, (candidateCounts.get(c.constituencyId) ?? 0) + 1);
  const districtById = new Map((await getAllDistricts()).map((d) => [d.id, d]));
  const out = [];
  for (const c of constituencies) {
    const district = districtById.get(c.districtId);
    if (!district) continue;
    out.push({
      ...withConstituencyDates(c),
      district: withDistrictDates(district),
      _count: { surveyResponses: counts.get(c.id) ?? 0, candidates: candidateCounts.get(c.id) ?? 0 },
    });
  }
  return out;
}

export async function getTrendingConstituencies(stateId: string, limit = 6) {
  const constituencies = await getConstituenciesForState(stateId);
  const counts = await countResponsesByConstituency();
  const electionSlugsByState = await getActiveElectionSlugsByState();
  const ranked = constituencies
    .filter((c) => (counts.get(c.id) ?? 0) > 0)
    .sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))
    .slice(0, limit);
  const out = [];
  for (const c of ranked) {
    const district = await getDistrictById(c.districtId);
    const state = await getStateById(c.stateId);
    out.push({
      ...withConstituencyDates(c),
      district: district ? withDistrictDates(district) : null,
      state: state ? withStateDates(state) : null,
      _count: { surveyResponses: counts.get(c.id) ?? 0 },
      electionSlug: electionSlugsByState.get(c.stateId) ?? null,
    });
  }
  return out;
}

export async function searchAll(query: string) {
  const terms = getSearchTerms(query);
  if (!terms.length) return { districts: [], constituencies: [], candidates: [] };

  const { getAllDistricts, getAllConstituencies } = await import("./store/structural");
  const [allDistricts, allConstituencies, allCandidates, electionSlugsByState] = await Promise.all([
    getAllDistricts(),
    getAllConstituencies(),
    getAllCandidates(),
    getActiveElectionSlugsByState(),
  ]);

  const matchesTerms = (text: string) => {
    const lower = text.toLowerCase();
    return terms.some((t) => lower.includes(t.toLowerCase()));
  };

  const districts = allDistricts.filter((d) => matchesTerms(d.name) || matchesTerms(d.slug)).slice(0, 6);
  const nameMatchedConstituencies = allConstituencies
    .filter((c) => matchesTerms(c.name) || matchesTerms(c.slug))
    .slice(0, 10);
  const candidates = allCandidates
    .filter((c) => c.isActive && matchesTerms(c.name))
    .slice(0, 8);

  // A matched district's own constituencies belong under it in the hierarchy,
  // even when their names don't themselves contain the query text.
  const matchedDistrictIds = districts.map((d) => d.id);
  const districtConstituencies = allConstituencies.filter((c) => matchedDistrictIds.includes(c.districtId));

  const seenConstituencyIds = new Set<string>();
  const constituencies = [...nameMatchedConstituencies, ...districtConstituencies].filter((c) => {
    if (seenConstituencyIds.has(c.id)) return false;
    seenConstituencyIds.add(c.id);
    return true;
  });

  const districtById = new Map(allDistricts.map((d) => [d.id, d]));
  const stateById = new Map((await getAllStates()).map((s) => [s.id, s]));
  const partyById = new Map((await getAllParties()).map((p) => [p.id, p]));
  const constituencyById = new Map(allConstituencies.map((c) => [c.id, c]));

  // Relations are resolved by construction: a row whose district/state
  // can't be found is dropped, so callers can access d.state.slug /
  // c.district.name unconditionally (as with the old Prisma includes).
  return {
    districts: districts.flatMap((d) => {
      const state = stateById.get(d.stateId);
      if (!state) return [];
      return [{ ...withDistrictDates(d), state: withStateDates(state), electionSlug: electionSlugsByState.get(d.stateId) ?? null }];
    }),
    constituencies: constituencies.flatMap((c) => {
      const district = districtById.get(c.districtId);
      const state = stateById.get(c.stateId);
      if (!district || !state) return [];
      return [
        {
          ...withConstituencyDates(c),
          district: withDistrictDates(district),
          state: withStateDates(state),
          electionSlug: electionSlugsByState.get(c.stateId) ?? null,
        },
      ];
    }),
    candidates: candidates.flatMap((c) => {
      const constituency = constituencyById.get(c.constituencyId);
      const district = constituency ? districtById.get(constituency.districtId) : undefined;
      const state = constituency ? stateById.get(constituency.stateId) : undefined;
      if (!constituency || !district || !state) return [];
      return [
        {
          ...withRowDates(c),
          constituency: {
            ...withConstituencyDates(constituency),
            district: withDistrictDates(district),
            state: withStateDates(state),
          },
          party: c.partyId ? partyById.get(c.partyId) ?? null : null,
          electionSlug: electionSlugsByState.get(constituency.stateId) ?? null,
        },
      ];
    }),
  };
}

export async function getFullSurveyForConstituency(constituencyId: string, electionId: string) {
  // The MLA question is part of the survey template by construction, so no
  // sync step is needed here (the old ensureMlaSatisfactionQuestion
  // write-on-read is gone).
  const survey = await getSurveyForConstituency(electionId, constituencyId);
  if (!survey) return null;
  return {
    ...survey,
    createdAt: new Date(survey.createdAt),
    updatedAt: new Date(survey.updatedAt),
    startsAt: asDate(survey.startsAt),
    endsAt: asDate(survey.endsAt),
  };
}

// Finds the election a constituency is actively contesting — used by admin
// flows (candidate creation, imports) where the election isn't explicit in
// the request but must still be recorded correctly.
export async function getActiveElectionForConstituency(constituencyId: string) {
  const constituency = await getConstituencyById(constituencyId);
  if (!constituency) return null;
  return getActiveElectionForState(constituency.stateId).then((e) => (e ? withElectionDates(e) : null));
}

// A small, real cross-state sample of active surveys for the homepage
// "जनता का मूड" section — state/election/district/constituency context plus
// a real (possibly zero) valid-response count. Never returns fabricated data;
// an empty array means the section should render its empty state.
export async function getFeaturedActiveSurveys(limit = 6) {
  const { getAllElections } = await import("./store/structural");
  const elections = await getAllElections();
  const validCounts = await countValidResponsesByConstituency();
  const items: Array<{
    id: string;
    title: string;
    stateName: string;
    stateSlug: string;
    electionSlug: string;
    electionName: string;
    districtName: string | null;
    constituencyName: string | null;
    constituencySlug: string | null;
    responseCount: number;
    createdAt: string;
  }> = [];
  for (const election of elections.filter((e) => e.isActive)) {
    const state = await getStateById(election.stateId);
    if (!state) continue;
    const { getSurveyRowsForElection } = await import("./store/structural");
    const rows = await getSurveyRowsForElection(election.id);
    for (const row of rows.filter((r) => r.isActive && r.status === "ACTIVE")) {
      const constituency = row.constituencyId ? await getConstituencyById(row.constituencyId) : null;
      const district = constituency ? await getDistrictById(constituency.districtId) : null;
      items.push({
        id: row.id,
        title: row.title,
        stateName: state.name,
        stateSlug: state.slug,
        electionSlug: election.slug,
        electionName: election.name,
        districtName: district?.name ?? null,
        constituencyName: constituency?.name ?? null,
        constituencySlug: constituency?.slug ?? null,
        responseCount: constituency ? validCounts.get(constituency.id) ?? 0 : 0,
        createdAt: row.createdAt,
      });
    }
  }
  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.stateSlug.localeCompare(b.stateSlug));
  return items.slice(0, limit).map(({ createdAt: _createdAt, ...rest }) => rest);
}

// Real, already-recorded 2022 result fields on Constituency (result2022Winner*),
// grouped by state and party — used for the homepage's historical-elections
// section. Never fabricated: constituencies with no recorded 2022 winner are
// simply excluded from the tally.
export async function getHistoricalWinnersSummary() {
  const { getAllConstituencies } = await import("./store/structural");
  const constituencies = await getAllConstituencies();
  const byState = new Map<string, { totalSeats: number; parties: Array<{ party: string; seats: number }> }>();
  for (const row of constituencies) {
    if (!row.result2022WinnerParty) continue;
    const entry = byState.get(row.stateId) ?? { totalSeats: 0, parties: [] };
    entry.totalSeats += 1;
    const party = entry.parties.find((p) => p.party === row.result2022WinnerParty);
    if (party) party.seats += 1;
    else entry.parties.push({ party: row.result2022WinnerParty, seats: 1 });
    byState.set(row.stateId, entry);
  }
  for (const entry of byState.values()) {
    entry.parties.sort((a, b) => b.seats - a.seats);
  }
  return byState;
}

export async function getSiteSetting<T = unknown>(key: string, fallback: T): Promise<T> {
  return getSetting<T>(key, fallback);
}

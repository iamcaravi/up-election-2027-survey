// Structural store — typed loaders over the `structure/*.json` files in
// the data repo (see src/lib/ghdb.ts for the read path). These mirror the
// return shapes the old src/lib/data.ts Prisma queries produced, so the
// public call sites change their data source without changing their shape.
//
// Surveys are NOT stored with their full question set: every survey shares
// the one standard template (structure/survey-template.json) and only its
// party options (per-state featured parties + the three canonical specials)
// and candidate options (eligible candidates for that election +
// constituency, resolved at read time) differ. buildSurvey() assembles the
// full SurveyRecord on read. That keeps the per-state survey files tiny
// (~150 bytes per survey instead of ~9 KB) and makes the template the
// single source of truth, exactly like createDefaultSurveyQuestions /
// syncCandidateChoiceOptions were on the Prisma side.

import "server-only";

import { readJsonFile } from "../ghdb";
import { MLA_SATISFACTION_OPTIONS, DEFAULT_ISSUES, AGE_GROUPS, GENDERS, SOCIAL_CATEGORIES, RELIGIONS } from "../enums";
import { orderPartiesForSurvey } from "../survey-template-data";
import type {
  CandidateRecord,
  ConstituencyRecord,
  DistrictRecord,
  ElectionConstituencyRecord,
  ElectionRecord,
  PartyRecord,
  SiteSettingRecord,
  StatePartyRecord,
  StateRecord,
  StructureMeta,
  SurveyOptionRecord,
  SurveyQuestionRecord,
  SurveyRecord,
} from "./types";

export interface SurveyTemplateFile {
  questions: Array<{
    key: string;
    label: string;
    type: "SINGLE_CHOICE" | "MULTIPLE_CHOICE" | "TEXT";
    required: boolean;
    allowSkip: boolean;
    order: number;
    options: Array<{ key: string; label: string; order: number; partyId: string | null; candidateRef: string | null }>;
  }>;
}

interface StructureFiles {
  meta: StructureMeta | null;
  states: StateRecord[];
  elections: ElectionRecord[];
  districts: DistrictRecord[];
  constituencies: ConstituencyRecord[];
  parties: PartyRecord[];
  stateParties: StatePartyRecord[];
  electionConstituencies: ElectionConstituencyRecord[];
  surveyTemplate: SurveyTemplateFile | null;
  candidates: CandidateRecord[];
  settings: SiteSettingRecord[];
}

let structureCache: StructureFiles | null = null;
const surveyFileCache = new Map<string, SurveyRow[]>();

/** Clears all structural caches (tests, and after an admin structure write). */
export function resetStructureCache(): void {
  structureCache = null;
  surveyFileCache.clear();
}

async function loadStructure(): Promise<StructureFiles> {
  if (structureCache) return structureCache;
  const [meta, states, elections, districts, constituencies, parties, stateParties, electionConstituencies, surveyTemplate, candidates, settings] =
    await Promise.all([
      readJsonFile<StructureMeta>("structure/meta.json"),
      readJsonFile<StateRecord[]>("structure/states.json"),
      readJsonFile<ElectionRecord[]>("structure/elections.json"),
      readJsonFile<DistrictRecord[]>("structure/districts.json"),
      readJsonFile<ConstituencyRecord[]>("structure/constituencies.json"),
      readJsonFile<PartyRecord[]>("structure/parties.json"),
      readJsonFile<StatePartyRecord[]>("structure/state-parties.json"),
      readJsonFile<ElectionConstituencyRecord[]>("structure/election-constituencies.json"),
      readJsonFile<SurveyTemplateFile>("structure/survey-template.json"),
      readJsonFile<CandidateRecord[]>("structure/candidates.json"),
      readJsonFile<SiteSettingRecord[]>("structure/settings.json"),
    ]);
  structureCache = {
    meta: meta ?? null,
    states: states ?? [],
    elections: elections ?? [],
    districts: districts ?? [],
    constituencies: constituencies ?? [],
    parties: parties ?? [],
    stateParties: stateParties ?? [],
    electionConstituencies: electionConstituencies ?? [],
    surveyTemplate: surveyTemplate ?? null,
    candidates: candidates ?? [],
    settings: settings ?? [],
  };
  return structureCache;
}

export async function getStructureMeta(): Promise<StructureMeta | null> {
  return (await loadStructure()).meta;
}

export async function getAllStates(): Promise<StateRecord[]> {
  const { states } = await loadStructure();
  return [...states].filter((s) => s.isActive).sort((a, b) => a.name.localeCompare(b.name));
}

export async function getStateBySlug(slug: string): Promise<StateRecord | null> {
  const { states } = await loadStructure();
  return states.find((s) => s.slug === slug) ?? null;
}

export async function getStateById(id: string): Promise<StateRecord | null> {
  const { states } = await loadStructure();
  return states.find((s) => s.id === id) ?? null;
}

export async function getAllElections(): Promise<ElectionRecord[]> {
  return (await loadStructure()).elections;
}

/** The state's current active election (most recent year), like resolveScope. */
export async function getActiveElectionForState(stateId: string): Promise<ElectionRecord | null> {
  const { elections } = await loadStructure();
  const actives = elections.filter((e) => e.stateId === stateId && e.isActive).sort((a, b) => b.year - a.year);
  return actives[0] ?? null;
}

export async function getElectionById(id: string): Promise<ElectionRecord | null> {
  const { elections } = await loadStructure();
  return elections.find((e) => e.id === id) ?? null;
}

export async function getElectionBySlug(stateId: string, slug: string): Promise<ElectionRecord | null> {
  const { elections } = await loadStructure();
  return elections.find((e) => e.stateId === stateId && e.slug === slug) ?? null;
}

export async function getAllDistricts(): Promise<DistrictRecord[]> {
  return (await loadStructure()).districts;
}

export async function getAllConstituencies(): Promise<ConstituencyRecord[]> {
  return (await loadStructure()).constituencies;
}

export async function getDistrictsForState(stateId: string): Promise<DistrictRecord[]> {
  const { districts } = await loadStructure();
  return districts.filter((d) => d.stateId === stateId).sort((a, b) => a.name.localeCompare(b.name));
}

export async function getDistrictBySlug(stateId: string, slug: string): Promise<DistrictRecord | null> {
  const { districts } = await loadStructure();
  return districts.find((d) => d.stateId === stateId && d.slug === slug) ?? null;
}

export async function getDistrictById(id: string): Promise<DistrictRecord | null> {
  const { districts } = await loadStructure();
  return districts.find((d) => d.id === id) ?? null;
}

export async function getConstituenciesForState(stateId: string): Promise<ConstituencyRecord[]> {
  const { constituencies } = await loadStructure();
  return constituencies.filter((c) => c.stateId === stateId).sort((a, b) => a.number - b.number);
}

export async function getConstituencyBySlug(stateId: string, slug: string): Promise<ConstituencyRecord | null> {
  const { constituencies } = await loadStructure();
  return constituencies.find((c) => c.stateId === stateId && c.slug === slug) ?? null;
}

export async function getConstituencyById(id: string): Promise<ConstituencyRecord | null> {
  const { constituencies } = await loadStructure();
  return constituencies.find((c) => c.id === id) ?? null;
}

export async function getConstituenciesForDistrict(districtId: string): Promise<ConstituencyRecord[]> {
  const { constituencies } = await loadStructure();
  return constituencies.filter((c) => c.districtId === districtId).sort((a, b) => a.number - b.number);
}

export async function getConstituenciesForElection(electionId: string): Promise<ConstituencyRecord[]> {
  const { electionConstituencies, constituencies } = await loadStructure();
  const ids = new Set(
    electionConstituencies.filter((ec) => ec.electionId === electionId && ec.isActive).map((ec) => ec.constituencyId)
  );
  return constituencies.filter((c) => ids.has(c.id)).sort((a, b) => a.number - b.number);
}

export async function isElectionConstituencyActive(electionId: string, constituencyId: string): Promise<boolean> {
  const { electionConstituencies } = await loadStructure();
  const link = electionConstituencies.find((ec) => ec.electionId === electionId && ec.constituencyId === constituencyId);
  return link?.isActive ?? false;
}

export async function getPartyByShortName(shortName: string): Promise<PartyRecord | null> {
  const { parties } = await loadStructure();
  return parties.find((p) => p.shortName.toLowerCase() === shortName.toLowerCase()) ?? null;
}

export async function getAllParties(): Promise<PartyRecord[]> {
  return (await loadStructure()).parties;
}

export async function getPartyBySlug(slug: string): Promise<PartyRecord | null> {
  const { parties } = await loadStructure();
  return parties.find((p) => p.slug === slug) ?? null;
}

export async function getPartyById(id: string): Promise<PartyRecord | null> {
  const { parties } = await loadStructure();
  return parties.find((p) => p.id === id) ?? null;
}

export interface SurveyPartyEntry {
  id: string;
  shortName: string;
  slug: string;
  displayOrder: number;
  isActive: boolean;
}

/** A state's public party list: featured parties + the three canonical specials, ordered (see survey-template-data.ts). */
export async function getStatePartiesForSurvey(stateId: string): Promise<SurveyPartyEntry[]> {
  const { stateParties, parties } = await loadStructure();
  const partyById = new Map(parties.map((p) => [p.id, p]));
  const featured = stateParties
    .filter((sp) => sp.stateId === stateId && sp.isFeatured)
    .map((sp) => partyById.get(sp.partyId))
    .filter((p): p is PartyRecord => !!p && p.isActive)
    .map((p) => ({ id: p.id, shortName: p.shortName, slug: p.slug, displayOrder: p.displayOrder, isActive: p.isActive }));
  const specials = parties
    .filter((p) => ["other", "nota", "undecided"].includes(p.slug) && p.isActive)
    .map((p) => ({ id: p.id, shortName: p.shortName, slug: p.slug, displayOrder: p.displayOrder, isActive: p.isActive }));
  return orderPartiesForSurvey([...featured, ...specials]);
}

export async function getSurveyTemplate(): Promise<SurveyTemplateFile | null> {
  return (await loadStructure()).surveyTemplate;
}

interface SurveyRow {
  id: string;
  electionId: string;
  constituencyId: string | null;
  title: string;
  description: string | null;
  type: string;
  status: "ACTIVE" | "DRAFT" | "CLOSED";
  isActive: boolean;
  startsAt: string | null;
  endsAt: string | null;
  minimumSampleSize: number | null;
  createdAt: string;
  updatedAt: string;
}

async function loadSurveyRowsForState(stateSlug: string): Promise<SurveyRow[]> {
  const cached = surveyFileCache.get(stateSlug);
  if (cached) return cached;
  const rows = (await readJsonFile<SurveyRow[]>(`structure/surveys/${stateSlug}.json`)) ?? [];
  surveyFileCache.set(stateSlug, rows);
  return rows;
}

export async function getSurveyRowsForState(stateSlug: string): Promise<SurveyRow[]> {
  return loadSurveyRowsForState(stateSlug);
}

/** Raw survey rows for an election (no question assembly — for id lookups). */
export async function getSurveyRowsForElection(electionId: string): Promise<SurveyRow[]> {
  const election = await getElectionById(electionId);
  if (!election) return [];
  const state = await getStateById(election.stateId);
  if (!state) return [];
  const rows = await loadSurveyRowsForState(state.slug);
  return rows.filter((r) => r.electionId === electionId);
}

export async function getAllCandidates(): Promise<CandidateRecord[]> {
  return (await loadStructure()).candidates;
}

export async function getCandidates(filter: {
  electionId?: string;
  constituencyId?: string;
  partyId?: string;
  status?: string;
  isActive?: boolean;
}): Promise<CandidateRecord[]> {
  const { candidates } = await loadStructure();
  return candidates.filter(
    (c) =>
      (filter.electionId === undefined || c.electionId === filter.electionId) &&
      (filter.constituencyId === undefined || c.constituencyId === filter.constituencyId) &&
      (filter.partyId === undefined || c.partyId === filter.partyId) &&
      (filter.status === undefined || c.status === filter.status) &&
      (filter.isActive === undefined || c.isActive === filter.isActive)
  );
}

export async function getCandidateById(id: string): Promise<CandidateRecord | null> {
  const { candidates } = await loadStructure();
  return candidates.find((c) => c.id === id) ?? null;
}

/**
 * Assembles the full survey for a constituency: template questions +
 * per-state party options + per-constituency candidate options (eligible
 * candidates only — DECLARED/LIKELY/POSSIBLE, active — mirroring
 * syncCandidateChoiceOptions). The MLA question is part of the template
 * by construction, so read paths never need to sync it (the old
 * ensureMlaSatisfactionQuestion write-on-read is gone).
 */
export async function buildSurvey(row: SurveyRow): Promise<SurveyRecord | null> {
  const template = await getSurveyTemplate();
  if (!template) return null;
  const election = await getElectionById(row.electionId);
  if (!election) return null;
  const stateId = election.stateId;
  const parties = await getStatePartiesForSurvey(stateId);
  const partyById = new Map((await getAllParties()).map((p) => [p.id, p]));

  let candidates: CandidateRecord[] = [];
  if (row.constituencyId) {
    const eligible = await getCandidates({ electionId: row.electionId, constituencyId: row.constituencyId, isActive: true });
    candidates = eligible
      .filter((c) => ["DECLARED", "LIKELY", "POSSIBLE"].includes(c.status))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  const questions: SurveyQuestionRecord[] = template.questions.map((q) => {
    let options: SurveyOptionRecord[] = q.options.map((o) => ({
      id: `option:question:${row.id}:${q.key}:${o.key}`,
      key: o.key,
      label: o.label,
      order: o.order,
      isActive: true,
      partyId: o.partyId,
      candidateRef: o.candidateRef,
      party: null,
    }));
    if (q.key === "party_preference") {
      options = parties.map((party, order) => ({
        id: `option:question:${row.id}:party_preference:${party.slug}`,
        key: party.slug,
        label: party.shortName,
        order,
        isActive: true,
        partyId: party.id,
        candidateRef: null,
        party: partyById.get(party.id) ?? null,
      }));
    }
    if (q.key === "candidate_choice") {
      const candidateOptions: SurveyOptionRecord[] = candidates.map((c, i) => ({
        id: `option:question:${row.id}:candidate_choice:${c.slug}`,
        key: c.slug,
        label: c.name,
        order: i,
        isActive: true,
        partyId: c.partyId,
        candidateRef: c.id,
        party: null,
      }));
      options = [...options, ...candidateOptions];
    }
    return {
      id: `question:${row.id}:${q.key}`,
      key: q.key,
      label: q.label,
      type: q.type,
      required: q.required,
      allowSkip: q.allowSkip,
      order: q.order,
      options,
    };
  });

  return {
    id: row.id,
    electionId: row.electionId,
    constituencyId: row.constituencyId,
    title: row.title,
    description: row.description,
    type: row.type,
    status: row.status,
    isActive: row.isActive,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    minimumSampleSize: row.minimumSampleSize,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    questions,
  };
}

export async function getSurveyForConstituency(electionId: string, constituencyId: string): Promise<SurveyRecord | null> {
  const election = await getElectionById(electionId);
  if (!election) return null;
  const state = await getStateById(election.stateId);
  if (!state) return null;
  const rows = await loadSurveyRowsForState(state.slug);
  const row = rows
    .filter((r) => r.electionId === electionId && r.constituencyId === constituencyId && r.isActive)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!row) return null;
  return buildSurvey(row);
}

export async function getSurveyById(id: string): Promise<SurveyRecord | null> {
  const { elections } = await loadStructure();
  for (const election of elections) {
    const state = await getStateById(election.stateId);
    if (!state) continue;
    const rows = await loadSurveyRowsForState(state.slug);
    const row = rows.find((r) => r.id === id);
    if (row) return buildSurvey(row);
  }
  return null;
}

/** Active surveys for an election (one per constituency, most recent first per constituency). */
export async function getActiveSurveysForElection(electionId: string): Promise<SurveyRecord[]> {
  const election = await getElectionById(electionId);
  if (!election) return [];
  const state = await getStateById(election.stateId);
  if (!state) return [];
  const rows = (await loadSurveyRowsForState(state.slug)).filter((r) => r.electionId === electionId && r.isActive && r.status === "ACTIVE");
  const out: SurveyRecord[] = [];
  for (const row of rows) {
    const built = await buildSurvey(row);
    if (built) out.push(built);
  }
  return out;
}

export async function getSiteSettingRows(): Promise<SiteSettingRecord[]> {
  return (await loadStructure()).settings;
}

/**
 * Option display metadata for the Dataset adapter (scoped-survey.ts):
 * label/order/party for one (questionKey, optionKey) pair, from the same
 * sources the seed used (enums + parties). Returns null for unknown keys.
 */
export async function getOptionMeta(
  questionKey: string,
  optionKey: string
): Promise<{ label: string; order: number; party: { slug: string; nameEnglish: string; nameHindi: string | null; shortName: string; colorHex: string; logoUrl: string | null; displayOrder: number } | null } | null> {
  if (questionKey === "party_preference") {
    const party = await getPartyBySlug(optionKey);
    if (!party) return null;
    return {
      label: party.shortName,
      order: party.displayOrder,
      party: { slug: party.slug, nameEnglish: party.nameEnglish, nameHindi: party.nameHindi, shortName: party.shortName, colorHex: party.colorHex, logoUrl: party.logoUrl, displayOrder: party.displayOrder },
    };
  }
  if (questionKey === "mla_satisfaction") {
    const idx = MLA_SATISFACTION_OPTIONS.findIndex((o) => o.key === optionKey);
    if (idx === -1) return null;
    return { label: MLA_SATISFACTION_OPTIONS[idx].label, order: idx, party: null };
  }
  if (questionKey === "top_issue") {
    const idx = DEFAULT_ISSUES.findIndex((o) => o.key === optionKey);
    if (idx === -1) return null;
    return { label: DEFAULT_ISSUES[idx].label, order: idx, party: null };
  }
  const demoDefs: Array<readonly { key: string; label: string }[]> = [AGE_GROUPS, GENDERS, SOCIAL_CATEGORIES, RELIGIONS];
  for (const def of demoDefs) {
    const idx = def.findIndex((o) => o.key === optionKey);
    if (idx !== -1) return { label: def[idx].label, order: idx, party: null };
  }
  if (optionKey === "prefer_not_to_say") return { label: "Prefer not to say", order: 999, party: null };
  return null;
}

/** Counts for the homepage stats + health check (no response data here). */
export async function getStructureCounts(): Promise<{
  states: number;
  constituencies: number;
  districts: number;
  activeSurveys: number;
  parties: number;
}> {
  const s = await loadStructure();
  let activeSurveys = 0;
  for (const state of s.states) {
    const rows = await loadSurveyRowsForState(state.slug);
    activeSurveys += rows.filter((r) => r.isActive).length;
  }
  return {
    states: s.states.filter((x) => x.isActive).length,
    constituencies: s.constituencies.length,
    districts: s.districts.length,
    activeSurveys,
    parties: s.parties.filter((p) => p.isActive).length,
  };
}

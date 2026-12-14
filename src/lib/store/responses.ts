// Response store — survey responses as monthly JSON files.
//   responses/YYYY-MM.json — denormalized StoredResponse rows
//   responses/index.json   — list of months that hold data
//   aggregates/<electionId>.json — precomputed summaries per election
//
// Reads: month files are loaded through ghdb (KV/in-memory cached) and
// filtered in memory — the same "load everything, aggregate in JS" shape
// the Prisma code already used (scoped-survey.ts), so the public numbers
// cannot drift from the old ones. At 5–70 responses/day a month file is
// ~175 KB/day, ~5 MB/month; the whole history stays small.
//
// Writes: read-modify-write on the current month file via the GitHub
// Contents API (SHA retry on 409, see ghdb.ts). Without GITHUB_TOKEN the
// write lands in the local `data/responses/` tree instead (local dev only
// — those files are gitignored and never committed). A submit never blocks
// on the aggregates rebuild: it runs async afterwards and only logs on
// failure.

import "server-only";

import { randomUUID } from "node:crypto";
import { readJsonFile, writeJsonFile, GhdbNotConfiguredError, getGhdbConfig } from "../ghdb";
import { getConstituencyById } from "./structural";
import type { ResponseMonthFile, StoredResponse } from "./types";

export function monthKeyFor(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthFilePath(month: string): string {
  return `responses/${month}.json`;
}

const INDEX_PATH = "responses/index.json";

interface ResponseIndex {
  months: string[];
}

const monthCache = new Map<string, StoredResponse[]>();

/** Clears the response caches (tests, and after a write). */
export function resetResponseCache(): void {
  monthCache.clear();
}

async function loadIndex(): Promise<string[]> {
  const index = await readJsonFile<ResponseIndex>(INDEX_PATH);
  if (index?.months?.length) return [...index.months].sort();
  // No index yet (pre-migration): probe from the first survey month to now.
  // Cheap locally (missing files return null fast); bounded by the index
  // being written on the first submit/migration.
  const months: string[] = [];
  const start = new Date(Date.UTC(2026, 8, 1)); // Sep 2026 — first surveys
  const now = new Date();
  for (let d = new Date(start); d <= now; d.setUTCMonth(d.getUTCMonth() + 1)) {
    months.push(monthKeyFor(d));
  }
  return months;
}

export async function loadMonthResponses(month: string): Promise<StoredResponse[]> {
  const cached = monthCache.get(month);
  if (cached) return cached;
  const file = await readJsonFile<ResponseMonthFile>(monthFilePath(month));
  const rows = file?.responses ?? [];
  monthCache.set(month, rows);
  return rows;
}

/** Every stored response across all months (cached per month). */
export async function loadAllResponses(): Promise<StoredResponse[]> {
  const months = await loadIndex();
  const chunks = await Promise.all(months.map((m) => loadMonthResponses(m)));
  return chunks.flat();
}

export interface ResponseScopeFilter {
  electionId?: string;
  stateId?: string;
  districtId?: string;
  constituencyId?: string;
  surveyId?: string;
  dataSource?: string;
  status?: "VALID" | "FLAGGED" | "REJECTED";
}

function constituencyMatches(
  r: StoredResponse,
  constituency: { stateId: string; districtId: string } | null,
  filter: ResponseScopeFilter
): boolean {
  if (filter.constituencyId && r.constituencyId !== filter.constituencyId) return false;
  if (!constituency) return false;
  if (filter.stateId && constituency.stateId !== filter.stateId) return false;
  if (filter.districtId && constituency.districtId !== filter.districtId) return false;
  return true;
}

/**
 * Responses for a scope, resolved through the constituency's state/district
 * (responses only store constituencyId). electionId filtering needs the
 * survey's election — resolved via the survey id prefix when available;
 * callers that already know the election pass constituencyIds instead.
 * NOTE: StoredResponse rows do not carry electionId; scope by
 * constituency/state/district/survey, and filter by electionId through
 * the survey map when it matters (see loadResponsesForElection).
 */
export async function loadResponsesForScope(filter: ResponseScopeFilter): Promise<StoredResponse[]> {
  const all = await loadAllResponses();
  const out: StoredResponse[] = [];
  const constituencyCache = new Map<string, { stateId: string; districtId: string } | null>();
  for (const r of all) {
    if (filter.surveyId && r.surveyId !== filter.surveyId) continue;
    if (filter.dataSource && r.dataSource !== filter.dataSource) continue;
    if (filter.status && r.status !== filter.status) continue;
    if (filter.constituencyId || filter.stateId || filter.districtId) {
      let c = constituencyCache.get(r.constituencyId);
      if (c === undefined) {
        const rec = await getConstituencyById(r.constituencyId);
        c = rec ? { stateId: rec.stateId, districtId: rec.districtId } : null;
        constituencyCache.set(r.constituencyId, c);
      }
      if (!constituencyMatches(r, c, filter)) continue;
    }
    out.push(r);
  }
  return out;
}

/** Responses for one election, via the election's survey rows. */
export async function loadResponsesForElection(
  electionId: string,
  opts: { dataSource?: string; status?: "VALID" | "FLAGGED" | "REJECTED" } = {}
): Promise<StoredResponse[]> {
  const { getSurveyRowsForElection } = await import("./structural");
  const rows = await getSurveyRowsForElection(electionId);
  const surveyIds = new Set(rows.map((s) => s.id));
  const all = await loadAllResponses();
  return all.filter(
    (r) =>
      surveyIds.has(r.surveyId) &&
      (opts.dataSource === undefined || r.dataSource === opts.dataSource) &&
      (opts.status === undefined || r.status === opts.status)
  );
}

/** The most recent duplicate: same survey + fingerprint within `withinMs`. */
export async function findRecentDuplicate(
  surveyId: string,
  fingerprintHash: string,
  withinMs: number
): Promise<StoredResponse | null> {
  const since = Date.now() - withinMs;
  const all = await loadAllResponses();
  let latest: StoredResponse | null = null;
  for (const r of all) {
    if (r.surveyId !== surveyId || r.fingerprint !== fingerprintHash) continue;
    if (Date.parse(r.createdAt) < since) continue;
    if (!latest || r.createdAt > latest.createdAt) latest = r;
  }
  return latest;
}

/** Burst-check counts: responses from an IP / IP+device since `sinceMs`. */
export async function countRecentResponses(opts: {
  ipHash?: string;
  fingerprint?: string;
  sinceMs: number;
}): Promise<number> {
  const since = Date.now() - opts.sinceMs;
  const all = await loadAllResponses();
  let n = 0;
  for (const r of all) {
    if (Date.parse(r.createdAt) < since) continue;
    if (opts.ipHash !== undefined && r.ipHash !== opts.ipHash) continue;
    if (opts.fingerprint !== undefined && r.fingerprint !== opts.fingerprint) continue;
    n++;
  }
  return n;
}

export interface CreateResponseInput {
  surveyId: string;
  constituencyId: string;
  status: "VALID" | "FLAGGED" | "REJECTED";
  dataSource: string;
  ipHash: string | null;
  fingerprint: string | null;
  flagReason: string | null;
  answers: Record<string, string[]>;
}

/** Appends one response to the current month file. Returns the stored row. */
export async function createResponse(input: CreateResponseInput): Promise<StoredResponse> {
  const now = new Date();
  const month = monthKeyFor(now);
  const row: StoredResponse = {
    id: randomUUID(),
    surveyId: input.surveyId,
    constituencyId: input.constituencyId,
    status: input.status,
    dataSource: input.dataSource,
    createdAt: now.toISOString(),
    ipHash: input.ipHash,
    fingerprint: input.fingerprint,
    flagReason: input.flagReason,
    answers: input.answers,
  };

  const file: ResponseMonthFile = {
    version: 1,
    month,
    responses: [...(await loadMonthResponses(month)), row],
  };

  const config = getGhdbConfig();
  if (config.token) {
    await writeJsonFile(monthFilePath(month), file, `responses: +1 ${month} (${input.dataSource}, ${input.status})`);
    // Keep the month index current (cheap no-op once the month is listed).
    const index = (await readJsonFile<ResponseIndex>(INDEX_PATH)) ?? { months: [] };
    if (!index.months.includes(month)) {
      index.months = [...index.months, month].sort();
      await writeJsonFile(INDEX_PATH, index, `responses: index +${month}`);
    }
  } else {
    // Local-dev write path (no token): the bundled data tree. These files
    // are gitignored and never committed — see .gitignore.
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const dir = nodePath.join(process.cwd(), "data", "responses");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, `${month}.json`), `${JSON.stringify(file, null, 2)}\n`, "utf8");
    const indexPath = nodePath.join(dir, "index.json");
    const index: ResponseIndex = fs.existsSync(indexPath)
      ? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as ResponseIndex)
      : { months: [] };
    if (!index.months.includes(month)) {
      index.months = [...index.months, month].sort();
      fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    }
    console.warn("[ghdb] No GITHUB_TOKEN — response written to local data/responses/ (dev only, never committed).");
  }

  monthCache.set(month, file.responses);
  // Rebuild aggregates in the background; a submit must never wait on it.
  void rebuildAggregatesForSurvey(input.surveyId, input.dataSource).catch((error) =>
    console.error("[aggregates] background rebuild failed:", error)
  );
  return row;
}

/** Appends many pre-built rows at once (synthetic-data generation, migration imports). One write per affected month. */
export async function appendResponses(rows: StoredResponse[]): Promise<number> {
  if (rows.length === 0) return 0;
  const byMonth = new Map<string, StoredResponse[]>();
  for (const row of rows) {
    const month = monthKeyFor(new Date(row.createdAt));
    const list = byMonth.get(month) ?? [];
    list.push(row);
    byMonth.set(month, list);
  }
  const config = getGhdbConfig();
  const touchedMonths = [...byMonth.keys()].sort();
  for (const month of touchedMonths) {
    const existing = await loadMonthResponses(month);
    const file: ResponseMonthFile = { version: 1, month, responses: [...existing, ...byMonth.get(month)!] };
    if (config.token) {
      await writeJsonFile(monthFilePath(month), file, `responses: +${byMonth.get(month)!.length} ${month} (bulk)`);
    } else {
      const fs = await import("node:fs");
      const nodePath = await import("node:path");
      const dir = nodePath.join(process.cwd(), "data", "responses");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(nodePath.join(dir, `${month}.json`), `${JSON.stringify(file, null, 2)}\n`, "utf8");
    }
    monthCache.set(month, file.responses);
  }
  if (!config.token) {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const dir = nodePath.join(process.cwd(), "data", "responses");
    const indexPath = nodePath.join(dir, "index.json");
    const index: ResponseIndex = fs.existsSync(indexPath)
      ? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as ResponseIndex)
      : { months: [] };
    let changed = false;
    for (const month of touchedMonths) {
      if (!index.months.includes(month)) {
        index.months.push(month);
        changed = true;
      }
    }
    if (changed) {
      index.months.sort();
      fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    }
  } else {
    const index = (await readJsonFile<ResponseIndex>(INDEX_PATH)) ?? { months: [] };
    let changed = false;
    for (const month of touchedMonths) {
      if (!index.months.includes(month)) {
        index.months.push(month);
        changed = true;
      }
    }
    if (changed) {
      index.months.sort();
      await writeJsonFile(INDEX_PATH, index, `responses: index +${touchedMonths.join(",")}`);
    }
  }
  return rows.length;
}

/** Deletes responses matching a predicate from every month file (synthetic-data clear). Returns the count removed. */
export async function deleteResponses(predicate: (r: StoredResponse) => boolean): Promise<number> {
  const months = await loadIndex();
  let removed = 0;
  const config = getGhdbConfig();
  for (const month of months) {
    const rows = await loadMonthResponses(month);
    const kept = rows.filter((r) => !predicate(r));
    if (kept.length === rows.length) continue;
    removed += rows.length - kept.length;
    const file: ResponseMonthFile = { version: 1, month, responses: kept };
    if (config.token) {
      await writeJsonFile(monthFilePath(month), file, `responses: -${rows.length - kept.length} ${month}`);
    } else {
      const fs = await import("node:fs");
      const nodePath = await import("node:path");
      const dir = nodePath.join(process.cwd(), "data", "responses");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(nodePath.join(dir, `${month}.json`), `${JSON.stringify(file, null, 2)}\n`, "utf8");
    }
    monthCache.set(month, kept);
  }
  return removed;
}

// ── Aggregates ──────────────────────────────────────────────────────────────

export interface AggregateDistribution {
  [optionKey: string]: number;
}

export interface AggregateScopeSummary {
  total: number;
  lastResponseAt: string | null;
  party: AggregateDistribution;
  mla: AggregateDistribution;
  issues: AggregateDistribution;
  demographics: Record<string, AggregateDistribution>;
}

export interface AggregateFile {
  version: 1;
  electionId: string;
  dataSource: string;
  generatedAt: string;
  totalResponses: number;
  lastResponseAt: string | null;
  statewide: AggregateScopeSummary;
  constituencies: Record<string, AggregateScopeSummary>;
}

function emptyScopeSummary(): AggregateScopeSummary {
  return { total: 0, lastResponseAt: null, party: {}, mla: {}, issues: {}, demographics: {} };
}

function summarizeScope(rows: StoredResponse[]): AggregateScopeSummary {
  const summary = emptyScopeSummary();
  for (const r of rows) {
    summary.total++;
    if (!summary.lastResponseAt || r.createdAt > summary.lastResponseAt) summary.lastResponseAt = r.createdAt;
    for (const [q, keys] of Object.entries(r.answers)) {
      const target =
        q === "party_preference"
          ? summary.party
          : q === "mla_satisfaction"
            ? summary.mla
            : q === "top_issue"
              ? summary.issues
              : (summary.demographics[q] ??= {});
      for (const k of keys) target[k] = (target[k] ?? 0) + 1;
    }
  }
  return summary;
}

export async function loadAggregates(electionId: string, dataSource: string): Promise<AggregateFile | null> {
  return readJsonFile<AggregateFile>(`aggregates/${electionId}-${dataSource}.json`);
}

/** Recomputes one election's aggregates from the month files and writes them. */
export async function rebuildAggregates(electionId: string, dataSource: string): Promise<AggregateFile> {
  const rows = await loadResponsesForElection(electionId, { dataSource, status: "VALID" });
  const byConstituency = new Map<string, StoredResponse[]>();
  for (const r of rows) {
    const list = byConstituency.get(r.constituencyId) ?? [];
    list.push(r);
    byConstituency.set(r.constituencyId, list);
  }
  const file: AggregateFile = {
    version: 1,
    electionId,
    dataSource,
    generatedAt: new Date().toISOString(),
    totalResponses: rows.length,
    lastResponseAt: rows.length ? rows.reduce((m, r) => (r.createdAt > m ? r.createdAt : m), rows[0].createdAt) : null,
    statewide: summarizeScope(rows),
    constituencies: Object.fromEntries([...byConstituency.entries()].map(([id, rs]) => [id, summarizeScope(rs)])),
  };
  const path = `aggregates/${electionId}-${dataSource}.json`;
  const config = getGhdbConfig();
  if (config.token) {
    await writeJsonFile(path, file, `aggregates: rebuild ${electionId} (${dataSource}, ${rows.length} responses)`);
  } else {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const dir = nodePath.join(process.cwd(), "data", "aggregates");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, `${electionId}-${dataSource}.json`), `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }
  return file;
}

async function rebuildAggregatesForSurvey(surveyId: string, dataSource: string): Promise<void> {
  const { getSurveyById } = await import("./structural");
  const survey = await getSurveyById(surveyId);
  if (!survey) return;
  await rebuildAggregates(survey.electionId, dataSource);
}

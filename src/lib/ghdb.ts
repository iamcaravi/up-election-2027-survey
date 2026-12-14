// GitHub-as-database client (server-only).
//
// The live survey data lives in a separate PRIVATE GitHub repo
// (default `iamcaravi/up-election-2027-data`, overridable via env) as JSON
// files, read/written through the GitHub Contents API:
//
//   structure/*.json     — states, districts, constituencies, elections,
//                          parties, state-parties, surveys, candidates,
//                          settings, content (generated, see
//                          scripts/generate-structure.ts)
//   responses/YYYY-MM.json — survey responses, one file per month, denormalized
//   aggregates/*.json      — precomputed summaries per election
//   admin/*.json           — admin users (bcrypt hashes), audit log,
//                          moderation flags (private repo only)
//
// Read path (in order): Cloudflare KV cache (`ghdb:<path>`, 60s TTL) ->
// in-memory cache (60s TTL) -> GitHub Contents API (when a token is
// configured) -> the bundled `data/` snapshot in this repo (local dev,
// `next build`, and the pre-cutover phase before the data repo exists).
// The local fallback is what makes the build and the test suite work with
// no token and no data repo yet; at runtime with GITHUB_TOKEN set, GitHub
// is authoritative and the bundled files are only a last resort.
//
// Write path: GitHub Contents API PUT with the file's current SHA,
// retried (max 3) with a fresh SHA on 409 conflicts. Writes REQUIRE a
// token — without one they throw GhdbNotConfiguredError instead of
// silently writing somewhere the deploy cannot see.
//
// The token is never hardcoded and never leaves the server: it comes from
// process.env.GITHUB_TOKEN (Node/Netlify) or the Worker env bridge
// (src/worker-wrapper.ts copies env.GITHUB_TOKEN onto globalThis).

import "server-only";

export class GhdbNotConfiguredError extends Error {
  constructor(message = "GITHUB_TOKEN is not configured; GitHub writes are unavailable.") {
    super(message);
    this.name = "GhdbNotConfiguredError";
  }
}

export interface GhdbConfig {
  owner: string;
  repo: string;
  branch: string;
  token: string | null;
}

export function getGhdbConfig(): GhdbConfig {
  const token =
    process.env.GITHUB_TOKEN ??
    (globalThis as unknown as { __GITHUB_TOKEN?: string }).__GITHUB_TOKEN ??
    null;
  return {
    owner: process.env.GHDB_OWNER ?? "iamcaravi",
    repo: process.env.GHDB_REPO ?? "up-election-2027-data",
    branch: process.env.GHDB_BRANCH ?? "main",
    token: token || null,
  };
}

const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  at: number;
  value: string;
}

const memoryCache = new Map<string, CacheEntry>();

type KvNamespaceLike = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
};

function getKv(): KvNamespaceLike | null {
  const kv = (globalThis as unknown as { __VINEXT_KV_CACHE?: KvNamespaceLike }).__VINEXT_KV_CACHE;
  return kv ?? null;
}

function kvKey(path: string): string {
  return `ghdb:${path}`;
}

async function kvGet(path: string): Promise<string | null> {
  const kv = getKv();
  if (!kv) return null;
  try {
    return await kv.get(kvKey(path));
  } catch (error) {
    console.warn("[ghdb] KV read failed, continuing without cache:", error);
    return null;
  }
}

async function kvPut(path: string, value: string): Promise<void> {
  const kv = getKv();
  if (!kv) return;
  try {
    await kv.put(kvKey(path), value, { expirationTtl: 60 });
  } catch (error) {
    console.warn("[ghdb] KV write failed, continuing without cache:", error);
  }
}

async function kvDelete(path: string): Promise<void> {
  const kv = getKv();
  if (!kv) return;
  try {
    await kv.delete(kvKey(path));
  } catch {
    // Cache invalidation is best-effort.
  }
}

function memoryGet(path: string): string | null {
  const hit = memoryCache.get(path);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    memoryCache.delete(path);
    return null;
  }
  return hit.value;
}

function memoryPut(path: string, value: string): void {
  memoryCache.set(path, { at: Date.now(), value });
  if (memoryCache.size > 128) {
    const oldest = [...memoryCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) memoryCache.delete(oldest[0]);
  }
}

function memoryDelete(path: string): void {
  memoryCache.delete(path);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

interface ContentsResponse {
  sha: string;
  content: string;
  encoding: string;
  size: number;
}

/**
 * Reads a file's raw text from the data repo.
 * Returns null when the file does not exist in GitHub AND no bundled
 * fallback exists (callers treat "missing" as "empty dataset", never as a
 * crash — the structure generator and the 1 Dec migration fill these in).
 */
export async function readDataFile(path: string): Promise<string | null> {
  const cached = memoryGet(path);
  if (cached !== null) return cached;
  const kvCached = await kvGet(path);
  if (kvCached !== null) {
    memoryPut(path, kvCached);
    return kvCached;
  }

  const config = getGhdbConfig();
  if (config.token) {
    const url = `https://api.github.com/repos/${config.owner}/${config.repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${encodeURIComponent(config.branch)}`;
    try {
      const res = await fetchWithTimeout(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${config.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "votersurvey-ghdb",
        },
      });
      if (res.status === 404) {
        // File genuinely absent from the data repo — fall through to the
        // bundled snapshot (which may also be absent → null).
      } else if (!res.ok) {
        console.warn(`[ghdb] GitHub read ${path} failed with HTTP ${res.status}; trying bundled fallback.`);
      } else {
        const body = (await res.json()) as ContentsResponse;
        if (body.encoding !== "base64" || typeof body.content !== "string") {
          throw new Error(`Unexpected GitHub contents response for ${path}`);
        }
        const text = Buffer.from(body.content.replace(/\n/g, ""), "base64").toString("utf8");
        memoryPut(path, text);
        await kvPut(path, text);
        return text;
      }
    } catch (error) {
      console.warn(`[ghdb] GitHub read ${path} threw; trying bundled fallback:`, error);
    }
  }

  // Bundled snapshot fallback (local dev / build / pre-cutover).
  try {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const localPath = nodePath.join(process.cwd(), "data", path);
    const text = fs.readFileSync(localPath, "utf8");
    memoryPut(path, text);
    return text;
  } catch {
    return null;
  }
}

/** Reads + parses a JSON file from the data repo (or its bundled fallback). */
export async function readJsonFile<T>(path: string): Promise<T | null> {
  const text = await readDataFile(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    console.error(`[ghdb] Failed to parse ${path} as JSON:`, error);
    return null;
  }
}

/**
 * Writes a file to the data repo (create or update). Requires GITHUB_TOKEN.
 * Retries up to 3 times on 409/SHA conflicts, re-reading the current SHA
 * each time. Returns the new blob SHA.
 */
export async function writeDataFile(path: string, content: string, message: string): Promise<string> {
  const config = getGhdbConfig();
  if (!config.token) throw new GhdbNotConfiguredError();

  const url = `https://api.github.com/repos/${config.owner}/${config.repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}`;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Fresh SHA every attempt — a concurrent writer may have moved it.
    let sha: string | undefined;
    try {
      const getRes = await fetchWithTimeout(`${url}?ref=${encodeURIComponent(config.branch)}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${config.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "votersurvey-ghdb",
        },
      });
      if (getRes.ok) {
        const body = (await getRes.json()) as ContentsResponse;
        sha = body.sha;
      } else if (getRes.status !== 404) {
        throw new Error(`GitHub pre-read for ${path} failed with HTTP ${getRes.status}`);
      }
    } catch (error) {
      if (attempt === 2) throw error;
      lastError = error;
    }

    try {
      const putRes = await fetchWithTimeout(url, {
        method: "PUT",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${config.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "votersurvey-ghdb",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          branch: config.branch,
          ...(sha ? { sha } : {}),
        }),
      });
      if (putRes.status === 409) {
        lastError = new Error(`SHA conflict writing ${path} (attempt ${attempt + 1})`);
        await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        continue;
      }
      if (!putRes.ok) {
        const text = await putRes.text().catch(() => "");
        throw new Error(`GitHub write ${path} failed with HTTP ${putRes.status}: ${text.slice(0, 200)}`);
      }
      const body = (await putRes.json()) as { content?: { sha?: string } };
      memoryDelete(path);
      await kvDelete(path);
      return body.content?.sha ?? "";
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
  }
  throw lastError ?? new Error(`GitHub write ${path} failed after 3 attempts`);
}

/** Writes a JSON file to the data repo (pretty-printed, trailing newline). */
export async function writeJsonFile(path: string, data: unknown, message: string): Promise<string> {
  return writeDataFile(path, `${JSON.stringify(data, null, 2)}\n`, message);
}

/** Clears the read caches for one path (used after a write, and in tests). */
export async function invalidateDataFile(path: string): Promise<void> {
  memoryDelete(path);
  await kvDelete(path);
}

/** Exposes the KV binding for other store modules (presence). */
export function getStoreKv(): KvNamespaceLike | null {
  return getKv();
}

/** Lightweight status probe for /api/health — never throws. */
export async function ghdbStatus(): Promise<{
  configured: boolean;
  repo: string;
  branch: string;
  githubReachable: boolean | null;
  localFallback: boolean;
}> {
  const config = getGhdbConfig();
  let githubReachable: boolean | null = null;
  if (config.token) {
    try {
      const res = await fetchWithTimeout(
        `https://api.github.com/repos/${config.owner}/${config.repo}?ref=${encodeURIComponent(config.branch)}`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${config.token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "votersurvey-ghdb",
          },
        },
        5_000
      );
      githubReachable = res.ok;
    } catch {
      githubReachable = false;
    }
  }
  let localFallback = false;
  try {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    localFallback = fs.existsSync(nodePath.join(process.cwd(), "data", "structure", "meta.json"));
  } catch {
    localFallback = false;
  }
  return {
    configured: config.token !== null,
    repo: `${config.owner}/${config.repo}`,
    branch: config.branch,
    githubReachable,
    localFallback,
  };
}

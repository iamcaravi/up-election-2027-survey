import "server-only";
import { getStoreKv } from "./ghdb";

// Visitor presence, backed by the Cloudflare KV binding VINEXT_KV_CACHE
// (see wrangler.jsonc; bridged onto globalThis by src/worker-wrapper.ts).
// Keys: `presence:<visitorHash>` -> JSON { firstSeen, lastSeen }.
// A visitor counts as "live" if their last heartbeat was within this window.
export const LIVE_WINDOW_MS = 90 * 1000;

// Per-visitor keys expire after 24h, which bounds the keyspace and makes
// `total` an approximate 24h-window count — NOT an all-time total. (The old
// Postgres table counted every visitor ever seen; KV has no COUNT, so the
// total here is deliberately documented as approximate. See getPresenceStats.)
const VISITOR_TTL_SECONDS = 24 * 60 * 60;

export interface PresenceStats {
  live: number;
  total: number;
}

interface VisitorEntry {
  firstSeen: number;
  lastSeen: number;
}

// In-memory fallback (Node/Netlify dev, and anywhere the KV binding is
// absent). Same semantics as the KV path: 90s live window, 24h retention.
const memoryVisitors = new Map<string, VisitorEntry>();

function pruneMemory(now: number): void {
  for (const [hash, entry] of memoryVisitors) {
    if (now - entry.lastSeen > VISITOR_TTL_SECONDS * 1000) memoryVisitors.delete(hash);
  }
}

function memoryStats(now: number): PresenceStats {
  pruneMemory(now);
  let live = 0;
  for (const entry of memoryVisitors.values()) {
    if (now - entry.lastSeen <= LIVE_WINDOW_MS) live++;
  }
  return { live, total: memoryVisitors.size };
}

export async function recordHeartbeat(visitorHash: string): Promise<PresenceStats> {
  const now = Date.now();
  const kv = getStoreKv();
  if (!kv) {
    const existing = memoryVisitors.get(visitorHash);
    memoryVisitors.set(visitorHash, { firstSeen: existing?.firstSeen ?? now, lastSeen: now });
    return memoryStats(now);
  }

  const key = `presence:${visitorHash}`;
  let firstSeen = now;
  try {
    const existing = await kv.get(key);
    if (existing) {
      try {
        firstSeen = (JSON.parse(existing) as VisitorEntry).firstSeen ?? now;
      } catch {
        firstSeen = now;
      }
    }
    await kv.put(key, JSON.stringify({ firstSeen, lastSeen: now }), { expirationTtl: VISITOR_TTL_SECONDS });
  } catch (error) {
    console.warn("[presence] KV heartbeat failed, using in-memory fallback:", error);
    const existing = memoryVisitors.get(visitorHash);
    memoryVisitors.set(visitorHash, { firstSeen: existing?.firstSeen ?? now, lastSeen: now });
    return memoryStats(now);
  }
  return getPresenceStats();
}

export async function getPresenceStats(): Promise<PresenceStats> {
  const now = Date.now();
  const kv = getStoreKv();
  if (!kv) return memoryStats(now);

  try {
    // KV list is capped at 1,000 keys per call; traffic is far below that,
    // but page through anyway so the count stays correct if it ever grows.
    let live = 0;
    let total = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await kv.list({ prefix: "presence:", limit: 1000, cursor });
      total += page.keys.length;
      // Values need one GET per key — batch them to bound round trips.
      const values = await Promise.all(page.keys.map((k) => kv.get(k.name).catch(() => null)));
      for (const value of values) {
        if (!value) continue;
        try {
          const entry = JSON.parse(value) as VisitorEntry;
          if (now - entry.lastSeen <= LIVE_WINDOW_MS) live++;
        } catch {
          // Ignore corrupt entries.
        }
      }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
    return { live, total };
  } catch (error) {
    console.warn("[presence] KV stats failed, using in-memory fallback:", error);
    return memoryStats(now);
  }
}

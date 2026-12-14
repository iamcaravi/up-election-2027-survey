import { NextResponse } from "next/server";
import { ghdbStatus, getStoreKv } from "@/lib/ghdb";
import { getStructureMeta, getStructureCounts } from "@/lib/store/structural";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  const checks = {
    database: "error" as "ok" | "error",
    sessionSecret: process.env.SESSION_SECRET ? ("configured" as const) : ("missing" as const),
    visitorPresence: "error" as "ok" | "error",
    surveys: "error" as "ok" | "error",
  };
  // Exact errors stay in the server log; the response only names the failed
  // check so it never leaks connection details or tokens.
  const errors: Record<string, string> = {};
  let databaseLatencyMs: number | null = null;

  // "database" is the GitHub data store now: the check passes when the
  // structure files are readable (GitHub API with token, or the bundled
  // snapshot fallback). See src/lib/ghdb.ts for the read path.
  try {
    const dbStartedAt = Date.now();
    const meta = await getStructureMeta();
    const status = await ghdbStatus();
    if (!meta && !status.localFallback) throw new Error("Structure files unreadable");
    databaseLatencyMs = Date.now() - dbStartedAt;
    checks.database = "ok";
  } catch (error) {
    console.error("[api] GET /api/health data-store check failed:", error);
    errors.database = "DATABASE_UNAVAILABLE";
  }

  if (checks.database === "ok") {
    try {
      const kv = getStoreKv();
      if (kv) {
        // A read of a (missing) probe key proves the binding answers.
        await kv.get("presence:__health__");
      }
      // No KV binding is fine — presence falls back to in-memory storage.
      checks.visitorPresence = "ok";
    } catch (error) {
      console.error("[api] GET /api/health visitorPresence check failed:", error);
      errors.visitorPresence = "QUERY_FAILED";
    }

    try {
      const counts = await getStructureCounts();
      if (counts.activeSurveys === 0) throw new Error("No active surveys in structure");
      checks.surveys = "ok";
    } catch (error) {
      console.error("[api] GET /api/health surveys check failed:", error);
      errors.surveys = "QUERY_FAILED";
    }
  }

  const ok =
    checks.database === "ok" &&
    checks.sessionSecret === "configured" &&
    checks.visitorPresence === "ok" &&
    checks.surveys === "ok";

  return NextResponse.json(
    {
      ok,
      checks,
      latencyMs: { database: databaseLatencyMs, total: Date.now() - startedAt },
      ...(Object.keys(errors).length ? { errors } : {}),
    },
    {
      status: ok ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

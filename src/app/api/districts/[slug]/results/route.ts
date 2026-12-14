import { NextRequest, NextResponse } from "next/server";
import { apiServerError } from "@/lib/api-errors";
import { getStateAndElection } from "@/lib/data";
import { getDistrictBySlug } from "@/lib/store/structural";
import { getPublicStatewideResults } from "@/lib/public-statewide-results";

// Mirrors /api/constituencies/[slug]/results — same state-scoped slug lookup,
// same "election defaults to the state's current active election" behavior —
// but pools results across every constituency in this district instead of a
// single constituency (see getPublicStatewideResults's `district` param).
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const stateSlug = req.nextUrl.searchParams.get("state");
  const electionSlug = req.nextUrl.searchParams.get("election");
  if (!stateSlug) {
    return NextResponse.json({ error: "Missing required ?state=<slug> parameter." }, { status: 400 });
  }

  try {
    const stateAndElection = await getStateAndElection(stateSlug, electionSlug ?? undefined);
    if (!stateAndElection || !stateAndElection.election) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const { state, election } = stateAndElection;

    // District slug is only unique within a state, so it must be resolved
    // scoped to the resolved state — never globally.
    const district = await getDistrictBySlug(state.id, slug);
    if (!district) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const results = await getPublicStatewideResults(election.id, { id: district.id, name: district.name, slug: district.slug });
    if (!results) return NextResponse.json({ error: "Not found" }, { status: 404 });

    return NextResponse.json(results, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return apiServerError(
      "GET /api/districts/[slug]/results",
      `districtResults(state=${stateSlug}, district=${slug})`,
      "DISTRICT_RESULTS_FAILED",
      error
    );
  }
}

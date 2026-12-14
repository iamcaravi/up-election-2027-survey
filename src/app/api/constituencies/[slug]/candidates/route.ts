import { NextRequest, NextResponse } from "next/server";
import { apiServerError } from "@/lib/api-errors";
import { getStateAndElection } from "@/lib/data";
import { getCandidates, getConstituencyBySlug, getPartyById } from "@/lib/store/structural";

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

    // constituency slug is only unique within a state, so it must be looked
    // up scoped to the resolved state — never globally.
    const constituency = await getConstituencyBySlug(state.id, slug);
    if (!constituency) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const candidates = await getCandidates({ constituencyId: constituency.id, electionId: election.id, isActive: true });
    candidates.sort((a, b) => a.name.localeCompare(b.name));

    const out = [];
    for (const c of candidates) {
      const party = c.partyId ? await getPartyById(c.partyId) : null;
      out.push({
        id: c.id,
        slug: c.slug,
        name: c.name,
        status: c.status,
        confidenceScore: c.confidenceScore,
        party: party
          ? {
              nameEnglish: party.nameEnglish,
              nameHindi: party.nameHindi,
              shortName: party.shortName,
              colorHex: party.colorHex,
              logoUrl: party.logoUrl,
            }
          : null,
        photoUrl: c.photoUrl,
        photoVerified: c.photoVerified,
        currentOffice: c.currentOffice,
        background: c.background,
      });
    }

    return NextResponse.json(out);
  } catch (error) {
    return apiServerError(
      "GET /api/constituencies/[slug]/candidates",
      `constituencyCandidates(state=${stateSlug}, constituency=${slug})`,
      "CONSTITUENCY_CANDIDATES_FAILED",
      error
    );
  }
}

import "server-only";

import upCurrentMlasData from "../../data/up/current-mlas.json";
import { getCandidates, getConstituencyById, getPartyById, getPartyByShortName, getStateById } from "./store/structural";

export interface CurrentMlaInfo {
  name: string | null;
  nameHindi: string | null;
  party: string | null;
  partyHindi: string | null;
  partyShortName: string | null;
  constituencyName: string;
  constituencyNumber?: number;
  photoUrl: string | null;
  isVerified: boolean;
  sourceName?: string | null;
  sourceUrl?: string | null;
}

interface RawRepoMlaRecord {
  name: string;
  nameHindi?: string | null;
  constituencyNumber: number;
  constituencyName: string;
  stateSlug: string;
  partyShortName: string;
  status: string;
  sourceName: string;
  sourceUrl: string;
  verified?: boolean;
  photoUrl?: string | null;
}

let cachedUpMlas: Map<number, RawRepoMlaRecord> | null = null;
const cachedPartyByShortName = new Map<string, any>();

function getUpRepoMlas(): Map<number, RawRepoMlaRecord> {
  if (cachedUpMlas) return cachedUpMlas;
  const map = new Map<number, RawRepoMlaRecord>();
  try {
    const records = upCurrentMlasData as unknown as RawRepoMlaRecord[];
    for (const record of records) {
      if (record.verified && record.constituencyNumber) {
        map.set(record.constituencyNumber, record);
      }
    }
  } catch (error) {
    console.error("Failed to load bundled data/up/current-mlas.json:", error);
  }
  cachedUpMlas = map;
  return map;
}

export async function getCurrentMlaForConstituency(
  constituencyIdOrObject:
    | string
    | {
        id: string;
        number: number;
        name: string;
        slug: string;
        stateId?: string;
        state?: { slug: string; name: string };
        currentMlaName?: string | null;
        currentMlaParty?: string | null;
      },
  electionId?: string
): Promise<CurrentMlaInfo | null> {
  let constituency: {
    id: string;
    number: number;
    name: string;
    slug: string;
    state: { slug: string; name: string };
    currentMlaName?: string | null;
    currentMlaParty?: string | null;
  } | null = null;

  if (typeof constituencyIdOrObject === "string") {
    const found = await getConstituencyById(constituencyIdOrObject);
    if (!found) return null;
    const state = await getStateById(found.stateId);
    if (!state) return null;
    constituency = {
      id: found.id,
      number: found.number,
      name: found.name,
      slug: found.slug,
      state: { slug: state.slug, name: state.name },
      currentMlaName: found.currentMlaName,
      currentMlaParty: found.currentMlaParty,
    };
  } else {
    if (constituencyIdOrObject.state) {
      constituency = {
        id: constituencyIdOrObject.id,
        number: constituencyIdOrObject.number,
        name: constituencyIdOrObject.name,
        slug: constituencyIdOrObject.slug,
        state: constituencyIdOrObject.state,
        currentMlaName: constituencyIdOrObject.currentMlaName,
        currentMlaParty: constituencyIdOrObject.currentMlaParty,
      };
    } else {
      const found = await getConstituencyById(constituencyIdOrObject.id);
      if (!found) return null;
      const state = await getStateById(found.stateId);
      if (!state) return null;
      constituency = {
        id: found.id,
        number: found.number,
        name: found.name,
        slug: found.slug,
        state: { slug: state.slug, name: state.name },
        currentMlaName: found.currentMlaName,
        currentMlaParty: found.currentMlaParty,
      };
    }
  }

  // 1. Check the store's Candidate table for a verified sitting MLA (status: "INCUMBENT")
  const dbCandidates = await getCandidates({
    constituencyId: constituency.id,
    status: "INCUMBENT",
    isActive: true,
    ...(electionId ? { electionId } : {}),
  });
  const dbCandidate = dbCandidates.filter((c) => c.verified).sort((a, b) => Number(b.verified) - Number(a.verified))[0];

  if (dbCandidate && dbCandidate.verified) {
    const party = dbCandidate.partyId ? await getPartyById(dbCandidate.partyId) : null;
    return {
      name: dbCandidate.name,
      nameHindi: dbCandidate.nameHindi,
      party: party?.nameEnglish ?? party?.shortName ?? null,
      partyHindi: party?.nameHindi ?? null,
      partyShortName: party?.shortName ?? null,
      constituencyName: constituency.name,
      constituencyNumber: constituency.number,
      photoUrl: dbCandidate.photoVerified && dbCandidate.photoUrl ? dbCandidate.photoUrl : null,
      isVerified: true,
      sourceName: dbCandidate.sourceNotes ?? null,
      sourceUrl: dbCandidate.sourceUrls ? JSON.parse(dbCandidate.sourceUrls)[0] ?? null : null,
    };
  }

  // 2. Check repository verified dataset (data/up/current-mlas.json)
  if (constituency.state.slug === "uttar-pradesh") {
    const upMlas = getUpRepoMlas();
    const repoMla = upMlas.get(constituency.number);
    if (repoMla && repoMla.verified) {
      // Resolve party details if possible from the store (cached in memory)
      let party = cachedPartyByShortName.get(repoMla.partyShortName);
      if (party === undefined) {
        party = await getPartyByShortName(repoMla.partyShortName);
        cachedPartyByShortName.set(repoMla.partyShortName, party);
      }

      return {
        name: repoMla.name,
        nameHindi: repoMla.nameHindi ?? null,
        party: party?.nameEnglish ?? repoMla.partyShortName,
        partyHindi: party?.nameHindi ?? null,
        partyShortName: repoMla.partyShortName,
        constituencyName: constituency.name,
        constituencyNumber: constituency.number,
        photoUrl: repoMla.photoUrl ?? null,
        isVerified: true,
        sourceName: repoMla.sourceName,
        sourceUrl: repoMla.sourceUrl,
      };
    }
  }

  // 3. Check Constituency fields (currentMlaName / currentMlaParty)
  if (constituency.currentMlaName?.trim()) {
    return {
      name: constituency.currentMlaName.trim(),
      nameHindi: null,
      party: constituency.currentMlaParty?.trim() ?? null,
      partyHindi: null,
      partyShortName: constituency.currentMlaParty?.trim() ?? null,
      constituencyName: constituency.name,
      constituencyNumber: constituency.number,
      photoUrl: null,
      isVerified: true,
    };
  }

  // 4. Record unavailable / unverified
  return {
    name: null,
    nameHindi: null,
    party: null,
    partyHindi: null,
    partyShortName: null,
    constituencyName: constituency.name,
    constituencyNumber: constituency.number,
    photoUrl: null,
    isVerified: false,
  };
}

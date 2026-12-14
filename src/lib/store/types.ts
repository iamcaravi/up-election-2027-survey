// Store record types — the JSON shapes the GitHub data repo holds.
// These mirror the Prisma models' public fields (see prisma/schema.prisma)
// but are plain JSON: no Date objects (ISO strings), no relations, ids are
// deterministic slug-based strings (see scripts/generate-structure.ts) so a
// regeneration produces byte-identical structure files.

export interface StateRecord {
  id: string;
  name: string;
  slug: string;
  code: string;
  shortName: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ElectionRecord {
  id: string;
  stateId: string;
  name: string;
  slug: string;
  electionType: string;
  year: number;
  status: string;
  electionDate: string | null;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DistrictRecord {
  id: string;
  stateId: string;
  name: string;
  slug: string;
  code: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConstituencyRecord {
  id: string;
  stateId: string;
  districtId: string;
  number: number;
  name: string;
  slug: string;
  type: string | null;
  reservedStatus: string;
  currentMlaName: string | null;
  currentMlaParty: string | null;
  /** Recorded 2022 winner name — null when not recorded. */
  result2022WinnerName: string | null;
  /** Recorded 2022 winner party (short name) — null when not recorded. */
  result2022WinnerParty: string | null;
  result2022Margin: number | null;
  result2022TurnoutPct: number | null;
  historicalNotes: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PartyRecord {
  id: string;
  nameEnglish: string;
  nameHindi: string | null;
  shortName: string;
  slug: string;
  colorHex: string;
  logoUrl: string | null;
  displayOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StatePartyRecord {
  stateId: string;
  partyId: string;
  isFeatured: boolean;
  displayOrder: number;
}

export interface ElectionConstituencyRecord {
  electionId: string;
  constituencyId: string;
  isActive: boolean;
}

export interface SurveyOptionRecord {
  id: string;
  key: string;
  label: string;
  order: number;
  isActive: boolean;
  partyId: string | null;
  /** Candidate id this option votes for (candidate_choice only). */
  candidateRef: string | null;
  /** Full party record for party_preference options (Prisma `include: { party: true }` shape); null otherwise. */
  party: PartyRecord | null;
}

export interface SurveyQuestionRecord {
  id: string;
  key: string;
  label: string;
  type: "SINGLE_CHOICE" | "MULTIPLE_CHOICE" | "TEXT";
  required: boolean;
  allowSkip: boolean;
  order: number;
  options: SurveyOptionRecord[];
}

export interface SurveyRecord {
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
  questions: SurveyQuestionRecord[];
}

export interface CandidateRecord {
  id: string;
  electionId: string;
  constituencyId: string;
  partyId: string | null;
  slug: string;
  name: string;
  nameHindi: string | null;
  status: string;
  confidenceScore: string | null;
  isActive: boolean;
  verified: boolean;
  photoUrl: string | null;
  photoSourceUrl: string | null;
  photoSourceName: string | null;
  photoLicense: string | null;
  photoVerified: boolean;
  photoRetrievedAt: string | null;
  currentOffice: string | null;
  background: string | null;
  sourceNotes: string | null;
  sourceUrls: string | null;
  /** ISO timestamps (Prisma Candidate has createdAt/updatedAt; any future
   *  store candidate writer must include them). */
  createdAt: string;
  updatedAt: string;
}

export interface SiteSettingRecord {
  key: string;
  /** JSON-encoded value, exactly as the old site_settings.value column. */
  value: string;
}

/** One survey response, denormalized — answers keyed by question key. */
export interface StoredResponse {
  id: string;
  surveyId: string;
  constituencyId: string;
  status: "VALID" | "FLAGGED" | "REJECTED";
  /** "real" or "synthetic_demo". */
  dataSource: string;
  createdAt: string;
  ipHash: string | null;
  fingerprint: string | null;
  flagReason: string | null;
  /** questionKey -> option keys (MULTIPLE_CHOICE may hold several). */
  answers: Record<string, string[]>;
}

export interface ResponseMonthFile {
  version: 1;
  month: string;
  responses: StoredResponse[];
}

export interface FaqItemRecord {
  q: string;
  a: string;
}

export interface FaqCategoryRecord {
  id: string;
  label: string;
  items: FaqItemRecord[];
}

export interface SeoOverrideRecord {
  path: string;
  title?: string;
  description?: string;
  [key: string]: unknown;
}

export interface ContentBlockRecord {
  slotKey: string;
  title: string | null;
  body: string | null;
  isActive: boolean;
  updatedAt: string;
}

export interface AdminUserRecord {
  id: string;
  email: string;
  /** bcrypt hash — never a plaintext password. */
  passwordHash: string;
  role: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogRecord {
  id: string;
  adminUserId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: string | null;
  createdAt: string;
}

export interface ModerationFlagRecord {
  id: string;
  responseId: string;
  reason: string;
  severity: "LOW" | "MEDIUM" | "HIGH";
  status: string;
  createdAt: string;
}

export interface StructureMeta {
  generatedAt: string;
  generator: string;
  source: string;
  states: string[];
}

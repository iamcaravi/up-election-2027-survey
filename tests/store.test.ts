// Store-backed tests for the GitHub-as-database rebuild. These run against
// the generated structure snapshot in data/structure/ and the local dev
// response files in data/responses/ (gitignored, never committed) — no
// Prisma, no test database, no GITHUB_TOKEN required. Uses import.meta.url
// (never __dirname: the suite runs under tsx --conditions=react-server,
// where __dirname is undefined in ESM scope).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { GhdbNotConfiguredError, getGhdbConfig, ghdbStatus, writeJsonFile } from "../src/lib/ghdb";
import {
  getAllStates,
  getAllElections,
  getAllDistricts,
  getAllConstituencies,
  getAllParties,
  getStateBySlug,
  getConstituencyBySlug,
  getSurveyForConstituency,
  getOptionMeta,
  getPartyByShortName,
  getStructureCounts,
  resetStructureCache,
} from "../src/lib/store/structural";
import { getFaqCategories } from "../src/lib/store/content";
import {
  createResponse,
  loadResponsesForScope,
  loadResponsesForElection,
  findRecentDuplicate,
  countRecentResponses,
  deleteResponses,
  rebuildAggregates,
  loadAggregates,
  resetResponseCache,
} from "../src/lib/store/responses";
import { getSeoOverride, getSeoOverrides } from "../src/lib/store/content";
import { getConstituencyResults, getStatewideTopIssues, getHomepageIssueStats, getConstituencyDemographicBreakdown } from "../src/lib/analytics";
import { loadPublishedFaqCategories } from "../src/lib/faq-content";

const UP_ELECTION = "election:uttar-pradesh:assembly-2027";
const BEHAT_SURVEY = "survey:uttar-pradesh:assembly-2027:behat";
const BEHAT_CONSTITUENCY = "constituency:uttar-pradesh:behat";
const TEST_FP = "store-test-fingerprint";

after(async () => {
  // Leave no test rows behind in the local dev response files.
  await deleteResponses((r) => (r.fingerprint ?? "").startsWith(TEST_FP));
  resetResponseCache();
  resetStructureCache();
});

async function seedTestRows() {
  const base = {
    surveyId: BEHAT_SURVEY,
    constituencyId: BEHAT_CONSTITUENCY,
    dataSource: "store-test",
    ipHash: "store-test-ip",
    flagReason: null,
  } as const;
  const rows = [
    await createResponse({
      ...base, status: "VALID", fingerprint: `${TEST_FP}-1`,
      answers: { party_preference: ["bjp"], candidate_choice: ["other"], top_issue: ["rojgar"], mla_satisfaction: ["satisfied"], age_group: ["18-24"], gender: ["male"], social_category: ["general"], religion: ["hindu"] },
    }),
    await createResponse({
      ...base, status: "VALID", fingerprint: `${TEST_FP}-2`,
      answers: { party_preference: ["bjp"], candidate_choice: ["other"], top_issue: ["rojgar"], mla_satisfaction: ["satisfied"], age_group: ["25-34"], gender: ["female"], social_category: ["obc"], religion: ["hindu"] },
    }),
    await createResponse({
      ...base, status: "VALID", fingerprint: `${TEST_FP}-3`,
      answers: { party_preference: ["sp"], candidate_choice: ["other"], top_issue: ["shiksha"], mla_satisfaction: ["dissatisfied"], age_group: ["18-24"], gender: ["male"], social_category: ["sc"], religion: ["muslim"] },
    }),
    await createResponse({
      ...base, status: "FLAGGED", fingerprint: `${TEST_FP}-4`,
      answers: { party_preference: ["bsp"], top_issue: ["swasthya"] },
    }),
  ];
  return rows;
}

// --- ghdb -----------------------------------------------------------------

test("ghdb: no token configured in the test env, status reports unconfigured", async () => {
  const config = getGhdbConfig();
  assert.ok(!config.token, "no GITHUB_TOKEN in the test env");
  const status = await ghdbStatus();
  assert.equal(status.configured, false);
});

test("ghdb: write without a token throws GhdbNotConfiguredError", async () => {
  await assert.rejects(writeJsonFile("responses/index.json", { months: [] }, "test"), GhdbNotConfiguredError);
});

// --- structural -----------------------------------------------------------

test("structural: seed counts match the generator output", async () => {
  const counts = await getStructureCounts();
  assert.equal(counts.states, 7);
  assert.equal(counts.districts, 169);
  assert.equal(counts.constituencies, 940);
  assert.equal(counts.parties, 13);
  assert.equal((await getAllStates()).length, 7);
  assert.equal((await getAllElections()).length, 7);
  assert.equal((await getAllDistricts()).length, 169);
  assert.equal((await getAllConstituencies()).length, 940);
  assert.equal((await getAllParties()).length, 13);
});

test("structural: UP state + Behat constituency resolve by slug", async () => {
  const up = await getStateBySlug("uttar-pradesh");
  assert.ok(up);
  assert.equal(up.name, "Uttar Pradesh");
  const behat = await getConstituencyBySlug("state:uttar-pradesh", "behat");
  assert.ok(behat);
  assert.equal(behat.id, BEHAT_CONSTITUENCY);
  assert.equal(behat.number, 1);
});

test("structural: built Behat survey has 8 template questions with party + candidate options", async () => {
  const survey = await getSurveyForConstituency(UP_ELECTION, BEHAT_CONSTITUENCY);
  assert.ok(survey);
  assert.equal(survey.id, BEHAT_SURVEY);
  assert.equal(survey.questions.length, 8);
  const partyQ = survey.questions.find((q) => q.key === "party_preference");
  assert.ok(partyQ);
  const partyKeys = partyQ.options.map((o) => o.key);
  for (const key of ["bjp", "sp", "congress", "bsp", "other", "nota", "undecided"]) {
    assert.ok(partyKeys.includes(key), `party option ${key} missing`);
  }
  const bjpOpt = partyQ.options.find((o) => o.key === "bjp");
  assert.ok(bjpOpt?.party);
  assert.equal(bjpOpt.party.shortName, "BJP");
  const candidateQ = survey.questions.find((q) => q.key === "candidate_choice");
  assert.ok(candidateQ);
  assert.ok(candidateQ.options.some((o) => o.key === "other"));
  const mlaQ = survey.questions.find((q) => q.key === "mla_satisfaction");
  assert.ok(mlaQ, "MLA question is part of the template by construction");
});

test("structural: option meta + party lookup", async () => {
  const meta = await getOptionMeta("top_issue", "rojgar");
  assert.ok(meta);
  assert.match(meta.label, /[Rr]ozgar|Employment|रोजगार/);
  const bjp = await getPartyByShortName("BJP");
  assert.ok(bjp);
  assert.equal(bjp.slug, "bjp");
  assert.equal(await getPartyByShortName("no-such-party"), null);
});

// --- responses ------------------------------------------------------------

test("responses: create + duplicate + burst + scope filtering + cleanup", async () => {
  const rows = await seedTestRows();
  assert.equal(rows.length, 4);
  assert.ok(rows[0].id);

  const dup = await findRecentDuplicate(BEHAT_SURVEY, `${TEST_FP}-1`, 24 * 60 * 60 * 1000);
  assert.ok(dup);
  assert.equal(dup.id, rows[0].id);
  assert.equal(await findRecentDuplicate(BEHAT_SURVEY, `${TEST_FP}-nope`, 24 * 60 * 60 * 1000), null);

  const burst = await countRecentResponses({ fingerprint: `${TEST_FP}-1`, sinceMs: 60 * 60 * 1000 });
  assert.equal(burst, 1);

  const valid = await loadResponsesForScope({ surveyId: BEHAT_SURVEY, status: "VALID" });
  assert.equal(valid.filter((r) => (r.fingerprint ?? "").startsWith(TEST_FP)).length, 3);
  const all = await loadResponsesForScope({ surveyId: BEHAT_SURVEY });
  assert.equal(all.filter((r) => (r.fingerprint ?? "").startsWith(TEST_FP)).length, 4);

  const byElection = await loadResponsesForElection(UP_ELECTION, { status: "VALID" });
  assert.ok(byElection.some((r) => r.id === rows[0].id));
  assert.ok(!byElection.some((r) => r.id === rows[3].id), "FLAGGED row excluded from VALID election load");

  const deleted = await deleteResponses((r) => (r.fingerprint ?? "").startsWith(TEST_FP));
  assert.equal(deleted, 4);
  const afterDelete = await loadResponsesForScope({ surveyId: BEHAT_SURVEY });
  assert.equal(afterDelete.filter((r) => (r.fingerprint ?? "").startsWith(TEST_FP)).length, 0);
});

// --- analytics ------------------------------------------------------------

test("analytics: constituency + statewide + homepage tallies from store rows", async () => {
  await seedTestRows();
  try {
    const results = await getConstituencyResults(BEHAT_CONSTITUENCY, UP_ELECTION);
    assert.ok(results);
    assert.equal(results.surveyId, BEHAT_SURVEY);
    const party = results.partyResult;
    assert.ok(party);
    assert.equal(party.total, 3, "only VALID rows count");
    assert.equal(party.options.find((o) => o.key === "bjp")?.count, 2);
    assert.equal(party.options.find((o) => o.key === "sp")?.count, 1);
    assert.ok(results.lastUpdated instanceof Date);

    const statewide = await getStatewideTopIssues(UP_ELECTION, 6);
    assert.ok(statewide.total >= 3);
    assert.equal(statewide.issues.find((i) => i.key === "rojgar")?.count, 2);
    assert.equal(statewide.issues.find((i) => i.key === "shiksha")?.count, 1);
    assert.ok(!statewide.issues.some((i) => i.key === "other"));

    const homepage = await getHomepageIssueStats();
    assert.ok(homepage.total >= 3);
    assert.ok((homepage.percentages.rojgar ?? 0) > 0);
    assert.equal(homepage.percentages.vikas, null, "no Q2 source for vikas");

    const demo = await getConstituencyDemographicBreakdown(BEHAT_CONSTITUENCY, UP_ELECTION, "age_group");
    assert.ok(demo);
    const young = demo.groups.find((g) => g.groupKey === "18-24");
    assert.ok(young);
    assert.equal(young.total, 2);
    assert.equal(young.candidateOptions.find((o) => o.key === "other")?.count, 2);
  } finally {
    await deleteResponses((r) => (r.fingerprint ?? "").startsWith(TEST_FP));
  }
});

test("aggregates: rebuild produces a summary file, load reads it back", async () => {
  await seedTestRows();
  try {
    const agg = await rebuildAggregates(UP_ELECTION, "store-test");
    assert.ok(agg);
    assert.equal(agg.electionId, UP_ELECTION);
    assert.ok(agg.totalResponses >= 3);
    const loaded = await loadAggregates(UP_ELECTION, "store-test");
    assert.ok(loaded);
    assert.equal(loaded.totalResponses, agg.totalResponses);
  } finally {
    await deleteResponses((r) => (r.fingerprint ?? "").startsWith(TEST_FP));
  }
});

// --- content ----------------------------------------------------------------

test("content: FAQ categories + SEO overrides read from the store", async () => {
  const cats = await getFaqCategories();
  assert.ok(cats.length > 0);
  assert.ok(cats.every((c) => c.items.length > 0));
  const published = await loadPublishedFaqCategories(undefined, "en");
  assert.equal(published.length, cats.length);
  assert.equal(await getSeoOverride("/no-such-path"), null);
  assert.deepEqual(await getSeoOverrides(), []);
});

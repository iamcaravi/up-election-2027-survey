// Generates the GitHub data repo's `structure/*` files from the same
// sources the Prisma seed uses, so the store and the old database can never
// drift apart at cutover:
//
//   prisma/data/state-seeds.ts   — states, elections, parties, districts,
//                                  constituencies (names, districts, reserved)
//   src/lib/survey-template-data — the standard 8-question survey template
//   src/lib/enums.ts             — canonical specials, issues, demographics
//   src/lib/faq-data.ts          — the 50-question FAQ seed
//
// Run locally:  npx tsx scripts/generate-structure.ts
// Output:       data/structure/** (+ data/responses/index.json and empty
//               admin/*.json placeholders). Re-running is idempotent —
//               record timestamps are fixed so a regeneration is
//               byte-identical unless a source changed.
//
// IDs are deterministic slug-based strings (never random cuids), so the
// 1 Dec Neon migration can resolve a Neon row to its store record by slug
// alone. Candidates are NOT generated here — they arrive later via import
// (see src/lib/survey-sync.ts); structure/candidates.json starts empty.
// The admin account is NOT generated here either — it is created at
// cutover from the ADMIN_EMAIL/ADMIN_PASSWORD Netlify env vars.

import fs from "node:fs";
import path from "node:path";
import { STATE_SEEDS } from "../prisma/data/state-seeds";
import { slugify } from "../src/lib/slugify";
import {
  CANONICAL_SPECIAL_PARTIES,
  DEFAULT_ISSUES,
  MIN_ANALYTICS_GROUP_SIZE_DEFAULT,
} from "../src/lib/enums";
import {
  buildDefaultOptionRows,
  buildDefaultQuestionDefs,
} from "../src/lib/survey-template-data";
import { FAQ_CATEGORIES } from "../src/lib/faq-data";
import type {
  ConstituencyRecord,
  DistrictRecord,
  ElectionConstituencyRecord,
  ElectionRecord,
  PartyRecord,
  SiteSettingRecord,
  StatePartyRecord,
  StateRecord,
  StructureMeta,
} from "../src/lib/store/types";
import type { SurveyTemplateFile } from "../src/lib/store/structural";

const OUT_ROOT = path.join(process.cwd(), "data");
const STRUCTURE_ROOT = path.join(OUT_ROOT, "structure");

// Fixed record timestamp so regeneration is byte-identical; the real run
// time lives in meta.json only.
const SEED_TIMESTAMP = "2026-11-25T06:30:00.000Z";

function writeJson(relPath: string, data: unknown): void {
  const full = path.join(OUT_ROOT, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  console.log(`wrote ${relPath}`);
}

function main(): void {
  const generatedAt = new Date().toISOString();

  const states: StateRecord[] = [];
  const elections: ElectionRecord[] = [];
  const districts: DistrictRecord[] = [];
  const constituencies: ConstituencyRecord[] = [];
  const parties: PartyRecord[] = [];
  const stateParties: StatePartyRecord[] = [];
  const electionConstituencies: ElectionConstituencyRecord[] = [];
  const surveyRowsByState = new Map<string, Array<Record<string, unknown>>>();

  const partyBySlug = new Map<string, PartyRecord>();

  for (const config of STATE_SEEDS) {
    const stateId = `state:${config.slug}`;
    states.push({
      id: stateId,
      name: config.name,
      slug: config.slug,
      code: config.code,
      shortName: config.shortName ?? null,
      isActive: true,
      createdAt: SEED_TIMESTAMP,
      updatedAt: SEED_TIMESTAMP,
    });

    const electionId = `election:${config.slug}:${config.electionSlug}`;
    elections.push({
      id: electionId,
      stateId,
      name: config.electionName,
      slug: config.electionSlug,
      electionType: "ASSEMBLY",
      year: config.year,
      status: "UPCOMING",
      electionDate: null,
      description: config.electionDescription,
      isActive: true,
      createdAt: SEED_TIMESTAMP,
      updatedAt: SEED_TIMESTAMP,
    });

    // Parties: first-seen state wins the global displayOrder (the Prisma
    // seed's upsert never overwrites displayOrder on conflict).
    for (let i = 0; i < config.parties.length; i++) {
      const p = config.parties[i];
      if (!partyBySlug.has(p.slug)) {
        const record: PartyRecord = {
          id: `party:${p.slug}`,
          nameEnglish: p.nameEnglish,
          nameHindi: p.nameHindi,
          shortName: p.shortName,
          slug: p.slug,
          colorHex: p.colorHex,
          logoUrl: p.logoUrl,
          displayOrder: i,
          isActive: true,
          createdAt: SEED_TIMESTAMP,
          updatedAt: SEED_TIMESTAMP,
        };
        partyBySlug.set(p.slug, record);
        parties.push(record);
      }
      stateParties.push({ stateId, partyId: `party:${p.slug}`, isFeatured: true, displayOrder: i });
    }

    // Districts (unique names, sorted — same as prisma/seed.ts).
    const districtNames = Array.from(new Set(config.constituencyFile.constituencies.map((r) => r[2]))).sort();
    const districtIdByName = new Map<string, string>();
    for (const name of districtNames) {
      const slug = slugify(name);
      const id = `district:${config.slug}:${slug}`;
      districtIdByName.set(name, id);
      districts.push({ id, stateId, name, slug, code: null, createdAt: SEED_TIMESTAMP, updatedAt: SEED_TIMESTAMP });
    }

    // Constituencies (file order; duplicate slugs get -<number>, like the seed).
    const usedSlugs = new Set<string>();
    const surveyRows: Array<Record<string, unknown>> = [];
    for (const [number, name, districtName, reserved] of config.constituencyFile.constituencies) {
      const districtId = districtIdByName.get(districtName);
      if (!districtId) throw new Error(`[${config.name}] Unknown district ${districtName} for AC#${number}`);
      let slug = slugify(name);
      if (usedSlugs.has(slug)) slug = `${slug}-${number}`;
      usedSlugs.add(slug);
      const id = `constituency:${config.slug}:${slug}`;
      constituencies.push({
        id,
        stateId,
        districtId,
        number,
        name,
        slug,
        type: null,
        reservedStatus: reserved,
        currentMlaName: null,
        currentMlaParty: null,
        result2022WinnerName: null,
        result2022WinnerParty: null,
        result2022Margin: null,
        result2022TurnoutPct: null,
        historicalNotes: null,
        isActive: true,
        createdAt: SEED_TIMESTAMP,
        updatedAt: SEED_TIMESTAMP,
      });
      electionConstituencies.push({ electionId, constituencyId: id, isActive: true });
      surveyRows.push({
        id: `survey:${config.slug}:${config.electionSlug}:${slug}`,
        electionId,
        constituencyId: id,
        title: `${name} — ${config.year} विधानसभा सर्वे`,
        description: "Voluntary public-opinion survey. Not an official election result.",
        type: "CONSTITUENCY",
        status: "ACTIVE",
        isActive: true,
        startsAt: null,
        endsAt: null,
        minimumSampleSize: null,
        createdAt: SEED_TIMESTAMP,
        updatedAt: SEED_TIMESTAMP,
      });
    }
    surveyRowsByState.set(config.slug, surveyRows);
    console.log(`state ${config.slug}: ${districtNames.length} districts, ${surveyRows.length} constituencies`);
  }

  // Canonical special parties (displayOrder 900+i, like the seed).
  for (let i = 0; i < CANONICAL_SPECIAL_PARTIES.length; i++) {
    const p = CANONICAL_SPECIAL_PARTIES[i];
    parties.push({
      id: `party:${p.slug}`,
      nameEnglish: p.nameEnglish,
      nameHindi: p.nameHindi,
      shortName: p.shortName,
      slug: p.slug,
      colorHex: p.colorHex,
      logoUrl: null,
      displayOrder: 900 + i,
      isActive: true,
      createdAt: SEED_TIMESTAMP,
      updatedAt: SEED_TIMESTAMP,
    });
  }

  // Survey template: the standard question set with every option EXCEPT
  // party_preference (per-state, injected at read time) and candidate
  // options (per-constituency, resolved at read time — only "other" here).
  const questionDefs = buildDefaultQuestionDefs();
  const questionIdByKey = new Map(questionDefs.map((q) => [q.key, `question:template:${q.key}`]));
  const optionRows = buildDefaultOptionRows(questionIdByKey, []);
  const template: SurveyTemplateFile = {
    questions: questionDefs.map((q) => {
      const options = optionRows
        .filter((o) => o.questionId === questionIdByKey.get(q.key))
        .filter((o) => q.key !== "party_preference")
        .map((o) => ({
          key: o.key,
          label: o.label,
          order: o.order,
          partyId: o.partyId ?? null,
          candidateRef: null as string | null,
        }));
      return {
        key: q.key,
        label: q.label,
        type: (q.type ?? "SINGLE_CHOICE") as "SINGLE_CHOICE" | "MULTIPLE_CHOICE" | "TEXT",
        required: q.required,
        allowSkip: q.allowSkip,
        order: q.order,
        options,
      };
    }),
  };

  const settings: SiteSettingRecord[] = [
    { key: "MIN_ANALYTICS_GROUP_SIZE", value: JSON.stringify(MIN_ANALYTICS_GROUP_SIZE_DEFAULT) },
    {
      key: "ELECTION_PERIOD_MODE",
      value: JSON.stringify({
        restricted: false,
        note: "Normal publication mode. Set restricted:true during the statutory silence period ahead of polling, per Election Commission guidance.",
      }),
    },
    { key: "ISSUES_LIST", value: JSON.stringify(DEFAULT_ISSUES) },
    { key: "SYNTHETIC_DATA_MODE", value: JSON.stringify(false) },
  ];

  const meta: StructureMeta = {
    generatedAt,
    generator: "scripts/generate-structure.ts",
    source: "prisma/data/state-seeds.ts + src/lib/survey-template-data.ts + src/lib/enums.ts + src/lib/faq-data.ts",
    states: STATE_SEEDS.map((c) => c.slug),
  };

  writeJson("structure/meta.json", meta);
  writeJson("structure/states.json", states);
  writeJson("structure/elections.json", elections);
  writeJson("structure/districts.json", districts);
  writeJson("structure/constituencies.json", constituencies);
  writeJson("structure/parties.json", parties);
  writeJson("structure/state-parties.json", stateParties);
  writeJson("structure/election-constituencies.json", electionConstituencies);
  writeJson("structure/survey-template.json", template);
  for (const [stateSlug, rows] of surveyRowsByState) {
    writeJson(`structure/surveys/${stateSlug}.json`, rows);
  }
  writeJson("structure/candidates.json", []);
  writeJson("structure/settings.json", settings);
  writeJson("structure/content/faq.json", FAQ_CATEGORIES);
  writeJson("structure/content/seo.json", []);
  writeJson("structure/content/blocks.json", []);
  writeJson("structure/content/media-assets.json", []);
  writeJson("admin/users.json", []);
  writeJson("admin/audit-log.json", []);
  writeJson("admin/moderation-flags.json", []);
  writeJson("responses/index.json", { months: [] });

  console.log(
    `done: ${states.length} states, ${elections.length} elections, ${districts.length} districts, ` +
      `${constituencies.length} constituencies, ${parties.length} parties, ${template.questions.length} template questions`
  );
}

main();

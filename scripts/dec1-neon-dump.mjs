// dec1-neon-dump.mjs — read-only dump of the old Neon project "Voter Survey India"
// (ID cool-band-39050243) for the 1 Dec 2026 quota-reset migration.
//
// Usage (1 Dec, after the user supplies the connection string):
//   DATABASE_URL='postgres://...' node scripts/dec1-neon-dump.mjs [outDir]
//   DATABASE_URL='postgres://...' node scripts/dec1-neon-dump.mjs --dry-run
//
// --dry-run connects and prints the table list + row counts only; writes nothing.
// Default outDir: ./neon-dump-YYYYMMDD-HHMMSS (one JSON file per table + manifest.json
// with row counts and sha256 per file). The script only runs SELECTs; it never
// writes to the database. The connection string is read from the environment and
// is never printed or written to disk.
//
// Transport: uses the neon() HTTP driver, the same route that reached Neon on
// 25 Nov 2026 (Neon answered 402 quota-exhausted, so transport + password were
// proven; only the quota blocked queries). Raw TCP 5432 is blocked by this VM's
// proxy, and the Client/WebSocket route is untested here — do not switch to it.
import { neon } from '@neondatabase/serverless';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Supply the old Neon project connection string via the environment.');
  process.exit(2);
}
const dryRun = process.argv.includes('--dry-run');
const outArg = process.argv.slice(2).find((a) => !a.startsWith('--'));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const outDir = outArg || `neon-dump-${stamp}`;

const IDENT = /^[a-z_][a-z0-9_]*$/;
const sql = neon(url);
const tables = await sql.query(
  `SELECT table_name FROM information_schema.tables
   WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
   ORDER BY table_name`,
  [],
);
console.log(`Found ${tables.length} tables.`);
if (!dryRun) mkdirSync(outDir, { recursive: true });
const manifest = { dumped_at: new Date().toISOString(), tables: {} };
for (const { table_name: t } of tables) {
  if (!IDENT.test(t)) { console.warn(`Skipping unexpected table name: ${t}`); continue; }
  const rows = await sql.query(`SELECT * FROM "${t}"`, []);
  console.log(`${t}: ${rows.length} rows`);
  if (!dryRun) {
    const body = JSON.stringify(rows, null, 1);
    writeFileSync(join(outDir, `${t}.json`), body);
    manifest.tables[t] = {
      rows: rows.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    };
  }
}
if (!dryRun) {
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  console.log(`Dump written to ${outDir}/ (manifest.json has counts + sha256).`);
} else {
  console.log('Dry run only — nothing written.');
}

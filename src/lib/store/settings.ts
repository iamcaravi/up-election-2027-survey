// Site settings store — backs getSiteSetting() (src/lib/data.ts).
// Settings live in `structure/settings.json` in the data repo, one row per
// key with a JSON-encoded value, exactly like the old site_settings table.
// Reads go through the ghdb cache; writes go to GitHub (admin only, phase
// 2 — this phase only reads settings on public paths).

import "server-only";

import { readJsonFile, writeJsonFile } from "../ghdb";
import { getSiteSettingRows } from "./structural";
import type { SiteSettingRecord } from "./types";

const SETTINGS_PATH = "structure/settings.json";

export async function getSetting<T = unknown>(key: string, fallback: T): Promise<T> {
  const rows = await getSiteSettingRows();
  const row = rows.find((r) => r.key === key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

/** Admin-only: upserts one setting in the data repo. */
export async function setSetting(key: string, value: unknown): Promise<void> {
  const rows = (await readJsonFile<SiteSettingRecord[]>(SETTINGS_PATH)) ?? [];
  const encoded = JSON.stringify(value);
  const idx = rows.findIndex((r) => r.key === key);
  if (idx >= 0) rows[idx] = { ...rows[idx], value: encoded };
  else rows.push({ key, value: encoded });
  await writeJsonFile(SETTINGS_PATH, rows, `settings: set ${key}`);
}

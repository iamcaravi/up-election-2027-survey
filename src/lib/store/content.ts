// Content store — FAQ, content blocks and SEO overrides.
// The public FAQ page reads the bundled src/lib/faq-data.ts directly, so
// this module backs the store copies (generated from that same source) and
// the admin-editable content in the data repo. Content lives in
// `structure/content/*.json`.

import "server-only";

import { readJsonFile, writeJsonFile } from "../ghdb";
import type { ContentBlockRecord, FaqCategoryRecord, SeoOverrideRecord } from "./types";

export interface MediaAssetRecord {
  id: string;
  url: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  altText: string | null;
  caption: string | null;
  uploadedBy: string | null;
  createdAt: string;
}

const FAQ_PATH = "structure/content/faq.json";
const SEO_PATH = "structure/content/seo.json";
const BLOCKS_PATH = "structure/content/blocks.json";
const MEDIA_ASSETS_PATH = "structure/content/media-assets.json";

export async function getFaqCategories(): Promise<FaqCategoryRecord[]> {
  return (await readJsonFile<FaqCategoryRecord[]>(FAQ_PATH)) ?? [];
}

export async function getSeoOverrides(): Promise<SeoOverrideRecord[]> {
  return (await readJsonFile<SeoOverrideRecord[]>(SEO_PATH)) ?? [];
}

export async function getSeoOverride(path: string): Promise<SeoOverrideRecord | null> {
  const overrides = await getSeoOverrides();
  return overrides.find((o) => o.path === path) ?? null;
}

export async function getMediaAsset(id: string): Promise<MediaAssetRecord | null> {
  const assets = (await readJsonFile<MediaAssetRecord[]>(MEDIA_ASSETS_PATH)) ?? [];
  return assets.find((a) => a.id === id) ?? null;
}

export async function getContentBlocks(): Promise<ContentBlockRecord[]> {
  return (await readJsonFile<ContentBlockRecord[]>(BLOCKS_PATH)) ?? [];
}

export async function getContentBlock(slotKey: string): Promise<ContentBlockRecord | null> {
  const blocks = await getContentBlocks();
  return blocks.find((b) => b.slotKey === slotKey) ?? null;
}

/** Admin-only: replaces the whole FAQ file in the data repo. */
export async function setFaqCategories(categories: FaqCategoryRecord[]): Promise<void> {
  await writeJsonFile(FAQ_PATH, categories, "content: update FAQ");
}

/** Admin-only: upserts one SEO override in the data repo. */
export async function setSeoOverride(override: SeoOverrideRecord): Promise<void> {
  const overrides = await getSeoOverrides();
  const idx = overrides.findIndex((o) => o.path === override.path);
  if (idx >= 0) overrides[idx] = override;
  else overrides.push(override);
  await writeJsonFile(SEO_PATH, overrides, `content: update SEO override ${override.path}`);
}

/** Admin-only: removes one SEO override from the data repo (no-op when absent). */
export async function removeSeoOverride(path: string): Promise<void> {
  const overrides = await getSeoOverrides();
  const kept = overrides.filter((o) => o.path !== path);
  if (kept.length === overrides.length) return;
  await writeJsonFile(SEO_PATH, kept, `content: remove SEO override ${path}`);
}

/** Admin-only: upserts one content block in the data repo. */
export async function setContentBlock(block: ContentBlockRecord): Promise<void> {
  const blocks = await getContentBlocks();
  const idx = blocks.findIndex((b) => b.slotKey === block.slotKey);
  if (idx >= 0) blocks[idx] = block;
  else blocks.push(block);
  await writeJsonFile(BLOCKS_PATH, blocks, `content: update block ${block.slotKey}`);
}

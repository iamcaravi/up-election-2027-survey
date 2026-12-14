import "server-only";
import type { Metadata } from "next";
import { getSeoOverride, getSeoOverrides, getMediaAsset, setSeoOverride, removeSeoOverride } from "./store/content";
import type { SeoOverrideRecord } from "./store/types";

export interface SeoOverrideInput {
  title?: string | null;
  description?: string | null;
  ogImageAssetId?: string | null;
  noindex?: boolean;
}

export { getSeoOverride };

export async function listSeoOverrides() {
  return (await getSeoOverrides()).sort((a, b) => a.path.localeCompare(b.path));
}

export async function upsertSeoOverride(path: string, data: SeoOverrideInput, editorEmail: string) {
  const existing = (await getSeoOverride(path)) ?? { path };
  const record: SeoOverrideRecord = {
    ...existing,
    title: data.title ?? undefined,
    description: data.description ?? undefined,
    ogImageAssetId: data.ogImageAssetId ?? undefined,
    noindex: data.noindex ?? undefined,
    updatedBy: editorEmail,
  };
  await setSeoOverride(record);
  return record;
}

/** No-op when no override exists for `path` — resetting an already-default
 *  page is always safe. */
export async function resetSeoOverride(path: string): Promise<void> {
  await removeSeoOverride(path);
}

// Layers a persisted SeoOverride on top of an already-built Metadata object
// (the output of buildPageMetadata(), src/lib/seo.ts) — only replaces
// fields explicitly configured in the override row, and returns `base`
// completely unchanged when no override row exists for `path`. Deliberately
// never touches `base.alternates` (canonical-URL construction stays
// buildPageMetadata()'s alone) — there is no way to override canonical
// through this function, by design.
export async function applySeoOverride(base: Metadata, path: string): Promise<Metadata> {
  const override = await getSeoOverride(path);
  if (!override) return base;

  const title = typeof override.title === "string" && override.title ? override.title : undefined;
  const description = typeof override.description === "string" && override.description ? override.description : undefined;

  let ogImageUrl: string | undefined;
  if (typeof override.ogImageAssetId === "string" && override.ogImageAssetId) {
    const asset = await getMediaAsset(override.ogImageAssetId);
    ogImageUrl = asset?.url;
  }

  const openGraph: Metadata["openGraph"] = {
    ...base.openGraph,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(ogImageUrl ? { images: [{ url: ogImageUrl }] } : {}),
  };

  const twitter: Metadata["twitter"] = {
    ...base.twitter,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };

  return {
    ...base,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    openGraph,
    twitter,
    ...(override.noindex ? { robots: { index: false, follow: false } } : {}),
  };
}

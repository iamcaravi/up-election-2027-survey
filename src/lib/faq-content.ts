import "server-only";
import { getFaqCategories } from "./store/content";
import type { FaqCategory } from "./faq-data";
import type { Locale } from "./i18n/LocaleProvider";

// Loads the PUBLISHED public FAQ content, grouped into the same
// FaqCategory[] shape src/lib/faq-data.ts's static array used to provide —
// so the public page and its FAQPage JSON-LD (built from this exact return
// value) never see an unpublished draft question.
//
// The store copy (structure/content/faq.json, generated from faq-data.ts)
// is the seed snapshot: every item in it is published, English-only. The
// locale fallback therefore always resolves to the English text for now —
// the same rule the old DB version applied whenever an item had no Hindi
// counterpart filled in. Admin FAQ edits (phase 2) will add per-item Hindi
// variants and a published flag to the store file; until then the file and
// the admin DB can diverge after an admin edit (known phase-1 split).
//
// The first parameter used to accept a PrismaClient for tests; it is kept
// (ignored) so existing callers keep compiling.
export async function loadPublishedFaqCategories(_client?: unknown, _locale: Locale = "en"): Promise<FaqCategory[]> {
  const categories = await getFaqCategories();
  return categories.map((c) => ({ id: c.id, label: c.label, items: c.items.map((i) => ({ q: i.q, a: i.a })) }));
}

import { learnSearch, mainTitle, replaceStandalone, searchText, slugify } from "./watch-sites.js";
import type { SavedItem } from "./types.js";

/**
 * "Read sites": places to read a book on the shelf. Two kinds:
 * - a few built-in free, legal libraries (public-domain books, free borrowing, free web fiction), each of which
 *   the user can switch off;
 * - sites the user adds by pasting one book's page, from which Kept learns how that site builds its addresses,
 *   the same way watch sites work for movies and series.
 * Kept only builds the links; it never visits the sites.
 */

/**
 * Parts of an address filled in per book. `q_*`/`qm_*` are the title as search text (`qm` is the part before a
 * colon), `author_*` the first author the same way, `slug`/`author_slug` the same as `the-way-of-kings`.
 * `chapter` is one past your progress, for chapter pages of web novels and manga.
 */
export type ReadToken =
  | "ol_id"
  | "slug"
  | "author_slug"
  | "q_plus"
  | "q_pct"
  | "qm_plus"
  | "qm_pct"
  | "author_plus"
  | "author_pct"
  | "chapter";

const IDENTIFYING = /\{(ol_id|slug|q_plus|q_pct|qm_plus|qm_pct)\}/;
const ALL_TOKENS = /\{(ol_id|slug|author_slug|q_plus|q_pct|qm_plus|qm_pct|author_plus|author_pct|chapter)\}/g;

export interface ReadSite {
  host: string;
  /** The address with parts to fill in, such as `https://example.com/novel/{slug}/chapter-{chapter}`. */
  template: string;
  /** False when switched off without being removed. Missing means on. */
  enabled?: boolean;
}

export const READ_SITES_KEY = "keepshelf_read_sites";
/** Which built-in sites the user switched on or off, by id. Only changes from the default are stored. */
export const READ_DEFAULTS_KEY = "keepshelf_read_defaults";
export const MAX_READ_SITES = 10;

/** What Kept knows about a book that an address might contain. */
export interface BookFacts {
  title: string;
  /** The first author only, since sites search by one name. */
  author?: string;
  /** Open Library work id, such as "OL17930368W". */
  olId?: string;
  /** The next chapter: one past your progress, or 1. */
  chapter?: number;
}

/** "Brandon Sanderson, Someone Else" to "Brandon Sanderson". */
function firstAuthor(author: string | undefined): string | undefined {
  const first = author?.split(/,|&|;|\band\b/)[0]?.trim();
  return first || undefined;
}

export function bookFacts(item: SavedItem): BookFacts | undefined {
  if (item.type !== "book") return undefined;
  const olId = /\/works\/(OL\d+W)\b/.exec(item.bookInfo?.workKey ?? "")?.[1] ?? /openlibrary\.org\/works\/(OL\d+W)\b/.exec(item.sourceUrl ?? "")?.[1];
  return { title: item.title, author: firstAuthor(item.author), olId, chapter: (item.progressCurrent ?? 0) + 1 };
}

/* ── Built-in sites ──────────────────────────────────────── */

export interface DefaultReadSite {
  id: string;
  name: string;
  host: string;
  /** On until the user switches it off. */
  on: boolean;
  /** What the site has, for the settings list. */
  note: string;
  url(facts: BookFacts): { url: string; search: boolean };
}

const titleAndAuthor = (facts: BookFacts) =>
  searchText([mainTitle(facts.title) ?? facts.title, facts.author ?? ""].join(" "), "plus");

export const DEFAULT_READ_SITES: readonly DefaultReadSite[] = [
  {
    id: "openlibrary",
    name: "Open Library",
    host: "openlibrary.org",
    on: true,
    note: "Borrow modern books for free with a free account.",
    url: (f) =>
      f.olId
        ? { url: `https://openlibrary.org/works/${f.olId}`, search: false }
        : { url: `https://openlibrary.org/search?q=${titleAndAuthor(f)}`, search: true },
  },
  {
    id: "gutenberg",
    name: "Project Gutenberg",
    host: "gutenberg.org",
    on: true,
    note: "Free public-domain classics.",
    url: (f) => ({ url: `https://www.gutenberg.org/ebooks/search/?query=${titleAndAuthor(f)}`, search: true }),
  },
  {
    id: "standardebooks",
    name: "Standard Ebooks",
    host: "standardebooks.org",
    on: false,
    note: "Public-domain classics, carefully re-typeset.",
    url: (f) => ({ url: `https://standardebooks.org/ebooks?query=${titleAndAuthor(f)}`, search: true }),
  },
  {
    id: "archive",
    name: "Internet Archive",
    host: "archive.org",
    on: false,
    note: "Free texts and borrowable books.",
    url: (f) => ({ url: `https://archive.org/search?query=${titleAndAuthor(f)}`, search: true }),
  },
  {
    id: "royalroad",
    name: "Royal Road",
    host: "royalroad.com",
    on: false,
    note: "Free web novels.",
    url: (f) => ({ url: `https://www.royalroad.com/fictions/search?title=${searchText(f.title, "plus")}`, search: true }),
  },
];

/** Keeps only known ids with a true or false value. */
export function sanitizeReadDefaults(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const site of DEFAULT_READ_SITES) {
    const value = (raw as Record<string, unknown>)[site.id];
    if (typeof value === "boolean" && value !== site.on) out[site.id] = value;
  }
  return out;
}

export function isDefaultOn(site: DefaultReadSite, overrides: Record<string, boolean>): boolean {
  return overrides[site.id] ?? site.on;
}

/* ── Learning a site from one example ────────────────────── */

export type ReadLearnResult = { ok: true; site: ReadSite } | { ok: false; error: string };

/**
 * Replaces a slug where it stands as its own part of the path. Next to an earlier replacement, or (for an
 * author) after a dash, it still counts, so `the-way-of-kings-brandon-sanderson` learns both.
 */
function replaceSlug(text: string, value: string, token: string, afterDash: boolean): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = afterDash ? "(?:(?<![\\w-])|(?<=-))" : "(?:(?<![\\w-])|(?<=\\}-))";
  const after = "(?:(?![\\w-])|(?=-\\{)|(?=-(?:chapter|chap|ch|episode|ep)\\b))";
  return text.replace(new RegExp(`${before}${escaped}${after}`, "gi"), token);
}

export function learnReadPattern(exampleUrl: string, facts: BookFacts): ReadLearnResult {
  let url: URL;
  try {
    url = new URL(exampleUrl.trim());
  } catch {
    return { ok: false, error: "That doesn't look like a web address." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "Only http and https addresses work." };
  if (!url.hostname.includes(".") || /^[\d.]+$/.test(url.hostname)) {
    return { ok: false, error: "Use the address of a page on the site, not a local one." };
  }

  let rest = url.pathname + url.search;
  // A chapter number (…/chapter-12, ?chapter=12) becomes "the next chapter".
  rest = rest.replace(/(?<![a-z])(chapter|chap|ch|episode|ep)([-_/=])(\d+)(?!\d)/gi, "$1$2{chapter}");
  if (facts.olId) rest = replaceStandalone(rest, facts.olId, "{ol_id}");
  if (facts.author) {
    rest = replaceStandalone(rest, searchText(facts.author, "plus"), "{author_plus}");
    if (facts.author.includes(" ")) rest = replaceStandalone(rest, searchText(facts.author, "percent"), "{author_pct}");
    const authorSlug = slugify(facts.author);
    if (authorSlug.includes("-")) rest = replaceSlug(rest, authorSlug, "{author_slug}", true);
  }
  // A search page has the title as text; otherwise look for it as a slug.
  const searched = learnSearch(rest, facts);
  if (searched !== undefined) {
    rest = searched;
  } else {
    const slug = slugify(facts.title);
    if (slug) rest = replaceSlug(rest, slug, "{slug}", false);
  }

  if (!IDENTIFYING.test(rest)) {
    return {
      ok: false,
      error:
        "Couldn't find the book's title in that address. Check that it is that book's own page. If the site adds random " +
        `letters to its addresses, paste the address of a search for "${mainTitle(facts.title) ?? facts.title}" instead.`,
    };
  }
  return { ok: true, site: { host: url.hostname.toLowerCase(), template: `${url.origin}${rest}` } };
}

/** The page for a book on a site, or undefined when something the address needs isn't known. */
export function buildReadUrl(site: Pick<ReadSite, "template">, facts: BookFacts): string | undefined {
  let missing = false;
  const main = mainTitle(facts.title) ?? facts.title;
  const url = site.template.replace(ALL_TOKENS, (_, token: ReadToken) => {
    const values: Record<ReadToken, string | undefined> = {
      ol_id: facts.olId,
      slug: slugify(facts.title),
      author_slug: facts.author ? slugify(facts.author) : undefined,
      q_plus: searchText(facts.title, "plus"),
      q_pct: searchText(facts.title, "percent"),
      qm_plus: searchText(main, "plus"),
      qm_pct: searchText(main, "percent"),
      author_plus: facts.author ? searchText(facts.author, "plus") : undefined,
      author_pct: facts.author ? searchText(facts.author, "percent") : undefined,
      chapter: String(facts.chapter ?? 1),
    };
    const value = values[token];
    if (!value) missing = true;
    return value ?? "";
  });
  return missing ? undefined : url;
}

/** True when a learned site opens its search, not the book's own page. */
export function isReadSearch(site: Pick<ReadSite, "template">): boolean {
  return /\{qm?_(plus|pct)\}/.test(site.template) && !/\{(ol_id|slug)\}/.test(site.template);
}

const TOKEN_LABELS: Record<ReadToken, string> = {
  ol_id: "Open Library id",
  slug: "title",
  author_slug: "author",
  q_plus: "title",
  q_pct: "title",
  qm_plus: "title",
  qm_pct: "title",
  author_plus: "author",
  author_pct: "author",
  chapter: "next chapter",
};

/** The pattern in plain words: `example.com/novel/‹title›/chapter-‹next chapter›`. */
export function describeReadPattern(site: Pick<ReadSite, "template">): string {
  return site.template.replace(/^https?:\/\//i, "").replace(ALL_TOKENS, (_, token: ReadToken) => `‹${TOKEN_LABELS[token]}›`);
}

export interface ReadLink {
  host: string;
  url: string;
  search: boolean;
}

/** Links for a book: the built-in sites that are on, then the user's own. */
export function readLinks(item: SavedItem, sites: ReadSite[], overrides: Record<string, boolean>): ReadLink[] {
  const facts = bookFacts(item);
  if (!facts) return [];
  const links: ReadLink[] = [];
  for (const site of DEFAULT_READ_SITES) {
    if (isDefaultOn(site, overrides)) links.push({ host: site.host, ...site.url(facts) });
  }
  for (const site of sites) {
    if (site.enabled === false) continue;
    const url = buildReadUrl(site, facts);
    if (url) links.push({ host: site.host, url, search: isReadSearch(site) });
  }
  return links;
}

/* ── Storage ─────────────────────────────────────────────── */

/** Keeps only well-formed sites, one per host. */
export function sanitizeReadSites(raw: unknown): ReadSite[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const sites: ReadSite[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { template, enabled } = entry as Record<string, unknown>;
    if (typeof template !== "string" || !IDENTIFYING.test(template)) continue;
    const host = /^https?:\/\/([^/?#]+)/i.exec(template)?.[1]?.toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    sites.push({ host, template, ...(enabled === false ? { enabled: false } : {}) });
  }
  return sites.slice(0, MAX_READ_SITES);
}

export async function getReadSettings(): Promise<{ sites: ReadSite[]; defaults: Record<string, boolean> }> {
  const stored = await chrome.storage.local.get([READ_SITES_KEY, READ_DEFAULTS_KEY]);
  return { sites: sanitizeReadSites(stored[READ_SITES_KEY]), defaults: sanitizeReadDefaults(stored[READ_DEFAULTS_KEY]) };
}

/** Adds a site, or replaces the one saved for the same host in place. */
export async function saveReadSite(site: ReadSite): Promise<ReadSite[]> {
  const { sites: current } = await getReadSettings();
  const index = current.findIndex((s) => s.host === site.host);
  if (index === -1 && current.length >= MAX_READ_SITES) throw new Error(`You can add up to ${MAX_READ_SITES} sites. Remove one first.`);
  const sites = index === -1 ? [...current, site] : current.map((s, i) => (i === index ? site : s));
  await chrome.storage.local.set({ [READ_SITES_KEY]: sites });
  return sites;
}

export async function removeReadSite(host: string): Promise<ReadSite[]> {
  const sites = (await getReadSettings()).sites.filter((s) => s.host !== host);
  await chrome.storage.local.set({ [READ_SITES_KEY]: sites });
  return sites;
}

export async function setReadDefault(id: string, on: boolean): Promise<Record<string, boolean>> {
  const { defaults } = await getReadSettings();
  const next = sanitizeReadDefaults({ ...defaults, [id]: on });
  await chrome.storage.local.set({ [READ_DEFAULTS_KEY]: next });
  return next;
}

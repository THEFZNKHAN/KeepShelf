import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  bookFacts, buildReadUrl, DEFAULT_READ_SITES, describeReadPattern, getReadSettings, isReadSearch, learnReadPattern, MAX_READ_SITES,
  readLinks, READ_SITES_KEY, removeReadSite, sanitizeReadDefaults, sanitizeReadSites, saveReadSite, setReadDefault,
} from "../dist-test/read-sites.js";

const store = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, store[k]])),
      set: async (v) => { Object.assign(store, JSON.parse(JSON.stringify(v))); },
    },
  },
};
beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; });

const kings = { title: "The Way of Kings", author: "Brandon Sanderson", olId: "OL15358691W", chapter: 1 };
const dune = { title: "Dune", author: "Frank Herbert", chapter: 1 };
const learn = (url, facts) => { const r = learnReadPattern(url, facts); assert.equal(r.ok, true, r.error); return r.site; };
const book = (extra = {}) => ({ type: "book", title: "The Way of Kings", author: "Brandon Sanderson, Someone", sourceUrl: "", ...extra });

test("bookFacts reads the first author, the Open Library id and the next chapter", () => {
  assert.deepEqual(bookFacts(book({ bookInfo: { workKey: "/works/OL15358691W" }, progressCurrent: 11 })), { ...kings, chapter: 12 });
  assert.equal(bookFacts(book({ sourceUrl: "https://openlibrary.org/works/OL1W/x" })).olId, "OL1W");
  assert.equal(bookFacts(book()).chapter, 1);
  assert.equal(bookFacts({ type: "movie", title: "Heat", sourceUrl: "" }), undefined);
});

test("learns a title slug with the next chapter", () => {
  const site = learn("https://novels.example/novel/the-way-of-kings/chapter-37", kings);
  assert.equal(site.template, "https://novels.example/novel/{slug}/chapter-{chapter}");
  assert.equal(buildReadUrl(site, { title: "Mother of Learning", chapter: 5 }), "https://novels.example/novel/mother-of-learning/chapter-5");
  assert.equal(describeReadPattern(site), "novels.example/novel/‹title›/chapter-‹next chapter›");
});

test("learns a slug that has the author on the end", () => {
  const site = learn("https://books.example/read/the-way-of-kings-brandon-sanderson", kings);
  assert.equal(site.template, "https://books.example/read/{slug}-{author_slug}");
  assert.equal(buildReadUrl(site, dune), "https://books.example/read/dune-frank-herbert");
  assert.equal(buildReadUrl(site, { title: "No Author" }), undefined);
});

test("learns a search with title and author, and a one-word title", () => {
  const site = learn("https://books.example/search?q=the+way+of+kings+brandon+sanderson", kings);
  assert.equal(site.template, "https://books.example/search?q={q_plus}+{author_plus}");
  assert.equal(isReadSearch(site), true);
  assert.equal(buildReadUrl(site, dune), "https://books.example/search?q=Dune+Frank+Herbert");
  assert.equal(learn("https://books.example/search?q=dune", dune).template, "https://books.example/search?q={q_plus}");
});

test("learns an Open Library id", () => {
  const site = learn("https://lib.example/works/OL15358691W/read", kings);
  assert.equal(site.template, "https://lib.example/works/{ol_id}/read");
  assert.equal(isReadSearch(site), false);
  assert.equal(buildReadUrl(site, dune), undefined);
});

test("refuses addresses that don't name the book", () => {
  assert.equal(learnReadPattern("not a url", kings).ok, false);
  assert.equal(learnReadPattern("ftp://x.example/the-way-of-kings", kings).ok, false);
  assert.match(learnReadPattern("https://x.example/book/a8f3k2", kings).error, /search for "The Way of Kings"/);
});

test("readLinks lists the built-in sites that are on, then the user's own", () => {
  const own = { host: "novels.example", template: "https://novels.example/novel/{slug}" };
  const off = { ...own, host: "off.example", template: "https://off.example/{slug}", enabled: false };
  const links = readLinks(book({ bookInfo: { workKey: "/works/OL15358691W" } }), [own, off], {});
  assert.deepEqual(links.map((l) => l.host), ["openlibrary.org", "gutenberg.org", "novels.example"]);
  assert.deepEqual(links[0], { host: "openlibrary.org", url: "https://openlibrary.org/works/OL15358691W", search: false });
  assert.equal(links[1].url, "https://www.gutenberg.org/ebooks/search/?query=The+Way+of+Kings+Brandon+Sanderson");
  const switched = readLinks(book(), [], { openlibrary: false, royalroad: true });
  assert.deepEqual(switched.map((l) => l.host), ["gutenberg.org", "royalroad.com"]);
  assert.equal(readLinks(book(), [], {}).find((l) => l.host === "openlibrary.org").search, true);
  assert.deepEqual(readLinks({ type: "movie", title: "Heat", sourceUrl: "" }, [own], {}), []);
});

test("sanitizers keep only valid values", () => {
  assert.deepEqual(sanitizeReadDefaults({ openlibrary: false, gutenberg: true, royalroad: true, nope: true, archive: "x" }), { openlibrary: false, royalroad: true });
  assert.deepEqual(sanitizeReadDefaults(null), {});
  const good = { template: "https://a.example/{slug}" };
  assert.deepEqual(sanitizeReadSites([good, good, { template: "https://b.example/x" }, null, { template: 3 }, { ...good, template: "https://c.example/{slug}", enabled: false }]), [
    { host: "a.example", template: "https://a.example/{slug}" },
    { host: "c.example", template: "https://c.example/{slug}", enabled: false },
  ]);
  assert.equal(DEFAULT_READ_SITES.length, 5);
});

test("save, replace, limit, remove, and switch built-in sites", async () => {
  const mk = (n) => ({ host: `s${n}.example`, template: `https://s${n}.example/{slug}` });
  await saveReadSite(mk(1));
  await saveReadSite({ ...mk(1), enabled: false });
  assert.deepEqual((await getReadSettings()).sites, [{ ...mk(1), enabled: false }]);
  for (let n = 2; n <= MAX_READ_SITES; n++) await saveReadSite(mk(n));
  await assert.rejects(() => saveReadSite(mk(99)), /up to 10/);
  await removeReadSite("s2.example");
  assert.equal(store[READ_SITES_KEY].length, MAX_READ_SITES - 1);
  assert.deepEqual(await setReadDefault("gutenberg", false), { gutenberg: false });
  assert.deepEqual(await setReadDefault("gutenberg", true), {});
});

import {
  saveItem,
  getAllItems,
  deleteItems,
  clearAll,
  updateItem,
  importItems,
  mergeItems,
  restoreItems,
  deleteRemovedItems,
  STORAGE_KEY,
} from "../shared/storage.js";
import {
  getKeepSettings,
  setKeepSettings,
} from "../shared/keep-settings.js";
import { syncItemToKeep, testKeepAppend, getLastKeepResult, clearLastKeepResult } from "../shared/keep-sync.js";
import type { KeepSyncResult } from "../shared/keep-settings.js";
import type { NewItem } from "../shared/items.js";
import { requestPageData } from "../shared/page-data.js";
import type { EditableFields, MessageAction, MessageResponse, SavedItem, UserFields } from "../shared/types.js";
import { isBookInfoEnabled, setBookInfoEnabled } from "../shared/book-info-settings.js";
import { OpenLibraryError, createOpenLibraryClient, isBookItem, lookupBook } from "../shared/openlibrary.js";
import { getTmdbAuth, setTmdbToken } from "../shared/tmdb-settings.js";
import {
  TmdbError,
  createTmdbClient,
  fetchDetails,
  fetchEpisodeRatings,
  isEnrichable,
  isStale,
  lacksSeasons,
  lookupInfo,
  mustPurge,
  parseTmdbToken,
} from "../shared/tmdb.js";
import { isFresh, sanitizeRatings } from "../shared/episode-ratings.js";
import {
  MAX_QUERY,
  MIN_QUERY,
  franchiseBase,
  matchesFranchise,
  mergeFranchise,
  newItemFromResult,
  parseResultList,
  parseSearchResults,
  sanitizeResult,
  sanitizeTmdbRef,
  type TmdbRef,
} from "../shared/tmdb-search.js";
import { TRAILER_LANGUAGES, pickTrailer } from "../shared/trailer.js";
import { newTitlesOnly, type TraktTitle } from "../shared/trakt-recs.js";
import type { TmdbSearchResult } from "../shared/tmdb-search.js";
import { findNearDuplicates } from "../shared/fuzzy.js";
import { applyStatus, buildUserPatch, isItemStatus } from "../shared/user-data.js";
import {
  getNotified,
  isNewSeasonRemindersEnabled,
  isRemindersEnabled,
  setNewSeasonRemindersEnabled,
  setNotified,
  setRemindersEnabled,
} from "../shared/reminders-settings.js";
import { seasonsFinished } from "../shared/seasons.js";
import { describeReminders, dueReminders, needsSeasonRecord, pruneNotified, selectForRefresh } from "../shared/reminders.js";
import { flashBadge, startBadgeUpdates } from "./badge.js";
import {
  TRAKT_ALARM,
  connect as connectTrakt,
  disconnect as disconnectTrakt,
  previewTrakt,
  previewPull,
  applyPull,
  communityRating,
  traktPageFor,
  traktForYou,
  traktRelated,
  autoPull,
  syncPullAlarm,
  TRAKT_PULL_ALARM,
  scheduleTraktSync,
  setClientId as setTraktClientId,
  setOptions as setTraktOptions,
  syncTrakt,
  traktStatus,
  useSerialQueue,
} from "./trakt.js";

// Storage writes are read-modify-write and Keep sync drives a single tab, so these must not overlap.
const SERIAL_ACTIONS = new Set<MessageAction["action"]>([
  "save",
  "delete",
  "update",
  "setStatus",
  "syncKeep",
  "import",
  "merge",
  "restore",
  "setRemindersEnabled",
  "setNewSeasonReminders",
  "checkReminders",
  "setTmdbToken",
  "setBookInfoEnabled",
  "enrichBooks",
  "removeBookMatch",
  "enrich",
  "removeTmdbMatch",
  "setTmdbMatch",
  "refreshStaleTmdb",
  "refreshDates",
  "clear",
  "setKeepSettings",
  "testKeepAppend",
]);

let queue: Promise<unknown> = Promise.resolve();

function runSerial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/** TMDB info for a title added from Trakt, when a token is set. */
async function tmdbInfoFor(kind: "movie" | "tv", id: number) {
  const client = await tmdbClient();
  return client ? fetchDetails(client, kind, id) : undefined;
}

// Trakt sends run outside the queue (they wait on the network) and use it only to record what was sent.
useSerialQueue(runSerial);

/** Changes to the shelf that may have something to send to Trakt. */
const TRAKT_TRIGGERS = new Set<MessageAction["action"]>(["save", "update", "setStatus", "setTmdbMatch", "import", "merge", "restore", "addFromTmdb", "enrich"]);

chrome.runtime.onMessage.addListener(
  (
    message: MessageAction,
    _sender,
    sendResponse: (response: MessageResponse) => void
  ) => {
    const task = () => handleMessage(message);
    (SERIAL_ACTIONS.has(message.action) ? runSerial(task) : task())
      .then((response) => {
        if (response.ok && TRAKT_TRIGGERS.has(message.action)) scheduleTraktSync();
        return response;
      })
      .then(sendResponse)
      .catch((err: Error) =>
        sendResponse({ ok: false, error: err.message ?? "Unknown error" })
      );
    return true;
  }
);

async function syncAndRecord(item: SavedItem): Promise<KeepSyncResult> {
  const keep = await syncItemToKeep(item);
  await updateItem(item.id, { keepStatus: keep.status, keepError: keep.error });
  return keep;
}

async function tmdbClient() {
  const auth = await getTmdbAuth();
  return auth ? createTmdbClient(auth) : undefined;
}

/**
 * Episode ratings are kept in session storage only: in memory, one key per show, gone when the browser closes. They are
 * not saved with the shelf, so they add nothing to the items, backups or TMDB's six-month retention rule.
 */
const RATINGS_KEY = "keepshelf_er_";

/** The TMDB info a card asks about: sent with the message for a title that isn't saved (a preview), else the saved item's. */
async function tmdbOf(id: unknown, raw: unknown): Promise<TmdbRef | undefined> {
  if (raw !== undefined) return sanitizeTmdbRef(raw);
  return typeof id === "string" ? (await getAllItems()).find((i) => i.id === id)?.tmdb : undefined;
}

async function episodeRatingsFor(id: string, raw: unknown, force: boolean): Promise<MessageResponse> {
  const tmdb = await tmdbOf(id, raw);
  if (!tmdb || tmdb.kind !== "tv") return { ok: false, error: "This title has no TMDB series info, so there are no episode ratings." };

  const key = `${RATINGS_KEY}${tmdb.id}`;
  const now = Date.now();
  const session = chrome.storage.session;
  if (!force) {
    try {
      const cached = sanitizeRatings((await session?.get(key))?.[key]);
      if (cached && isFresh(cached, now)) return { ok: true, episodeRatings: cached };
    } catch {
      /* no cache available: ask TMDB */
    }
  }

  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const ratings = await fetchEpisodeRatings(client, tmdb.id, tmdb.seasons, now);
    try {
      await session?.set({ [key]: ratings });
    } catch {
      /* still show them, just don't keep them */
    }
    return { ok: true, episodeRatings: ratings };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not load episode ratings." };
  }
}

/** Looks a title up on TMDB for the search box. Only ever called when the user asked for it. */
async function searchTmdb(rawQuery: string): Promise<MessageResponse> {
  const query = typeof rawQuery === "string" ? rawQuery.trim().replace(/\s+/g, " ").slice(0, MAX_QUERY) : "";
  if (query.length < MIN_QUERY) return { ok: false, error: "Type a little more to search." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const found = await client.get<unknown>("/search/multi", { query, include_adult: "false", language: "en-US" });
    return { ok: true, tmdbResults: parseSearchResults(found) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not search TMDB." };
  }
}

/**
 * "More like this" for a saved title. TMDB's recommendations come from what viewers watch, not from franchises, so
 * the title's own sequels and remakes are added in front: the other films in its TMDB collection, and anything
 * named like it. Each part is fetched on its own, so one failing still leaves the others.
 */
async function similarTmdb(id: unknown): Promise<MessageResponse> {
  const item = typeof id === "string" ? (await getAllItems()).find((i) => i.id === id) : undefined;
  const tmdb = item?.tmdb;
  if (!item || !tmdb) return { ok: false, error: "This title has no TMDB info, so there is nothing to compare it with." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };

  const base = franchiseBase(item.title);
  const collectionParts = async () => {
    const details = await client.get<{ belongs_to_collection?: { id?: unknown } | null }>(`/movie/${tmdb.id}`, { language: "en-US" });
    const collectionId = details.belongs_to_collection?.id;
    if (typeof collectionId !== "number") return [];
    const collection = await client.get<{ parts?: unknown }>(`/collection/${collectionId}`, { language: "en-US" });
    return parseResultList({ results: collection.parts }, "movie");
  };
  const sameName = async () => {
    const found = await client.get<unknown>("/search/multi", { query: base, include_adult: "false", language: "en-US" });
    return parseSearchResults(found).filter((r) => matchesFranchise(base, r.title));
  };

  // Only the lookups that make sense for this title are made: collections exist for films, and a name of one or two
  // letters would match everything.
  const recommended = client.get<unknown>(`/${tmdb.kind}/${tmdb.id}/recommendations`, { language: "en-US", page: 1 });
  const collection = tmdb.kind === "movie" ? collectionParts() : undefined;
  const named = base.length >= 3 ? sameName() : undefined;
  const settled = await Promise.allSettled([recommended, collection ?? Promise.resolve([]), named ?? Promise.resolve([])]);
  const [rec, col, nam] = settled;
  const asked = [recommended, collection, named].filter(Boolean).length;
  const failed = [rec, collection ? col : undefined, named ? nam : undefined].filter((r) => r?.status === "rejected").length;
  if (failed === asked) {
    const err = rec.status === "rejected" ? rec.reason : undefined;
    return { ok: false, error: err instanceof Error ? err.message : "Could not get recommendations." };
  }
  const merged = mergeFranchise({
    self: tmdb,
    collection: col.status === "fulfilled" ? (col.value as ReturnType<typeof parseResultList>) : [],
    named: nam.status === "fulfilled" ? (nam.value as ReturnType<typeof parseResultList>) : [],
    recommended: rec.status === "fulfilled" ? parseResultList(rec.value, tmdb.kind) : [],
  });
  // Trakt's related titles after TMDB's, without repeats. Optional: without a Client ID, or if Trakt fails, TMDB's stand alone.
  let fromTrakt: TmdbSearchResult[] = [];
  try {
    const related = newTitlesOnly(await traktRelated(tmdb), [...merged, { kind: tmdb.kind, id: tmdb.id }]);
    fromTrakt = await traktResults(related);
  } catch {
    /* TMDB's list is enough */
  }
  return { ok: true, tmdbResults: [...merged, ...fromTrakt] };
}

/**
 * Trakt's titles as result rows: each looked up on TMDB for its poster, overview and score (in parallel); a lookup that
 * fails still leaves a plain row. Trakt's anime label decides the type, since its genres are better at that than TMDB's.
 */
async function traktResults(titles: TraktTitle[]): Promise<TmdbSearchResult[]> {
  const client = await tmdbClient();
  const looked = await Promise.allSettled(
    titles.map((t) => (client ? client.get<unknown>(`/${t.kind}/${t.tmdb}`, { language: "en-US" }) : Promise.reject(new Error("no token"))))
  );
  return titles.map((t, i) => {
    const answer = looked[i];
    const found = answer.status === "fulfilled" ? parseResultList({ results: [answer.value] }, t.kind)[0] : undefined;
    const base: TmdbSearchResult = found ?? {
      id: t.tmdb,
      kind: t.kind,
      type: t.kind === "movie" ? "movie" : "series",
      title: t.title,
      ...(t.year ? { year: t.year } : {}),
      ...(t.overview ? { overview: t.overview } : {}),
    };
    return { ...base, ...(t.anime ? { type: "anime" as const } : {}), group: "trakt" as const };
  });
}

/**
 * A title's trailer link, picked from TMDB's videos. English and untagged videos first; a film with none (many are
 * only in their own language) is asked again across the common languages. Fetched when the button is pressed, never stored.
 */
async function trailerFor(id: unknown, raw: unknown): Promise<MessageResponse> {
  const tmdb = await tmdbOf(id, raw);
  if (!tmdb) return { ok: false, error: "This title has no TMDB info, so there is no trailer to look for." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const path = `/${tmdb.kind}/${tmdb.id}/videos`;
    let trailer = pickTrailer(await client.get<unknown>(path, { language: "en-US", include_video_language: "en,null" }));
    if (!trailer) trailer = pickTrailer(await client.get<unknown>(path, { language: "en-US", include_video_language: TRAILER_LANGUAGES }));
    return { ok: true, trailer: trailer ?? null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not look for a trailer." };
  }
}

/**
 * Replaces a title's TMDB match with the one picked from a search ("Fix match"). Its Trakt record belonged to the old
 * match, so it is read again from Trakt before anything is sent for the new one.
 */
async function setTmdbMatch(id: unknown, raw: unknown): Promise<MessageResponse> {
  const result = sanitizeResult(raw);
  const item = typeof id === "string" ? (await getAllItems()).find((i) => i.id === id) : undefined;
  if (!result || !item) return { ok: false, error: "That match isn't valid." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const info = await fetchDetails(client, result.kind, result.id);
    const items = await updateItem(item.id, { tmdb: info, tmdbOptOut: undefined, trakt: { reseed: true } });
    return { ok: true, items };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not use that match." };
  }
}

/** Adds a search result to the shelf as an ordinary save, with TMDB's info for exactly that title already in place. */
async function addFromTmdb(raw: unknown): Promise<MessageResponse> {
  const result = sanitizeResult(raw);
  if (!result) return { ok: false, error: "That result isn't valid." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const info = await fetchDetails(client, result.kind, result.id);
    return await saveAndSync(newItemFromResult(result, info));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not add it." };
  }
}

/** A result's full card without saving it: the same item Add would save, with a stand-in id. */
async function previewTmdb(raw: unknown): Promise<MessageResponse> {
  const result = sanitizeResult(raw);
  if (!result) return { ok: false, error: "That result isn't valid." };
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  try {
    const info = await fetchDetails(client, result.kind, result.id);
    const item: SavedItem = { ...newItemFromResult(result, info), id: `preview:${result.kind}:${result.id}`, savedAt: Date.now() };
    return { ok: true, item };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not load it." };
  }
}

/** Best-effort TMDB lookup after a save. A failure never blocks the save or the Keep sync. */
async function enrichQuietly(item: SavedItem): Promise<SavedItem> {
  if (!isEnrichable(item) || item.tmdb || item.tmdbOptOut) return item;
  try {
    const client = await tmdbClient();
    if (!client) return item;
    const info = await lookupInfo(client, item);
    if (!info) return item;
    const items = await updateItem(item.id, { tmdb: info });
    return items.find((i) => i.id === item.id) ?? item;
  } catch {
    /* offline, rate limited or a bad token: the item is still saved */
    return item;
  }
}

// One client for the life of the worker, because it remembers when the last request went out
// and keeps every Open Library request at least a second apart.
let openLibraryClient: ReturnType<typeof createOpenLibraryClient> | undefined;
function bookClient() {
  return (openLibraryClient ??= createOpenLibraryClient());
}

/** Best-effort Open Library lookup after a save, only when the user has turned book info on. */
async function enrichBookQuietly(item: SavedItem): Promise<SavedItem> {
  if (!isBookItem(item) || item.bookInfo || item.bookInfoOptOut) return item;
  try {
    if (!(await isBookInfoEnabled())) return item;
    const info = await lookupBook(bookClient(), item);
    if (!info) return item;
    const items = await updateItem(item.id, { bookInfo: info });
    return items.find((i) => i.id === item.id) ?? item;
  } catch {
    /* offline or rate limited: the book is still saved */
    return item;
  }
}

async function enrichBooks(ids: string[], force: boolean): Promise<MessageResponse> {
  if (!(await isBookInfoEnabled())) return { ok: false, error: "Turn on book info in Settings first." };
  let enriched = 0;
  let unmatched = 0;
  let failed = 0;
  for (const id of ids) {
    const item = (await getAllItems()).find((i) => i.id === id);
    if (!item || !isBookItem(item)) continue;
    if (item.bookInfo && !force) continue;
    try {
      const info = await lookupBook(bookClient(), item);
      if (info) {
        await updateItem(id, { bookInfo: info, bookInfoOptOut: undefined });
        enriched++;
      } else {
        unmatched++;
      }
    } catch (err) {
      // Being rate limited fails every remaining book the same way, so stop.
      if (err instanceof OpenLibraryError && (err.status === 429 || err.status === 403)) {
        return { ok: false, error: err.message };
      }
      failed++;
    }
  }
  return { ok: true, items: await getAllItems(), enriched, unmatched, failed };
}

async function enrichItems(ids: string[], force: boolean): Promise<MessageResponse> {
  const client = await tmdbClient();
  if (!client) return { ok: false, error: "Add your TMDB token in Settings first." };
  let enriched = 0;
  let unmatched = 0;
  let failed = 0;
  for (const id of ids) {
    const item = (await getAllItems()).find((i) => i.id === id);
    if (!item || !isEnrichable(item)) continue;
    if (item.tmdb && !force) continue;
    try {
      const info = item.tmdb && force ? await fetchDetails(client, item.tmdb.kind, item.tmdb.id) : await lookupInfo(client, item);
      if (info) {
        await updateItem(id, { tmdb: info, tmdbOptOut: undefined });
        enriched++;
      } else {
        unmatched++;
      }
    } catch (err) {
      // A rejected token or rate limit will fail every remaining item the same way, so stop.
      if (err instanceof TmdbError && (err.status === 401 || err.status === 429)) {
        return { ok: false, error: err.message };
      }
      failed++;
    }
  }
  return { ok: true, items: await getAllItems(), enriched, unmatched, failed };
}

/** TMDB data may only be cached for six months: refresh it when old, and drop it if it can't be refreshed in time. */
async function refreshStaleTmdb(): Promise<SavedItem[]> {
  const now = Date.now();
  const client = await tmdbClient();
  for (const item of await getAllItems()) {
    const info = item.tmdb;
    if (!info || !(isStale(info, now) || lacksSeasons(info))) continue;
    try {
      if (!client) throw new Error("no token");
      await updateItem(item.id, { tmdb: await fetchDetails(client, info.kind, info.id, now) });
    } catch {
      if (mustPurge(info, now)) await updateItem(item.id, { tmdb: undefined });
    }
  }
  return getAllItems();
}

/* ── Release reminders ──────────────────────────────────────────────── */

const REMINDER_ALARM = "keepshelf-reminders";
const REMINDER_NOTIFICATION = "keepshelf-reminder-";
/** Checked a few times a day, so a laptop that was asleep still announces in time. Each release is announced once. */
const REMINDER_PERIOD_MINUTES = 360;

/** Keeps the alarm in step with the setting. Safe to call at any time. */
async function syncReminderAlarm(): Promise<void> {
  if (!(await isRemindersEnabled())) {
    await chrome.alarms.clear(REMINDER_ALARM);
    return;
  }
  if (!(await chrome.alarms.get(REMINDER_ALARM))) {
    chrome.alarms.create(REMINDER_ALARM, { delayInMinutes: 1, periodInMinutes: REMINDER_PERIOD_MINUTES });
  }
}

/**
 * Refreshes release dates that may have moved (a few requests at most), then announces what comes out today or
 * tomorrow. Returns how many releases were announced.
 */
/**
 * Re-fetches the air and release dates of titles whose saved dates may have gone stale, a few at a time.
 * Quiet: it never notifies, and a request that fails just keeps the dates already saved.
 */
/**
 * Finished series with no record of how many seasons they had get one now, from what is saved. One write for all of
 * them. It is the baseline a later season is compared with, so it must happen before the dates are refreshed.
 */
async function recordSeasonCounts(): Promise<void> {
  const items = await getAllItems();
  if (!items.some(needsSeasonRecord)) return;
  await chrome.storage.local.set({
    [STORAGE_KEY]: items.map((i) => (needsSeasonRecord(i) ? { ...i, seasonsAtFinish: seasonsFinished(i.tmdb) } : i)),
  });
}

async function refreshDatesQuietly(now: number, force = false): Promise<void> {
  const newSeasons = await isNewSeasonRemindersEnabled();
  if (newSeasons) await recordSeasonCounts();
  const client = await tmdbClient();
  if (!client) return;
  for (const item of selectForRefresh(await getAllItems(), now, undefined, force, { newSeasons })) {
    const info = item.tmdb;
    if (!info) continue;
    try {
      await updateItem(item.id, { tmdb: await fetchDetails(client, info.kind, info.id, now) });
    } catch {
      /* keep the dates we have; the next check tries again */
    }
  }
}

async function runReminderCheck(now = Date.now()): Promise<number> {
  if (!(await isRemindersEnabled())) return 0;

  await refreshDatesQuietly(now);

  const notified = await getNotified();
  const due = dueReminders(await getAllItems(), now, notified, undefined, { newSeasons: await isNewSeasonRemindersEnabled() });
  if (due.length === 0) {
    const pruned = pruneNotified(notified, now);
    if (Object.keys(pruned).length !== Object.keys(notified).length) await setNotified(pruned);
    return 0;
  }
  const { title, message } = describeReminders(due);
  await chrome.notifications.create(`${REMINDER_NOTIFICATION}${now}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title,
    message,
  });
  const next = pruneNotified(notified, now);
  for (const d of due) next[d.key] = d.date;
  await setNotified(next);
  return due.length;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REMINDER_ALARM) void runSerial(() => runReminderCheck()).catch(() => undefined);
  if (alarm.name === TRAKT_ALARM) void syncTrakt("auto").catch(() => undefined);
  if (alarm.name === TRAKT_PULL_ALARM) void autoPull(tmdbInfoFor).catch(() => undefined);
});

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith(REMINDER_NOTIFICATION)) return;
  void chrome.tabs.create({ url: chrome.runtime.getURL("dist/popup.html") });
  void chrome.notifications.clear(id);
});

async function saveAndSync(partial: NewItem) {
  const similar = findNearDuplicates(partial, await getAllItems()).map((i) => i.title);
  const { item, duplicate } = await saveItem(partial);
  // Keep gets the enriched item, so a runtime or episode count found on TMDB lands in the Keep line too.
  const saved = duplicate ? item : await enrichBookQuietly(await enrichQuietly(item));
  const keep = await syncAndRecord(saved);
  return { ok: true as const, item: saved, duplicate, keep, ...(!duplicate && similar.length ? { similar } : {}) };
}

const EDITABLE_KEYS: Array<keyof EditableFields> = [
  "title",
  "year",
  "durationOrSeasons",
  "imdbRating",
  "author",
  "publishedYear",
];

function cleanChanges(
  item: SavedItem,
  changes: EditableFields & UserFields & { done?: boolean }
): Partial<SavedItem> {
  const patch: Partial<SavedItem> = {};
  for (const key of EDITABLE_KEYS) {
    if (!(key in changes)) continue;
    const value = changes[key]?.trim();
    patch[key] = value || undefined;
  }
  if ("title" in patch && !patch.title) throw new Error("Title can't be empty.");
  return { ...patch, ...buildUserPatch(item, changes) };
}

async function handleMessage(message: MessageAction): Promise<MessageResponse> {
  switch (message.action) {
    case "save":
      return saveAndSync(message.item);
    case "getAll": {
      const items = await getAllItems();
      return { ok: true, items };
    }
    case "delete": {
      const items = await deleteItems(message.ids);
      return { ok: true, items };
    }
    case "update": {
      const item = (await getAllItems()).find((i) => i.id === message.id);
      if (!item) return { ok: false, error: "That item no longer exists." };
      const items = await updateItem(message.id, cleanChanges(item, message.changes));
      return { ok: true, items };
    }
    case "setStatus": {
      if (!isItemStatus(message.status) || !Array.isArray(message.ids)) return { ok: false, error: "Unknown status." };
      const { items, changed } = applyStatus(await getAllItems(), message.ids, message.status);
      if (changed) await chrome.storage.local.set({ [STORAGE_KEY]: items });
      return { ok: true, items, updated: changed };
    }
    case "syncKeep": {
      let synced = 0;
      let failed = 0;
      for (const id of message.ids) {
        const item = (await getAllItems()).find((i) => i.id === id);
        if (!item) continue;
        const keep = await syncAndRecord(item);
        if (keep.status === "synced" || keep.status === "duplicate") synced++;
        else failed++;
      }
      return { ok: true, items: await getAllItems(), synced, failed };
    }
    case "import": {
      const { items, added, skipped } = await importItems(message.items);
      return { ok: true, items, added, skipped };
    }
    case "merge": {
      const items = await mergeItems(message.keepId, message.removeIds);
      return { ok: true, items };
    }
    case "restore": {
      const items = await restoreItems(message.items);
      return { ok: true, items };
    }
    case "getReminderSettings": {
      return { ok: true, reminders: { enabled: await isRemindersEnabled(), newSeasons: await isNewSeasonRemindersEnabled() } };
    }
    case "setNewSeasonReminders": {
      const newSeasons = await setNewSeasonRemindersEnabled(message.enabled);
      return { ok: true, reminders: { enabled: await isRemindersEnabled(), newSeasons } };
    }
    case "setRemindersEnabled": {
      const enabled = await setRemindersEnabled(message.enabled);
      await syncReminderAlarm();
      return { ok: true, reminders: { enabled } };
    }
    case "checkReminders": {
      if (!(await isRemindersEnabled())) return { ok: false, error: "Turn on release reminders first." };
      const count = await runReminderCheck();
      return {
        ok: true,
        message: count > 0 ? `Reminded you about ${count} release${count === 1 ? "" : "s"}.` : "Nothing is coming out today or tomorrow.",
      };
    }
    case "getBookInfoSettings": {
      return { ok: true, bookInfo: { enabled: await isBookInfoEnabled() } };
    }
    case "setBookInfoEnabled": {
      return { ok: true, bookInfo: { enabled: await setBookInfoEnabled(message.enabled) } };
    }
    case "enrichBooks": {
      const ids = message.ids ?? (await getAllItems()).filter((i) => isBookItem(i) && !i.bookInfo && !i.bookInfoOptOut).map((i) => i.id);
      return enrichBooks(ids, Boolean(message.force));
    }
    case "removeBookMatch": {
      const items = await updateItem(message.id, { bookInfo: undefined, bookInfoOptOut: true });
      return { ok: true, items };
    }
    case "getTmdbSettings": {
      return { ok: true, tmdb: { configured: Boolean(await getTmdbAuth()) } };
    }
    case "setTmdbToken": {
      const configured = await setTmdbToken(message.token);
      return { ok: true, tmdb: { configured } };
    }
    case "testTmdb": {
      const auth = message.token?.trim() ? parseTmdbToken(message.token) : await getTmdbAuth();
      if (!auth) return { ok: false, error: message.token?.trim() ? "That doesn't look like a TMDB token." : "No TMDB token saved yet." };
      try {
        await createTmdbClient(auth).get("/configuration");
        return { ok: true, message: "Connected to TMDB." };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Could not reach TMDB." };
      }
    }
    case "enrich": {
      const ids = message.ids ?? (await getAllItems()).filter((i) => isEnrichable(i) && !i.tmdb && !i.tmdbOptOut).map((i) => i.id);
      return enrichItems(ids, Boolean(message.force));
    }
    case "removeTmdbMatch": {
      const items = await updateItem(message.id, { tmdb: undefined, tmdbOptOut: true });
      return { ok: true, items };
    }
    case "refreshDates": {
      await refreshDatesQuietly(Date.now(), Boolean(message.force));
      return { ok: true, items: await getAllItems() };
    }
    case "searchTmdb": {
      return searchTmdb(message.query);
    }
    case "trailerFor": {
      return trailerFor(message.id, message.tmdb);
    }
    case "previewTmdb": {
      return previewTmdb(message.result);
    }
    case "similarTmdb": {
      return similarTmdb(message.id);
    }
    case "setTmdbMatch": {
      return setTmdbMatch(message.id, message.result);
    }
    case "addFromTmdb": {
      return addFromTmdb(message.result);
    }
    case "episodeRatings": {
      return episodeRatingsFor(message.id, message.tmdb, Boolean(message.force));
    }
    case "refreshStaleTmdb": {
      return { ok: true, items: await refreshStaleTmdb() };
    }
    case "clear": {
      await clearAll();
      return { ok: true, items: [] };
    }
    case "getKeepSettings": {
      const settings = await getKeepSettings();
      return { ok: true, settings };
    }
    case "setKeepSettings": {
      const settings = await setKeepSettings(message.settings);
      return { ok: true, settings };
    }
    case "testKeepAppend": {
      const keep = await testKeepAppend(message.target);
      return { ok: true, keep };
    }
    case "traktStatus":
      return { ok: true, trakt: await traktStatus() };
    case "traktSetClientId":
      await setTraktClientId(message.clientId);
      return { ok: true, trakt: await traktStatus() };
    case "traktSetOptions":
      await setTraktOptions({ auto: message.auto, watchlist: message.watchlist, pull: message.pull });
      if (message.watchlist !== undefined || message.auto) scheduleTraktSync();
      return { ok: true, trakt: await traktStatus() };
    case "traktConnect":
      await connectTrakt();
      return { ok: true, trakt: await traktStatus() };
    case "traktDisconnect":
      await disconnectTrakt();
      return { ok: true, trakt: await traktStatus() };
    case "traktPreview":
      return { ok: true, traktPreview: await previewTrakt() };
    case "traktRating": {
      const tmdb = await tmdbOf(message.id, message.tmdb);
      if (!tmdb) return { ok: true, traktRating: null };
      return { ok: true, traktRating: (await communityRating(tmdb)) ?? null };
    }
    case "traktPage": {
      const tmdb = sanitizeTmdbRef(message.tmdb);
      const title = typeof message.title === "string" ? message.title.slice(0, 200) : "";
      if (!tmdb || !title) return { ok: false, error: "This title has no TMDB info to find it on Trakt with." };
      const year = typeof message.year === "string" && /^\d{4}$/.test(message.year) ? message.year : undefined;
      return { ok: true, url: await traktPageFor(tmdb, title, year) };
    }
    case "traktForYou":
      return { ok: true, tmdbResults: await traktResults(await traktForYou()) };
    case "traktPullPreview":
      return { ok: true, traktPull: await previewPull() };
    case "traktPullApply": {
      const { updated, added } = await applyPull(tmdbInfoFor);
      return { ok: true, items: await getAllItems(), added, enriched: updated };
    }
    case "traktSync":
      await syncTrakt("catchup");
      return { ok: true, trakt: await traktStatus() };
    case "getLastKeepResult": {
      const lastKeepResult = await getLastKeepResult();
      await clearLastKeepResult();
      return { ok: true, lastKeepResult };
    }
    default:
      return { ok: false, error: "Unknown action" };
  }
}

/* ── Quick save: keyboard shortcut and right-click menu ─────────────── */

const MENU_SAVE_PAGE = "keepshelf-save-page";

chrome.runtime.onStartup.addListener(() => {
  void syncPullAlarm().catch(() => undefined);
  void runSerial(refreshStaleTmdb).catch(() => undefined);
  void syncReminderAlarm().catch(() => undefined);
});

chrome.runtime.onInstalled.addListener((details) => {
  // 2.0 removed the Tabs shelf: saved tabs, links and notes go on the first run after updating.
  if (details.reason === "update") void runSerial(deleteRemovedItems).catch(() => undefined);
  void syncPullAlarm().catch(() => undefined);
  void syncReminderAlarm().catch(() => undefined);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_SAVE_PAGE, title: "Save page to Kept", contexts: ["page"] });
  });
});

/** Saves what the page is about (movie, series, anime or book), when Kept can read it. */
async function savePageFromTab(tab: chrome.tabs.Tab): Promise<MessageResponse> {
  const data = tab.id ? await requestPageData(tab.id).catch(() => undefined) : undefined;
  if (data?.item) return saveAndSync(data.item);
  return { ok: false, error: "Nothing to save on this page. Open a movie, show, anime or book page." };
}

function describeQuickSave(response: MessageResponse): { ok: boolean; message: string } {
  if (!response.ok) return { ok: false, message: response.error };
  if (!("keep" in response)) return { ok: true, message: "Saved" };
  const similar = "similar" in response ? response.similar?.[0] : undefined;
  const base =
    "duplicate" in response && response.duplicate ? "Already saved" : similar ? `Saved (similar to "${similar}")` : "Saved";
  const keep = response.keep;
  if (keep?.status === "failed" || keep?.status === "missing_config") {
    return { ok: false, message: `${base}, but not added to Keep: ${keep.error ?? "unknown error"}` };
  }
  return { ok: true, message: keep?.status === "synced" ? `${base}, added to Keep` : base };
}

async function quickSave(tab: chrome.tabs.Tab | undefined, save: () => Promise<MessageResponse>): Promise<void> {
  const response = await runSerial(save).catch(
    (err: Error): MessageResponse => ({ ok: false, error: err.message ?? "Could not save." })
  );
  const { ok, message } = describeQuickSave(response);
  if (tab?.id) await flashBadge(tab.id, ok, message);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SAVE_PAGE && tab) {
    void quickSave(tab, () => savePageFromTab(tab));
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "save-page") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) void quickSave(tab, () => savePageFromTab(tab));
});

startBadgeUpdates(STORAGE_KEY);

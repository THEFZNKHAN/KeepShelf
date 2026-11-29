/**
 * The Trakt connection: signing in (PKCE), keeping the token fresh, and sending what changed on the shelf.
 * The pure parts are in shared/trakt-auth.ts and shared/trakt-sync.ts.
 */
import {
  TRAKT_API_BASE,
  TRAKT_AUTH_BASE,
  apiHeaders,
  authorizeUrl,
  challengeFor,
  cleanClientId,
  codeExchangeBody,
  codeFromRedirect,
  makeState,
  makeVerifier,
  needsRefresh,
  parseTokens,
  refreshBody,
  retryAfterMs,
  sanitizeTokens,
  type TraktTokens,
} from "../shared/trakt-auth.js";
import {
  batches,
  buildBodies,
  changeKey,
  notFoundIn,
  pendingChanges,
  seedFromWatched,
  type SyncOptions,
  type TraktChange,
  type TraktItemState,
  type TraktSent,
  type TraktStatus,
  type TraktPreview,
  type KeptRating,
  buildPreview,
  keepTraktRatings,
  ratingsFrom,
  entryTmdb,
  seasonsFromProgress,
  traktShowId,
  reseedIds,
} from "../shared/trakt-sync.js";
import { STORAGE_KEY, getAllItems, importItems } from "../shared/storage.js";
import {
  parseTraktRating,
  ratingPath,
  sanitizeCachedRating,
  traktIdFromSearch,
  traktPageUrl,
  traktSearchUrl,
  traktSlugFromSearch,
  type TraktRating,
} from "../shared/trakt-rating.js";
import { TRAKT_SUGGESTIONS, parseTraktTitles, type TraktTitle } from "../shared/trakt-recs.js";
import {
  PULL_MINUTES,
  activityFingerprint,
  describePull,
  itemForAddition,
  parseTraktLibrary,
  planPull,
  sanitizePullInterval,
  showChangedSince,
  type PulledTitle,
  type PullInterval,
  type PullPreview,
} from "../shared/trakt-pull.js";
import type { TmdbInfo } from "../shared/types.js";
import type { SavedItem } from "../shared/types.js";

const SETTINGS_KEY = "keepshelf_trakt";
const AUTH_KEY = "keepshelf_trakt_auth";
const STATE_KEY = "keepshelf_trakt_state";
export const TRAKT_ALARM = "keepshelf-trakt-sync";

/** Spacing between write calls: Trakt allows one per second per user. */
const WRITE_GAP_MS = 1100;

interface TraktSettings {
  clientId?: string;
  /** Send changes as they happen. */
  auto: boolean;
  /** Keep the Trakt watchlist in step with "To watch". */
  watchlist: boolean;
  /** Get changes from Trakt by itself, and how often. */
  pull: PullInterval;
}

interface TraktAuth {
  tokens: TraktTokens;
  username?: string;
}

interface TraktState {
  /** What Trakt already had has been read, so the first send doesn't add second plays. */
  seeded?: boolean;
  /** "Send everything" has run once since connecting; until then nothing is sent automatically. */
  ready?: boolean;
  lastRun?: number;
  lastMessage?: string;
  lastError?: string;
  /** What a send is doing right now, for the Settings card. */
  progress?: string;
  /** When changes were last got from Trakt, and what came of it. */
  pullAt?: number;
  pullMessage?: string;
  /** Trakt's last activities at that time: unchanged means nothing new to get. */
  pullFingerprint?: string;
}

export class TraktError extends Error {}

/* ── Storage ─────────────────────────────────────────────── */

async function getSettings(): Promise<TraktSettings> {
  const raw = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as Partial<TraktSettings> | undefined;
  return {
    ...(cleanClientId(raw?.clientId) ? { clientId: cleanClientId(raw?.clientId) } : {}),
    auto: raw?.auto !== false,
    watchlist: raw?.watchlist === true,
    pull: sanitizePullInterval(raw?.pull),
  };
}

async function saveSettings(settings: TraktSettings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

async function getAuth(): Promise<TraktAuth | undefined> {
  const raw = (await chrome.storage.local.get(AUTH_KEY))[AUTH_KEY] as { tokens?: unknown; username?: unknown } | undefined;
  const tokens = sanitizeTokens(raw?.tokens);
  if (!tokens) return undefined;
  const username = typeof raw?.username === "string" && /^[\w.-]{1,60}$/.test(raw.username) ? raw.username : undefined;
  return { tokens, ...(username ? { username } : {}) };
}

async function getState(): Promise<TraktState> {
  return ((await chrome.storage.local.get(STATE_KEY))[STATE_KEY] as TraktState | undefined) ?? {};
}

async function setState(patch: Partial<TraktState>): Promise<void> {
  await chrome.storage.local.set({ [STATE_KEY]: { ...(await getState()), ...patch } });
}

/** Item writes go through the background's one-at-a-time queue, set by main.ts. */
let serial: <T>(task: () => Promise<T>) => Promise<T> = (task) => task();
export function useSerialQueue(run: <T>(task: () => Promise<T>) => Promise<T>): void {
  serial = run;
}

/** Writes each title's Trakt record in one go, reading the shelf fresh so nothing else is overwritten. */
async function writeItemStates(states: Map<string, TraktItemState | undefined>): Promise<void> {
  if (states.size === 0) return;
  await serial(async () => {
    const items = await getAllItems();
    const next = items.map((item) => {
      if (!states.has(item.id)) return item;
      const state = states.get(item.id);
      const { trakt: _old, ...rest } = item;
      return state ? { ...rest, trakt: state } : rest;
    });
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  });
}

/* ── Requests ────────────────────────────────────────────── */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function redirectUri(): string {
  return chrome.identity.getRedirectURL("trakt");
}

async function oauthError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown; error_description?: unknown };
    const text = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : "";
    if (text) return `Trakt refused the sign-in: ${text.slice(0, 160)}`;
  } catch {
    /* no details */
  }
  return `Trakt refused the sign-in (${response.status}).`;
}

async function tokenRequest(body: object, clientId: string): Promise<TraktTokens> {
  const response = await timedFetch(`${TRAKT_AUTH_BASE}/oauth/token`, {
    method: "POST",
    headers: apiHeaders(clientId),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new TraktError(await oauthError(response));
  const tokens = parseTokens(await response.json(), Date.now());
  if (!tokens) throw new TraktError("Trakt's sign-in answer was missing its tokens.");
  return tokens;
}

/** Refresh tokens work once, so two refreshes must never run at the same time. */
let refreshing: Promise<TraktTokens> | undefined;

async function freshTokens(clientId: string, force = false): Promise<TraktTokens> {
  const auth = await getAuth();
  if (!auth) throw new TraktError("Not connected to Trakt.");
  if (!force && !needsRefresh(auth.tokens, Date.now())) return auth.tokens;
  refreshing ??= (async () => {
    try {
      const tokens = await tokenRequest(refreshBody({ refreshToken: auth.tokens.refreshToken, clientId, redirectUri: redirectUri() }), clientId);
      await chrome.storage.local.set({ [AUTH_KEY]: { ...auth, tokens } });
      return tokens;
    } catch (err) {
      // A refresh token that no longer works means signing in again.
      if (err instanceof TraktError) await setState({ lastError: "Trakt sign-in expired. Connect again in Settings." });
      throw err;
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

/** How long one request may take before it is given up. */
const REQUEST_TIMEOUT_MS = 30000;
/** A rate-limit wait longer than this stops the send instead of sitting silently. */
const MAX_RATE_WAIT_MS = 60000;

async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    // Never from the browser's cache: a cached copy of your watched list would miss what you marked since.
    return await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new TraktError("Trakt didn't answer in time. Try again in a moment.");
    }
    throw new TraktError("Couldn't reach Trakt. Check your connection.");
  }
}

/** An API call with the token, retrying on a short rate limit and once after refreshing an expired token. */
async function api<T>(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
  return (await request<T>(path, method, body)).data;
}

/** Items per page when reading a long list, and a ceiling on pages (100 × 100 is far beyond any real library). */
const PAGE_LIMIT = 100;
const MAX_PAGES = 100;

/**
 * Every item of a list Trakt sends in pages (watched movies and shows, ratings, the watchlist, lists). Follows
 * X-Pagination-Page-Count; without that header, keeps going while pages come back full, so a long list is never cut
 * short at its first page.
 */
async function apiAll(path: string): Promise<unknown[]> {
  const out: unknown[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, headers } = await request<unknown>(`${path}${sep}page=${page}&limit=${PAGE_LIMIT}`, "GET");
    if (!Array.isArray(data)) break;
    out.push(...data);
    const count = Number(headers.get("X-Pagination-Page-Count"));
    if (Number.isFinite(count) && count > 0 ? page >= count : data.length < PAGE_LIMIT) break;
  }
  return out;
}

async function request<T>(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<{ data: T; headers: Headers }> {
  const { clientId } = await getSettings();
  if (!clientId) throw new TraktError("Add your Trakt Client ID in Settings first.");
  let tokens = await freshTokens(clientId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await timedFetch(`${TRAKT_API_BASE}${path}`, {
      method,
      headers: apiHeaders(clientId, tokens.accessToken),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // One line per request in the service worker console, to see where a send stands. No tokens or titles.
    console.info(`[Kept Trakt] ${method} ${path} -> ${response.status}`);
    if (response.status === 429) {
      const wait = retryAfterMs(response.headers.get("Retry-After"), attempt);
      if (wait > MAX_RATE_WAIT_MS) {
        throw new TraktError(`Trakt asked Kept to wait ${Math.ceil(wait / 60000)} min. Press Send again after that.`);
      }
      await setState({ progress: `Trakt asked to slow down; waiting ${Math.ceil(wait / 1000)} s…` });
      await sleep(wait);
      continue;
    }
    if (response.status === 401 && attempt === 0) {
      tokens = await freshTokens(clientId, true);
      continue;
    }
    if (response.status === 420 && method === "GET") {
      // On a read, Trakt uses 420 to say "too many requests for now": wait and try again.
      if (attempt < 3) {
        const wait = retryAfterMs(response.headers.get("Retry-After"), attempt + 1);
        await setState({ progress: `Trakt asked to slow down; waiting ${Math.ceil(wait / 1000)} s…` });
        await sleep(wait);
        continue;
      }
      throw new TraktError("Trakt is limiting requests right now. Try again in a few minutes.");
    }
    if (response.status === 420) {
      throw new TraktError("Your Trakt account limit is full (on a free account this is usually the watchlist). Turn off watchlist sync or make room on Trakt.");
    }
    if (response.status === 403) throw new TraktError("Trakt refused the Client ID. Check it in Settings.");
    if (response.status === 423) throw new TraktError("Your Trakt account is locked.");
    if (!response.ok) throw new TraktError(`Trakt answered ${response.status}. Try again later.`);
    const text = await response.text();
    try {
      return { data: (text ? JSON.parse(text) : null) as T, headers: response.headers };
    } catch {
      throw new TraktError("Trakt sent an answer Kept couldn't read.");
    }
  }
  throw new TraktError("Trakt is busy. It will be tried again on the next change.");
}

/* ── Connecting ──────────────────────────────────────────── */

export async function setClientId(value: string): Promise<void> {
  const trimmed = value.trim();
  const settings = await getSettings();
  if (trimmed === "") {
    await disconnect();
    const { clientId: _gone, ...rest } = settings;
    await saveSettings(rest);
    return;
  }
  const clientId = cleanClientId(trimmed);
  if (!clientId) throw new TraktError("That doesn't look like a Trakt Client ID. Copy it from your app page on Trakt.");
  if (clientId !== settings.clientId) await disconnect();
  await saveSettings({ ...settings, clientId });
}

export async function setOptions(options: { auto?: boolean; watchlist?: boolean; pull?: string }): Promise<void> {
  const settings = await getSettings();
  await saveSettings({
    ...settings,
    ...(typeof options.auto === "boolean" ? { auto: options.auto } : {}),
    ...(typeof options.watchlist === "boolean" ? { watchlist: options.watchlist } : {}),
    ...(options.pull !== undefined ? { pull: sanitizePullInterval(options.pull) } : {}),
  });
  if (options.pull !== undefined) await syncPullAlarm();
}

export const TRAKT_PULL_ALARM = "keepshelf-trakt-pull";

/** The repeating check for changes on Trakt: there only while connected and switched on, at the chosen interval. */
export async function syncPullAlarm(): Promise<void> {
  const settings = await getSettings();
  const connected = !!(settings.clientId && (await getAuth()));
  if (!connected || settings.pull === "off") {
    await chrome.alarms.clear(TRAKT_PULL_ALARM);
    return;
  }
  const minutes = PULL_MINUTES[settings.pull];
  const existing = await chrome.alarms.get(TRAKT_PULL_ALARM);
  if (existing?.periodInMinutes === minutes) return;
  await chrome.alarms.create(TRAKT_PULL_ALARM, { delayInMinutes: 1, periodInMinutes: minutes });
}

/** Opens Trakt's sign-in window, then swaps the code for tokens. */
export async function connect(): Promise<string | undefined> {
  const { clientId } = await getSettings();
  if (!clientId) throw new TraktError("Add your Trakt Client ID first.");
  const redirect = redirectUri();
  const verifier = makeVerifier(crypto.getRandomValues(new Uint8Array(48)));
  const state = makeState(crypto.getRandomValues(new Uint8Array(24)));
  const challenge = await challengeFor(verifier, crypto.subtle);
  let answer: string | undefined;
  try {
    answer = await chrome.identity.launchWebAuthFlow({
      url: authorizeUrl({ clientId, redirectUri: redirect, challenge, state }),
      interactive: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    throw new TraktError(/did not approve|cancel|closed/i.test(message) ? "Sign-in was cancelled." : `Trakt sign-in didn't finish. Check that the redirect URI on your Trakt app page is ${redirect}`);
  }
  if (!answer) throw new TraktError("Sign-in was cancelled.");
  const result = codeFromRedirect(answer, redirect, state);
  if ("error" in result) throw new TraktError(result.error);
  const tokens = await tokenRequest(codeExchangeBody({ code: result.code, clientId, redirectUri: redirect, verifier }), clientId);
  await chrome.storage.local.set({ [AUTH_KEY]: { tokens } });
  await chrome.storage.local.set({ [STATE_KEY]: {} });

  let username: string | undefined;
  try {
    const me = await api<{ user?: { username?: unknown } }>("/users/settings");
    const name = me?.user?.username;
    if (typeof name === "string" && /^[\w.-]{1,60}$/.test(name)) username = name;
  } catch {
    /* the name is only for showing */
  }
  if (username) await chrome.storage.local.set({ [AUTH_KEY]: { tokens, username } });
  await syncPullAlarm();
  return username;
}

/** Signs out: revokes the token on Trakt (best effort) and forgets what was sent, since another account may follow. */
export async function disconnect(): Promise<void> {
  const auth = await getAuth();
  const { clientId } = await getSettings();
  if (auth && clientId) {
    try {
      await timedFetch(`${TRAKT_AUTH_BASE}/oauth/revoke`, {
        method: "POST",
        headers: apiHeaders(clientId),
        body: JSON.stringify({ token: auth.tokens.accessToken, client_id: clientId }),
      });
    } catch {
      /* signing out here still works */
    }
  }
  await chrome.storage.local.remove([AUTH_KEY, STATE_KEY]);
  await chrome.alarms.clear(TRAKT_PULL_ALARM);
  await serial(async () => {
    const items = await getAllItems();
    if (!items.some((i) => i.trakt)) return;
    await chrome.storage.local.set({ [STORAGE_KEY]: items.map(({ trakt: _t, ...rest }) => rest) });
  });
}

/* ── Sending ─────────────────────────────────────────────── */

let running: Promise<void> | undefined;
let again = false;

/**
 * Runs one Trakt job at a time (a preview, a send, a Get): two at once would read the whole library twice and run into
 * Trakt's rate limit. The automatic jobs skip their turn while another runs; a button gets a "busy" message.
 */
async function exclusive<T>(task: () => Promise<T>): Promise<T> {
  if (running) throw new TraktError("Kept is already working with Trakt. Try again in a moment.");
  let result!: T;
  running = (async () => {
    result = await task();
  })();
  try {
    await running;
  } finally {
    running = undefined;
  }
  return result;
}

function itemsById(items: SavedItem[]): Map<string, SavedItem> {
  return new Map(items.map((i) => [i.id, i]));
}

/** What has been sent after the parts of a change that went through. */
function sentAfter(before: TraktSent, change: TraktChange, parts: { history: boolean; ratings: boolean; watchlist: boolean }): TraktSent {
  const out: TraktSent = { ...before };
  if (parts.history) {
    if (change.next.movie) out.movie = true;
    if (change.next.seasons) out.seasons = change.next.seasons;
  }
  if (parts.ratings) {
    if (change.next.rating === undefined) delete out.rating;
    else out.rating = change.next.rating;
  }
  if (parts.watchlist && change.watchlist) out.watchlist = change.next.watchlist;
  return out;
}

/**
 * Trakt's watched shows with their episodes. The watched list itself no longer carries the seasons, so each show that
 * matters (`wanted`) is read from its progress page. A failure stops everything: guessing here could send second plays.
 */
/**
 * Show progress read in the last few minutes, by Trakt id, with the show's "last watched" at the time. A Preview and the
 * Apply right after it then read each show once, not twice; a show watched since is read again.
 */
const PROGRESS_FRESH_MS = 10 * 60 * 1000;
const progressCache = new Map<string, { lastWatched: string; at: number; seasons: ReturnType<typeof seasonsFromProgress> }>();
/** A small gap between show reads, so a big library stays well inside Trakt's rate limit. */
const READ_GAP_MS = 250;

async function watchedShowsWithEpisodes(wanted: (entry: unknown) => boolean): Promise<unknown[]> {
  const raw = await apiAll("/sync/watched/shows");
  const list = Array.isArray(raw) ? raw : [];
  const out: unknown[] = [];
  for (const [index, entry] of list.entries()) {
    const has = Array.isArray((entry as { seasons?: unknown })?.seasons) && ((entry as { seasons: unknown[] }).seasons.length > 0);
    const id = traktShowId(entry);
    if (has || !id || !wanted(entry)) {
      out.push(entry);
      continue;
    }
    const lastWatched = String((entry as { last_watched_at?: unknown })?.last_watched_at ?? "");
    const cached = progressCache.get(id);
    if (cached && cached.lastWatched === lastWatched && Date.now() - cached.at < PROGRESS_FRESH_MS) {
      out.push({ ...(entry as object), seasons: cached.seasons });
      continue;
    }
    await setState({ progress: `Reading show ${index + 1} of ${list.length} on Trakt…` });
    const progress = await api<unknown>(`/shows/${encodeURIComponent(id)}/progress/watched?hidden=false&specials=false&count_specials=false`);
    const seasons = seasonsFromProgress(progress);
    progressCache.set(id, { lastWatched, at: Date.now(), seasons });
    out.push({ ...(entry as object), seasons });
    await sleep(READ_GAP_MS);
  }
  return out;
}

/**
 * Reads what Trakt already has (watched movies and shows, and ratings) and works out what counts as sent. Read-only:
 * nothing is written here, to Trakt or to the shelf.
 */
async function readTrakt(items: SavedItem[], options: SyncOptions): Promise<{ sent: Map<string, TraktSent>; kept: KeptRating[] }> {
  const movies = await apiAll("/sync/watched/movies");
  // Only the shows among these items are worth a request each.
  const shelfShows = new Set(items.filter((i) => i.tmdb?.kind === "tv").map((i) => i.tmdb!.id));
  const shows = await watchedShowsWithEpisodes((entry) => {
    const tmdb = entryTmdb(entry);
    return tmdb === undefined || shelfShows.has(tmdb);
  });
  const ratedMovies = await apiAll("/sync/ratings/movies");
  const ratedShows = await apiAll("/sync/ratings/shows");
  const sent = seedFromWatched(items, movies, shows, options);
  const kept = keepTraktRatings(items, sent, ratingsFrom(ratedMovies, ratedShows));
  return { sent, kept };
}

/**
 * Reads what Trakt already has and records it as sent. With `onlyReseed`, just the titles matched to a different title
 * since (their old record no longer applies); otherwise the whole shelf, before the first send.
 */
async function seed(options: SyncOptions, onlyReseed = false): Promise<void> {
  const all = await getAllItems();
  const items = onlyReseed ? all.filter((i) => i.trakt?.reseed) : all;
  if (items.length === 0) return;
  const { sent } = await readTrakt(items, options);
  const byId = itemsById(all);
  const states = new Map<string, TraktItemState | undefined>();
  for (const item of items) {
    const { reseed: _r, ...rest } = byId.get(item.id)?.trakt ?? {};
    states.set(item.id, { ...rest, sent: sent.get(item.id) ?? {} });
  }
  await writeItemStates(states);
  if (!onlyReseed) await setState({ seeded: true });
}

/** What a send would do right now, without sending or saving anything. */
export async function previewTrakt(): Promise<TraktPreview> {
  return exclusive(previewTraktNow);
}

async function previewTraktNow(): Promise<TraktPreview> {
  const settings = await getSettings();
  if (!settings.clientId || !(await getAuth())) throw new TraktError("Connect to Trakt first.");
  const options: SyncOptions = { watchlist: settings.watchlist };
  let items = await getAllItems();
  let kept: KeptRating[] = [];
  if (!(await getState()).seeded) {
    const read = await readTrakt(items, options);
    kept = read.kept;
    items = items.map((i) => (read.sent.has(i.id) ? { ...i, trakt: { ...(i.trakt ?? {}), sent: read.sent.get(i.id) } } : i));
  }
  return buildPreview(pendingChanges(items, options), kept);
}

async function sendBatch(batch: TraktChange[], mode: "now" | "catchup", label: string): Promise<number> {
  const bodies = buildBodies(batch, mode, Date.now());
  const done = { history: !bodies.history, ratings: !bodies.ratings && !bodies.ratingsRemove, watchlist: !bodies.watchlist && !bodies.watchlistRemove };
  const missing = new Set<string>();
  let failure: unknown;
  const post = async (path: string, body: unknown) => {
    await setState({ progress: `${label}: ${path.replace("/sync/", "").replace("/", " ")}…` });
    const answer = await api<unknown>(path, "POST", body);
    for (const key of notFoundIn(answer)) missing.add(key);
    await sleep(WRITE_GAP_MS);
  };
  try {
    if (bodies.history) {
      await post("/sync/history", bodies.history);
      done.history = true;
    }
    if (bodies.ratings) await post("/sync/ratings", bodies.ratings);
    if (bodies.ratingsRemove) await post("/sync/ratings/remove", bodies.ratingsRemove);
    done.ratings = true;
    if (bodies.watchlist) await post("/sync/watchlist", bodies.watchlist);
    if (bodies.watchlistRemove) await post("/sync/watchlist/remove", bodies.watchlistRemove);
    done.watchlist = true;
  } catch (err) {
    failure = err;
  }

  // Record what went through, even when a later part failed: history sent twice would add a second play.
  const byId = itemsById(await getAllItems());
  const states = new Map<string, TraktItemState | undefined>();
  const now = Date.now();
  for (const change of batch) {
    const item = byId.get(change.id);
    if (!item) continue;
    const sent = sentAfter(item.trakt?.sent ?? {}, change, done);
    const notFound = missing.has(changeKey(change));
    states.set(change.id, {
      sent,
      at: now,
      ...(notFound ? { problem: change.kind === "movie" ? "Not found on Trakt" : "Trakt couldn't match this show or some of its episodes" } : {}),
    });
  }
  await writeItemStates(states);
  if (failure) throw failure;
  return batch.length;
}

/**
 * Sends what changed. `catchup` is the "Send everything" button: older watches get their air dates, and from then on
 * changes are sent automatically. An automatic run before that does nothing, so a first connection doesn't date a whole
 * library to today.
 */
export async function syncTrakt(mode: "auto" | "catchup"): Promise<void> {
  if (running) {
    // An automatic send waits its turn; the button says another job is running.
    if (mode === "auto") {
      again = true;
      return;
    }
    throw new TraktError("Kept is already working with Trakt. Try again in a moment.");
  }
  running = (async () => {
    const settings = await getSettings();
    const auth = await getAuth();
    const state = await getState();
    if (!settings.clientId || !auth) return;
    if (mode === "auto" && (!settings.auto || !state.ready)) return;
    const options: SyncOptions = { watchlist: settings.watchlist };
    try {
      if (!state.seeded) {
        await setState({ progress: "Reading what Trakt already has…" });
        await seed(options);
      } else if (reseedIds(await getAllItems()).size) {
        await setState({ progress: "Reading the re-matched titles on Trakt…" });
        await seed(options, true);
      }
      const changes = pendingChanges(await getAllItems(), options);
      const parts = batches(changes);
      let sent = 0;
      for (const [index, batch] of parts.entries()) {
        sent += await sendBatch(batch, mode === "catchup" ? "catchup" : "now", `Part ${index + 1} of ${parts.length}`);
      }
      await setState({
        lastRun: Date.now(),
        lastError: undefined,
        lastMessage: sent === 0 ? "Trakt is up to date." : `Sent ${sent} title${sent === 1 ? "" : "s"} to Trakt.`,
        progress: undefined,
        ...(mode === "catchup" ? { ready: true } : {}),
      });
    } catch (err) {
      await setState({ lastRun: Date.now(), lastError: err instanceof Error ? err.message : "Sending to Trakt failed.", progress: undefined });
      if (mode === "catchup") throw err;
    }
  })();
  try {
    await running;
  } finally {
    running = undefined;
    if (again) {
      again = false;
      void syncTrakt("auto").catch(() => undefined);
    }
  }
}

/** Sends soon after a change, coalescing quick edits. The alarm is a fallback in case the worker sleeps first. */
let timer: ReturnType<typeof setTimeout> | undefined;
export function scheduleTraktSync(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void syncTrakt("auto").catch(() => undefined);
  }, 4000);
  void chrome.alarms.create(TRAKT_ALARM, { delayInMinutes: 1 });
}

export async function traktStatus(): Promise<TraktStatus> {
  const settings = await getSettings();
  const auth = await getAuth();
  const state = await getState();
  const items = await getAllItems();
  const connected = !!(settings.clientId && auth);
  const pending = connected && state.seeded ? pendingChanges(items, { watchlist: settings.watchlist }).length : 0;
  return {
    ...(settings.clientId ? { clientId: settings.clientId } : {}),
    connected,
    ...(auth?.username ? { username: auth.username } : {}),
    redirectUri: redirectUri(),
    auto: settings.auto,
    watchlist: settings.watchlist,
    ready: !!state.ready,
    running: !!running,
    ...(running && state.progress ? { progress: state.progress } : {}),
    pull: settings.pull,
    ...(state.pullAt ? { pullAt: state.pullAt } : {}),
    ...(state.pullMessage ? { pullMessage: state.pullMessage } : {}),
    ...(state.lastRun ? { lastRun: state.lastRun } : {}),
    ...(state.lastMessage ? { lastMessage: state.lastMessage } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
    pending,
    problems: items
      .filter((i) => i.trakt?.problem)
      .map((i) => ({ id: i.id, title: i.title, problem: i.trakt!.problem! })),
  };
}

/* ── Getting from Trakt ──────────────────────────────────── */

/** Your whole Trakt library, read only: watched movies and shows, ratings and the watchlist. */
async function readLibrary(items: SavedItem[], since?: number): Promise<PulledTitle[]> {
  const get = (path: string) => apiAll(`${path}?extended=full`);
  const shelfShows = new Set(items.filter((i) => i.tmdb?.kind === "tv").map((i) => i.tmdb!.id));
  return parseTraktLibrary({
    watchedMovies: await get("/sync/watched/movies"),
    // Episodes come from each show's progress page; the full list adds genres and aired counts.
    watchedShows: await watchedShowsWithEpisodes((entry) => showChangedSince(entry, since, (tmdb) => shelfShows.has(tmdb))),
    watchedShowsInfo: await get("/sync/watched/shows"),
    ratedMovies: await get("/sync/ratings/movies"),
    ratedShows: await get("/sync/ratings/shows"),
    watchlistMovies: await get("/sync/watchlist/movies"),
    watchlistShows: await get("/sync/watchlist/shows"),
    lists: await personalLists(),
  });
}

/** Your personal lists with their items, for tags. A few dozen at most; each is one request. */
async function personalLists(): Promise<Array<{ name: string; items: unknown }>> {
  const raw = await apiAll("/users/me/lists");
  const lists = (Array.isArray(raw) ? raw : []) as Array<{ name?: unknown; ids?: { trakt?: unknown; slug?: unknown } }>;
  const out: Array<{ name: string; items: unknown }> = [];
  for (const entry of lists.slice(0, 30)) {
    const id = typeof entry?.ids?.trakt === "number" ? String(entry.ids.trakt) : typeof entry?.ids?.slug === "string" ? entry.ids.slug : undefined;
    if (typeof entry?.name !== "string" || !id || !/^[\w-]{1,120}$/.test(id)) continue;
    await setState({ progress: `Reading your list “${entry.name.slice(0, 40)}”…` });
    out.push({ name: entry.name, items: await apiAll(`/users/me/lists/${encodeURIComponent(id)}/items?extended=full`) });
  }
  return out;
}

async function requireConnected(): Promise<void> {
  const settings = await getSettings();
  if (!settings.clientId || !(await getAuth())) throw new TraktError("Connect to Trakt first.");
}

/** What getting from Trakt would change on the shelf. Reads Trakt; changes nothing. */
export async function previewPull(): Promise<PullPreview> {
  await requireConnected();
  return exclusive(async () => {
    try {
      const items = await getAllItems();
      return describePull(planPull(items, await readLibrary(items), Date.now()));
    } finally {
      await setState({ progress: undefined });
    }
  });
}

/**
 * Applies what is on Trakt to the shelf: reads Trakt again (so it matches the shelf as it is now), updates the titles
 * that changed and adds the missing ones, with TMDB info when a token is set. Everything is recorded as already sent.
 */
export async function applyPull(
  fetchInfo: (kind: "movie" | "tv", id: number) => Promise<TmdbInfo | undefined>,
  options: { since?: number; auto?: boolean; fingerprint?: string } = {}
): Promise<{ updated: number; added: number }> {
  await requireConnected();
  if (running) throw new TraktError("Kept is already working with Trakt. Try again in a moment.");
  let result = { updated: 0, added: 0 };
  running = (async () => {
    try {
      await setState({ progress: "Reading your Trakt library…" });
      // The automatic check has just read it; a manual Get reads it here.
      let fingerprint = options.fingerprint;
      if (fingerprint === undefined) {
        try {
          fingerprint = activityFingerprint(await api<unknown>("/sync/last_activities"));
        } catch {
          /* only used to skip a later check */
        }
      }
      const startedAt = Date.now();
      const shelf = await getAllItems();
      const plan = planPull(shelf, await readLibrary(shelf, options.since), startedAt);
      const patches = new Map(plan.updates.map((u) => [u.id, u.patch]));
      if (patches.size) {
        await serial(async () => {
          const items = await getAllItems();
          await chrome.storage.local.set({ [STORAGE_KEY]: items.map((i) => (patches.has(i.id) ? { ...i, ...patches.get(i.id) } : i)) });
        });
      }
      const fresh: Array<Omit<SavedItem, "id" | "savedAt">> = [];
      for (const [index, addition] of plan.additions.entries()) {
        await setState({ progress: `Adding ${index + 1} of ${plan.additions.length}: ${addition.title}` });
        let info: TmdbInfo | undefined;
        if (addition.tmdb) {
          try {
            info = await fetchInfo(addition.kind, addition.tmdb);
          } catch {
            /* added without TMDB info; "Fetch info" can fill it in later */
          }
        }
        fresh.push(itemForAddition(addition, info));
      }
      let added = 0;
      if (fresh.length) added = await serial(async () => (await importItems(fresh)).added);
      result = { updated: plan.updates.filter((u) => u.parts.length).length, added };
      const summary = result.updated || result.added ? `${result.updated} updated, ${result.added} added` : "nothing new";
      await setState({
        progress: undefined,
        pullAt: startedAt,
        pullFingerprint: fingerprint,
        pullMessage: `${options.auto ? "Checked Trakt by itself" : "Got from Trakt"}: ${summary}.`,
        ...(options.auto ? {} : { lastError: undefined }),
      });
    } catch (err) {
      await setState({
        progress: undefined,
        pullMessage: `Getting from Trakt failed: ${err instanceof Error ? err.message.replace(/\.$/, "") : "unknown error"}.`,
      });
      throw err;
    }
  })();
  try {
    await running;
  } finally {
    running = undefined;
  }
  return result;
}

/**
 * The automatic check: nothing happens unless connected and switched on, and nothing is read beyond Trakt's last
 * activities when nothing changed there since the last check. Otherwise it applies the changes, as Get from Trakt does.
 */
export async function autoPull(fetchInfo: (kind: "movie" | "tv", id: number) => Promise<TmdbInfo | undefined>): Promise<void> {
  const settings = await getSettings();
  if (settings.pull === "off" || !settings.clientId || !(await getAuth()) || running) return;
  const state = await getState();
  const fingerprint = activityFingerprint(await api<unknown>("/sync/last_activities"));
  if (fingerprint && state.pullFingerprint === fingerprint) {
    await setState({ pullAt: Date.now() });
    return;
  }
  await applyPull(fetchInfo, { since: state.pullAt, auto: true, ...(fingerprint ? { fingerprint } : {}) });
}

/* ── Community rating ────────────────────────────────────── */

/** A public read: the Client ID is enough, so this works before connecting. */
async function publicGet<T>(path: string): Promise<T | undefined> {
  const { clientId } = await getSettings();
  if (!clientId) return undefined;
  const response = await timedFetch(`${TRAKT_API_BASE}${path}`, { method: "GET", headers: apiHeaders(clientId) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new TraktError(`Trakt answered ${response.status}.`);
  return (await response.json()) as T;
}

const RATING_CACHE = "keepshelf_trakt_rating_";

/** Trakt's rating for a TMDB title, from a day's cache in session storage when there is one. Undefined without a Client ID. */
export async function communityRating(tmdb: { kind: "movie" | "tv"; id: number; imdbId?: string }): Promise<TraktRating | null | undefined> {
  if (!(await getSettings()).clientId) return undefined;
  const key = `${RATING_CACHE}${tmdb.kind}:${tmdb.id}`;
  const now = Date.now();
  try {
    const cached = sanitizeCachedRating((await chrome.storage.session.get(key))[key], now);
    if (cached) return cached.rating;
  } catch {
    /* no session cache; ask Trakt */
  }
  const id = await traktIdFor(tmdb);
  const rating = id ? parseTraktRating(await publicGet<unknown>(ratingPath(tmdb.kind, id))) ?? null : null;
  try {
    await chrome.storage.session.set({ [key]: { at: now, rating } });
  } catch {
    /* fetched again next time */
  }
  return rating;
}

/** The id Trakt knows a title by: its IMDb id, or its Trakt id found from TMDB's. */
async function traktIdFor(tmdb: { kind: "movie" | "tv"; id: number; imdbId?: string }): Promise<string | undefined> {
  if (tmdb.imdbId && /^tt\d{5,10}$/.test(tmdb.imdbId)) return tmdb.imdbId;
  return traktIdFromSearch(await publicGet<unknown>(`/search/tmdb/${tmdb.id}?type=${tmdb.kind === "movie" ? "movie" : "show"}`), tmdb.kind);
}

/** The title's page on trakt.tv, found by its TMDB id with a Client ID; otherwise Trakt's search for its name. */
export async function traktPageFor(tmdb: { kind: "movie" | "tv"; id: number }, title: string, year?: string): Promise<string> {
  try {
    const raw = await publicGet<unknown>(`/search/tmdb/${tmdb.id}?type=${tmdb.kind === "movie" ? "movie" : "show"}`);
    const slug = traktSlugFromSearch(raw, tmdb.kind);
    if (slug) return traktPageUrl(tmdb.kind, slug);
  } catch {
    /* Trakt is down or slow: its search still works */
  }
  return traktSearchUrl(title, year);
}

/* ── Suggestions ─────────────────────────────────────────── */

/** Titles Trakt relates to this one. Public: a Client ID is enough. Empty without one. */
export async function traktRelated(tmdb: { kind: "movie" | "tv"; id: number; imdbId?: string }): Promise<TraktTitle[]> {
  if (!(await getSettings()).clientId) return [];
  const id = await traktIdFor(tmdb);
  if (!id) return [];
  const path = `/${tmdb.kind === "movie" ? "movies" : "shows"}/${encodeURIComponent(id)}/related?extended=full&limit=${TRAKT_SUGGESTIONS}`;
  return parseTraktTitles(await publicGet<unknown>(path), tmdb.kind);
}

/** Trakt's recommendations from your own history: movies and shows. Needs the sign-in. */
export async function traktForYou(): Promise<TraktTitle[]> {
  await requireConnected();
  const query = `?extended=full&limit=${TRAKT_SUGGESTIONS}&ignore_collected=true&ignore_watchlisted=true`;
  const movies = parseTraktTitles(await api<unknown>(`/recommendations/movies${query}`), "movie");
  const shows = parseTraktTitles(await api<unknown>(`/recommendations/shows${query}`), "tv");
  // Alternate, so neither kind is pushed out of sight.
  const out: TraktTitle[] = [];
  for (let i = 0; i < Math.max(movies.length, shows.length); i++) {
    if (shows[i]) out.push(shows[i]);
    if (movies[i]) out.push(movies[i]);
  }
  return out;
}

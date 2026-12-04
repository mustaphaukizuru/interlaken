/**
 * banorteOutbox.ts — Banorte's answer must reach the server, whatever the
 * network or the session does meanwhile.
 *
 * The lightbox callbacks (success, error, cancel, closed) reach only this
 * browser. Until 2026-12 the page POSTed each one once: a dropped connection,
 * a 429 from the school's shared IP, or a session that expired while the
 * family was in Banorte's window (median 99 s, up to 16 min, longer than the
 * 15-minute access token) lost the result, and the payment stayed pending for
 * staff to reconcile by hand.
 *
 * Now every callback is first written to localStorage (one key, a list), then
 * POSTed with exponential backoff for at least three minutes. The entry is
 * removed on a 2xx. Every portal page load (and the return page, before it
 * polls) sends what is left, so a reload, an app switch on the iPad or a new
 * sign-in still delivers it. The server endpoint is idempotent: a replay
 * answers `already_processed`.
 *
 * Only POSTing a result is retried. A charge is never retried: the lightbox is
 * opened once per Payment, and a new attempt is always the family's own tap.
 *
 * Stored: the payment id, the event, Banorte's response reduced to the keys
 * the server reads (the encrypted `data` blob and Banorte's status fields; no
 * card data), when, and whose session it was.
 */
import { paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import { apiErrorStatus } from '@/lib/apiErrors';
import type { BanorteEvent } from '@/lib/banorteCheckout';

export const OUTBOX_KEY = 'interlaken.banorteOutbox';
export const OPEN_CHECKOUTS_KEY = 'interlaken.banorteOpen';

/** Nothing older than a day is sent (a `success` is kept that long, whatever the answers). */
export const ENTRY_TTL_MS = 24 * 60 * 60_000;
/** Pause after the 1st, 2nd... failed try; the last value repeats. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
/** How long one delivery keeps trying before it waits for the next page load. */
export const RETRY_WINDOW_MS = 3 * 60_000;
/** One try may take this long (the API client has no timeout of its own). */
export const ATTEMPT_TIMEOUT_MS = 15_000;
// A request the client never settles (a temporary-password 403 is held open on
// purpose) counts as a network failure after this.
const ATTEMPT_GUARD_MS = ATTEMPT_TIMEOUT_MS + 5_000;
const RETRY_AFTER_CAP_MS = 60_000;
const MAX_ENTRIES = 50;
const MAX_OPEN_CHECKOUTS = 10;

const EVENTS: ReadonlySet<string> = new Set(['success', 'error', 'cancel', 'closed']);
const FINAL_STATUSES: ReadonlySet<string> = new Set(['success', 'failed', 'refunded']);
/** What the server reads from a callback (payments/gateways/banorte.py `_OUTER_KEYS` + `data`). */
const RESPONSE_KEYS = [
  'data', 'status3D', 'eci', 'decision', 'reasonCode', 'bnteCode', 'bnteText', 'id', 'message', 'numeroControl',
] as const;

export interface OutboxEntry {
  id: string;
  paymentId: number;
  event: BanorteEvent;
  response: Record<string, unknown>;
  /** When the callback arrived (ms). */
  at: number;
  /** Whose session it was: sent only while that account is signed in. */
  userId: number | null;
}

/** The server's answer (POST /payments/banorte/result/). */
export interface BanorteAnswer {
  payment_id?: number;
  status?: string;
  failure_reason?: string;
  /** What the family can do next (`another_card`, `one_payment_for_siblings`, ...), when the server says. */
  retry_hint?: string;
  detail?: string;
}

/** A Banorte window opened for a Payment whose result we do not have yet. */
export interface OpenCheckout {
  paymentId: number;
  at: number;
  userId: number | null;
  /** Who and how much, to offer «Intentar de nuevo» with the same values. */
  children: { student: number; amount: number }[];
}

// ── storage (localStorage, or memory when the browser refuses it) ──────────

const memory = new Map<string, string>();

function readRaw(key: string): string | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    memory.delete(key);
    return;
  } catch {
    /* full or blocked (private mode): keep it for this page at least */
  }
  if (value === null) memory.delete(key);
  else memory.set(key, value);
}

function readList(key: string): unknown[] {
  const raw = readRaw(key);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeList(key: string, list: unknown[]) {
  writeRaw(key, list.length ? JSON.stringify(list) : null);
  notify();
}

// Same-tab listeners (the `storage` event only reaches other tabs).
const listeners = new Set<() => void>();
function notify() {
  listeners.forEach((fn) => fn());
}

/** Called when the outbox or the open checkouts change, in this tab or another. */
export function subscribeBanorteOutbox(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === OUTBOX_KEY || e.key === OPEN_CHECKOUTS_KEY) fn();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('storage', onStorage);
  };
}

const currentUserId = (): number | null => useAuthStore.getState().user?.id ?? null;
const signedIn = (): boolean => useAuthStore.getState().isAuthenticated;

function isEntry(x: unknown): x is OutboxEntry {
  const e = x as Partial<OutboxEntry> | null;
  return !!e && typeof e === 'object' && typeof e.id === 'string' && Number.isInteger(e.paymentId)
    && typeof e.event === 'string' && EVENTS.has(e.event) && typeof e.at === 'number'
    && !!e.response && typeof e.response === 'object';
}

/** The stored callbacks still to deliver, oldest first (expired ones are dropped here). */
export function readBanorteOutbox(now = Date.now()): OutboxEntry[] {
  const all = readList(OUTBOX_KEY);
  const live = all.filter((e): e is OutboxEntry => isEntry(e) && now - e.at < ENTRY_TTL_MS);
  if (live.length !== all.length) writeList(OUTBOX_KEY, live);
  return live;
}

function removeEntry(id: string) {
  const entries = readBanorteOutbox();
  const rest = entries.filter((e) => e.id !== id);
  if (rest.length !== entries.length) writeList(OUTBOX_KEY, rest);
}

const isStored = (id: string) => readBanorteOutbox().some((e) => e.id === id);

/** Only the fields the server reads: the encrypted blob and Banorte's status fields. */
export function banorteResponseFields(response: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!response || typeof response !== 'object') return out;
  const r = response as Record<string, unknown>;
  for (const key of RESPONSE_KEYS) {
    const value = r[key];
    if (value === undefined || value === null) continue;
    // `data` is the encrypted blob, kept as it came; the rest are short values.
    if (key === 'data' || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
  }
  return out;
}

// Entries written by this page (not left over from an earlier visit).
const createdHere = new Set<string>();

function enqueue(paymentId: number, event: BanorteEvent, response: unknown): OutboxEntry {
  const fields = banorteResponseFields(response);
  const body = JSON.stringify(fields);
  const entries = readBanorteOutbox();
  // Banorte may fire the same callback twice: one entry, one delivery.
  const same = entries.find((e) => e.paymentId === paymentId && e.event === event && JSON.stringify(e.response) === body);
  if (same) return same;
  const now = Date.now();
  const entry: OutboxEntry = {
    id: `${paymentId}:${event}:${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    paymentId,
    event,
    response: fields,
    at: now,
    userId: currentUserId(),
  };
  entries.push(entry);
  // Bounded: the oldest non-approval goes first; an approval is never dropped here.
  while (entries.length > MAX_ENTRIES) {
    const i = entries.findIndex((e) => e.event !== 'success');
    if (i < 0) break;
    entries.splice(i, 1);
  }
  writeList(OUTBOX_KEY, entries);
  createdHere.add(entry.id);
  return entry;
}

// ── delivery ───────────────────────────────────────────────────────────────

type Attempt =
  | { kind: 'done'; answer: BanorteAnswer }
  | { kind: 'retry'; err: unknown }
  /** The server will not take it (400/404...). */
  | { kind: 'refused'; status: number }
  /** Signed out: wait for the next sign-in. */
  | { kind: 'park' };

function guard<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('banorte-result: no answer')), ATTEMPT_GUARD_MS);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e: unknown) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function attempt(entry: OutboxEntry): Promise<Attempt> {
  try {
    const res = await guard(Promise.resolve(paymentsApi.reportBanorteResult(
      entry.paymentId, entry.event, entry.response, { timeout: ATTEMPT_TIMEOUT_MS })));
    const data = (res as { data?: unknown } | undefined)?.data;
    return { kind: 'done', answer: data && typeof data === 'object' ? (data as BanorteAnswer) : {} };
  } catch (err) {
    const status = apiErrorStatus(err);
    // No answer at all: offline, a timeout, the connection dropped.
    if (status === undefined) return { kind: 'retry', err };
    // The client already tried a token refresh; signed out now means the
    // sign-in page is next: the entry waits for it.
    if (status === 401) return signedIn() ? { kind: 'retry', err } : { kind: 'park' };
    if (status === 403 || status === 408 || status === 425 || status === 429 || status >= 500) return { kind: 'retry', err };
    return { kind: 'refused', status };
  }
}

function retryAfterMs(err: unknown): number | null {
  const headers = (err as { response?: { headers?: Record<string, unknown> & { get?: (n: string) => unknown } } })
    ?.response?.headers;
  if (!headers) return null;
  const raw = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after'] ?? headers['Retry-After'];
  if (raw == null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(String(raw));
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/** The pause after the `n`-th failed try (0-based): the server's Retry-After wins on a 429. */
export function retryDelayMs(n: number, err?: unknown): number {
  const fromServer = err === undefined ? null : retryAfterMs(err);
  const base = fromServer ?? RETRY_DELAYS_MS[Math.min(n, RETRY_DELAYS_MS.length - 1)];
  // A little jitter so the phones behind one school IP do not retry in step.
  return Math.min(base, RETRY_AFTER_CAP_MS) + Math.floor(Math.random() * 250);
}

/** A final answer settles the Banorte window opened for that payment. */
function settle(paymentId: number, answer: BanorteAnswer) {
  if (answer.status && FINAL_STATUSES.has(answer.status)) forgetOpenCheckout(paymentId);
}

interface Deferred {
  promise: Promise<BanorteAnswer | null>;
  resolve: (answer: BanorteAnswer | null) => void;
}

function deferred(): Deferred {
  let resolve: (answer: BanorteAnswer | null) => void = () => {};
  const promise = new Promise<BanorteAnswer | null>((r) => { resolve = r; });
  return { promise, resolve };
}

interface Delivery {
  /** Stopped (delivered, refused, signed out, or past its window): a new one may start. */
  ended: boolean;
  /** The server's answer to the try running now; a pause is cut short. Null when that try failed. */
  now: () => Promise<BanorteAnswer | null>;
}

// One delivery loop per entry in this tab; `reset` (tests) stops every loop.
const inflight = new Map<string, Delivery>();
let generation = 0;

/** The delivery of `entry`: the one running (`fresh` false) or a new one. */
function deliver(entry: OutboxEntry): { delivery: Delivery; fresh: boolean } {
  const running = inflight.get(entry.id);
  if (running && !running.ended) return { delivery: running, fresh: false };
  const gen = generation;
  let current = deferred();
  let wake: (() => void) | null = null;
  const delivery: Delivery = {
    ended: false,
    now: () => {
      wake?.();
      return current.promise;
    },
  };
  const end = () => {
    delivery.ended = true;
    if (inflight.get(entry.id) === delivery) inflight.delete(entry.id);
  };
  void (async () => {
    const started = Date.now();
    for (let n = 0; ; n += 1) {
      const result = await attempt(entry);
      if (gen !== generation) return;
      const tried = current;
      current = deferred();
      const answer = result.kind === 'done' ? result.answer : null;
      if (result.kind === 'done') {
        removeEntry(entry.id);
        settle(entry.paymentId, result.answer);
        end();
      } else if (result.kind === 'refused') {
        // An approval is kept for a day whatever the server says now (it may be
        // another account's session, or a fix on its way); the rest is dropped.
        if (entry.event !== 'success') removeEntry(entry.id);
        end();
      } else if (result.kind === 'park' || Date.now() - started >= RETRY_WINDOW_MS) {
        // Signed out, or past the window: it waits for the next sign-in or page load.
        end();
      }
      tried.resolve(answer);
      if (delivery.ended) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryDelayMs(n, result.kind === 'retry' ? result.err : undefined));
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = null;
      if (gen !== generation) return;
      // Delivered meanwhile by another tab, or expired.
      if (!isStored(entry.id)) {
        end();
        current.resolve(null);
        return;
      }
    }
  })();
  inflight.set(entry.id, delivery);
  return { delivery, fresh: true };
}

/** Try `entry` now: a new delivery, or the running one woken from its pause. */
function tryNow(entry: OutboxEntry): Promise<BanorteAnswer | null> {
  return deliver(entry).delivery.now();
}

/**
 * Store a lightbox callback, then deliver it. Resolves with the server's
 * answer to the first try, or null when that try failed (it keeps trying in
 * the background for at least three minutes, then on every page load).
 * Never rejects.
 */
export function sendBanorteResult(paymentId: number, event: BanorteEvent, response: unknown): Promise<BanorteAnswer | null> {
  return tryNow(enqueue(paymentId, event, response));
}

export interface Delivered {
  entry: OutboxEntry;
  answer: BanorteAnswer;
  /** Left over from an earlier visit (a reload, a lost session): the page did not see it. */
  leftover: boolean;
}

/**
 * Send every stored callback of the signed-in account now (a delivery already
 * running is woken from its pause, never doubled). Resolves once each has had
 * that try, with the ones delivered; the others keep trying in the
 * background. Never rejects.
 */
export async function flushBanorteOutbox(): Promise<Delivered[]> {
  if (!signedIn()) return [];
  const me = currentUserId();
  const due = readBanorteOutbox().filter((e) => e.userId == null || me == null || e.userId === me);
  const answers = await Promise.all(due.map(tryNow));
  return due.flatMap((entry, i) => {
    const answer = answers[i];
    return answer ? [{ entry, answer, leftover: !createdHere.has(entry.id) }] : [];
  });
}

/** Callbacks of this payment still waiting to reach the server. */
export const pendingBanorteResults = (paymentId: number): number =>
  readBanorteOutbox().filter((e) => e.paymentId === paymentId).length;

// ── Banorte windows opened and not settled ─────────────────────────────────

function isOpenCheckout(x: unknown): x is OpenCheckout {
  const o = x as Partial<OpenCheckout> | null;
  return !!o && typeof o === 'object' && Number.isInteger(o.paymentId) && typeof o.at === 'number'
    && Array.isArray(o.children);
}

/** The stored list as a string: a stable snapshot for useSyncExternalStore. */
export const openCheckoutsSnapshot = (): string => readRaw(OPEN_CHECKOUTS_KEY) ?? '';

/** Pure: the open checkouts in `raw` that belong to `userId`, newest first. */
export function parseOpenCheckouts(raw: string, userId: number | null): OpenCheckout[] {
  let list: unknown;
  try {
    list = raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter(isOpenCheckout)
    .filter((o) => o.userId == null || userId == null || o.userId === userId)
    .sort((a, b) => b.at - a.at);
}

/**
 * Payments whose Banorte window was opened in this browser (any tab) and
 * whose result is not known yet, newest first: after a reload or an app
 * switch the page can still say «sin confirmar» instead of nothing.
 */
export function openCheckouts(now = Date.now()): OpenCheckout[] {
  return parseOpenCheckouts(openCheckoutsSnapshot(), currentUserId()).filter((o) => now - o.at < ENTRY_TTL_MS);
}

/** Drop the open checkouts older than a day (the server has expired them long since). */
export function pruneOpenCheckouts(now = Date.now()) {
  const all = readList(OPEN_CHECKOUTS_KEY);
  const live = all.filter((o) => isOpenCheckout(o) && now - o.at < ENTRY_TTL_MS);
  if (live.length !== all.length) writeList(OPEN_CHECKOUTS_KEY, live);
}

/**
 * A Banorte window is opening for this payment. The server supersedes any
 * open payment of the same children, so those are forgotten here too.
 */
export function rememberOpenCheckout(paymentId: number, children: { student: number; amount: number }[]) {
  const students = new Set(children.map((c) => c.student));
  const kept = readList(OPEN_CHECKOUTS_KEY)
    .filter(isOpenCheckout)
    .filter((o) => o.paymentId !== paymentId && !o.children.some((c) => students.has(c.student)));
  const next: OpenCheckout = { paymentId, at: Date.now(), userId: currentUserId(), children };
  writeList(OPEN_CHECKOUTS_KEY, [next, ...kept].slice(0, MAX_OPEN_CHECKOUTS));
}

export function forgetOpenCheckout(paymentId: number) {
  const all = readList(OPEN_CHECKOUTS_KEY);
  const rest = all.filter((o) => !isOpenCheckout(o) || o.paymentId !== paymentId);
  if (rest.length !== all.length) writeList(OPEN_CHECKOUTS_KEY, rest);
}

/** Tests only: stop every delivery loop and forget in-memory state. */
export function resetBanorteOutboxForTests() {
  generation += 1;
  inflight.clear();
  createdHere.clear();
  memory.clear();
}

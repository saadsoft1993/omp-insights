/**
 * Framework-free query cache behind `useQuery`: per-key cached results in
 * size-bounded buckets, and one shared in-flight request per key that is
 * aborted once its last waiter leaves.
 */

export interface CacheEntry {
	data: unknown;
	updatedAt: number;
	version: number;
}

interface CacheBucket {
	entries: Map<string, CacheEntry>;
	limit: number;
}

export interface Inflight {
	promise: Promise<unknown>;
	controller: AbortController;
	/** Queries (and prefetches) waiting on this request. */
	waiters: number;
}

/** Handed to every fetcher. */
export interface QueryFetchContext {
	/** Aborted once no query waits for this request any more. */
	signal: AbortSignal;
}

/**
 * Loads one key's data. `previous` is the cached data for this key, for
 * conditional revalidation; `undefined` on first load. It is a separate
 * parameter so fetchers that ignore it still let `T` be inferred from their
 * return type.
 */
export type QueryFetcher<T> = (context: QueryFetchContext, previous: T | undefined) => Promise<T>;

const defaultBucket: CacheBucket = { entries: new Map(), limit: 128 };
/** Full session traces: MBs each, at most a few worth keeping. */
const traceBucket: CacheBucket = { entries: new Map(), limit: 4 };
const traceTrackBucket: CacheBucket = { entries: new Map(), limit: 64 };
/** Request detail payloads (full prompts and responses). */
const requestBucket: CacheBucket = { entries: new Map(), limit: 16 };
/** SMS parts keyed by sync: only the latest sync's sub-tasks (MBs) and one sync's worth of description shards. */
const smsSubtasksBucket: CacheBucket = { entries: new Map(), limit: 1 };
const smsMrDescBucket: CacheBucket = { entries: new Map(), limit: 16 };

const inflight = new Map<string, Inflight>();

function bucketFor(key: string): CacheBucket {
	if (key.startsWith('["trace",')) return traceBucket;
	if (key.startsWith('["trace-track",')) return traceTrackBucket;
	if (key.startsWith('["request",')) return requestBucket;
	if (key.startsWith('["hub-report","sms","subtasks",')) return smsSubtasksBucket;
	if (key.startsWith('["hub-report","sms","mr-desc-')) return smsMrDescBucket;
	return defaultBucket;
}

export function cachedEntry(key: string): CacheEntry | undefined {
	return bucketFor(key).entries.get(key);
}

/** The shared request currently running for `key`, if any. */
export function inflightRequest(key: string): Inflight | undefined {
	return inflight.get(key);
}

/** The server's clock in a payload (`now`, ms), or null when it carries none. */
export function freshness(data: unknown): number | null {
	if (typeof data !== "object" || data === null || !("now" in data)) return null;
	const now = (data as { now: unknown }).now;
	return typeof now === "number" && Number.isFinite(now) ? now : null;
}

/**
 * A GET result this much older than the cached one is taken anyway: the server's clock may have stepped back (a restart,
 * an NTP fix), and refusing it would pin the old data for good. Stream frames are never taken when older.
 */
export const CLOCK_STEP_BACK_MS = 60_000;

/** Where a result came from: a request the page made, or a frame the hub pushed. */
export type ResultSource = "get" | "stream";

/**
 * Order of events, not of server clocks: a GET takes a number when it starts, a stream frame when it is applied. A server
 * stamps `now` where it likes (a GET waiting on a list that timed out is stamped after the wait, a frame composed from the
 * list that landed meanwhile before it), so two payloads' clocks cannot say which one saw the data last.
 */
let sequence = 0;
/** Per key, the sequence number of the last frame applied. */
const framed = new Map<string, number>();

/**
 * Store a result unless the cached one is newer by the server's own clock (an out-of-order reply must not bring an
 * answered question back), or, for a GET that started at `began`, unless a frame was applied since: the stream carries
 * every change from then on, so that GET's answer can only be older. Returns the entry that is cached afterwards.
 */
function remember(key: string, entry: CacheEntry, source: ResultSource = "get", began?: number): CacheEntry {
	const { entries, limit } = bucketFor(key);
	const cached = entries.get(key);
	if (cached && source === "get" && began !== undefined && (framed.get(key) ?? 0) > began) return cached;
	const incoming = freshness(entry.data);
	const held = cached ? freshness(cached.data) : null;
	if (cached && incoming !== null && held !== null && incoming < held) {
		if (source === "stream" || held - incoming <= CLOCK_STEP_BACK_MS) return cached;
	}
	entries.delete(key);
	entries.set(key, entry);
	if (entries.size > limit) {
		const oldest = entries.keys().next().value;
		if (oldest !== undefined) entries.delete(oldest);
	}
	return entry;
}

/**
 * Ordering for a store that is fed by both GETs and stream frames. A GET that started before a newer result was
 * applied is dropped (its answer is older, whatever order replies arrive in); a result older by the server's own clock
 * is dropped too (a frame always; a GET unless the clock stepped back, see {@link CLOCK_STEP_BACK_MS}).
 */
export interface OrderGate {
	/** A GET is about to start: its ticket. */
	begin(): number;
	/** Whether a result may be applied; true records it as the newest. `ticket` is null for a stream frame. */
	accept(ticket: number | null, data: unknown): boolean;
	reset(): void;
}

export function createOrderGate(): OrderGate {
	let begun = 0;
	let applied = 0;
	let held: number | null = null;
	return {
		begin: () => ++begun,
		accept(ticket, data) {
			const order = ticket ?? ++begun;
			if (order < applied) return false;
			const incoming = freshness(data);
			if (incoming !== null && held !== null && incoming < held) {
				if (ticket === null || held - incoming <= CLOCK_STEP_BACK_MS) return false;
			}
			applied = order;
			if (incoming !== null) held = incoming;
			return true;
		},
		reset() {
			begun = 0;
			applied = 0;
			held = null;
		},
	};
}

const subscribers = new Map<string, Set<() => void>>();

/** Be told when `setQueryData` changes the cached result for `key`. */
export function subscribeQuery(key: string, listener: () => void): () => void {
	let set = subscribers.get(key);
	if (!set) subscribers.set(key, (set = new Set()));
	set.add(listener);
	return () => {
		set.delete(listener);
		if (set.size === 0) subscribers.delete(key);
	};
}

/**
 * Put a frame the hub pushed into the cache, under the same freshness rule as a fetched result (an older frame is
 * dropped), and tell the queries on that key. Returns whether the cache changed.
 */
export function setQueryData(key: string, data: unknown, options?: { keepReceipt?: boolean }): boolean {
	const cached = cachedEntry(key);
	// `keepReceipt`: an overlay on the payload already shown (a tick's machine health) must not restart the age clock,
	// which is the pair (payload `now`, when it was received).
	const updatedAt = options?.keepReceipt && cached ? cached.updatedAt : Date.now();
	const kept = remember(key, { data, updatedAt, version: cached?.version ?? 0 }, "stream");
	if (kept === cached) return false;
	framed.set(key, ++sequence);
	for (const listener of subscribers.get(key) ?? []) listener();
	return true;
}

/**
 * Fetch into the cache (tagged with live data `version`), sharing one request
 * among concurrent callers of the same key. The caller holds one waiter on
 * the returned request; pair with {@link releaseQuery}.
 */
export function loadQuery<T>(key: string, version: number, fetcher: QueryFetcher<T>): Inflight {
	const pending = inflight.get(key);
	if (pending) {
		pending.waiters++;
		return pending;
	}
	const controller = new AbortController();
	// Entries for a key are only ever written by fetchers of that key's type.
	const previous = cachedEntry(key)?.data as T | undefined;
	const began = ++sequence;
	const request: Inflight = {
		promise: fetcher({ signal: controller.signal }, previous)
			// A reply older than what is cached resolves to the cached data: nothing on screen changes.
			.then(data => remember(key, { data, updatedAt: Date.now(), version }, "get", began).data as T)
			.finally(() => {
				if (inflight.get(key) === request) inflight.delete(key);
			}),
		controller,
		waiters: 1,
	};
	inflight.set(key, request);
	return request;
}

/** Drop one waiter; the last one out aborts the request. */
export function releaseQuery(key: string, request: Inflight): void {
	request.waiters--;
	if (request.waiters > 0) return;
	if (inflight.get(key) === request) inflight.delete(key);
	request.controller.abort();
}

/** Forget every cached result (tests share one process, so a previous test's data would otherwise show). */
export function clearQueryCache(): void {
	defaultBucket.entries.clear();
	traceBucket.entries.clear();
	traceTrackBucket.entries.clear();
	requestBucket.entries.clear();
	smsSubtasksBucket.entries.clear();
	smsMrDescBucket.entries.clear();
	framed.clear();
}

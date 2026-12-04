/**
 * `useQuery`: cached, live-revalidating data fetching for dashboard pages.
 *
 * - Results are cached per key for the page session, so revisiting a page or
 *   a range renders instantly from memory. Multi-MB detail payloads (traces,
 *   request details) live in their own small LRUs so they don't pile up.
 * - A key change keeps the previous key's data on screen (`stale: true`) until
 *   the new data lands, so charts morph instead of flashing skeletons.
 * - Every cached entry remembers the live data version it was fetched at
 *   (see `useLiveVersion`); when the version advances, enabled queries refetch
 *   in the background, throttled so a burst of ingest batches costs one request.
 * - Identical keys share one in-flight request; it is aborted once no query
 *   waits for it any more.
 * - Fetchers receive the cached data for their key, so conditional requests
 *   can resolve to that same object; an unchanged reference does not re-render.
 */

import { ApiError } from "../api";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { startTransition, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { machineKey, useSelectedMachine } from "../app/machine";
import { currentLiveVersion, useLiveVersion } from "./live";
import { usePageActive } from "./page-active";
import { registerPolling } from "./page-polling";
import { effectivePollMs, useHubStreamLive } from "./hub-stream-state";
import {
	cachedEntry,
	type Inflight,
	inflightRequest,
	loadQuery,
	type QueryFetcher,
	releaseQuery,
	subscribeQuery,
} from "./query-store";

/** Minimum spacing between live-driven refetches of one query. */
const LIVE_REFETCH_THROTTLE_MS = 1500;

export interface QueryOptions {
	/** Only enabled queries fetch; hidden (kept-alive) pages pass `false`. Default true. */
	enabled?: boolean;
	/** Additionally refetch on this interval while enabled and the tab is visible. */
	pollMs?: number;
	/** Keep showing the previous key's data while a new key loads. Default true; false for data that must never be shown under another key. */
	retain?: boolean;
	/**
	 * `machine` (default): the data belongs to the machine selected in the header, so the key carries its id and
	 * another machine's data is never shown under it. `local`: the hub's own data, the same for every selection.
	 */
	scope?: "machine" | "local";
	/**
	 * Whether this query's polling means the page's numbers refresh by themselves (the Not live explanation). False
	 * for chrome and metadata (machine name, capabilities). Default true.
	 */
	countsAsPagePolling?: boolean;
	/**
	 * Refetch when the live stats version advances. Default true for machine-scoped (stats) queries and false for
	 * `scope: "local"` ones: the hub's own data (sessions, who you are, settings) does not change with ingest, and a
	 * refetch on every bump was a request storm. Local queries refresh by `pollMs` or `refetch`.
	 */
	live?: boolean;
	/**
	 * Consecutive failures before `error` shows over data already on screen. Default 2: one failed refresh is not news.
	 * 1 for data whose failure changes what the page may do (the fleet manifest behind Add machine).
	 */
	errorAfter?: number;
	/** The hub pushes this key's data: while the stream is live, `pollMs` becomes at least 5 minutes. */
	streamed?: boolean;
}

/** A refusal (401 / 403) is not a blip: it shows at once. */
function failuresBeforeError(error: Error | null, wanted = 2): number {
	return error instanceof ApiError && (error.status === 401 || error.status === 403) ? 1 : wanted;
}

export interface QueryResult<T> {
	/** Data for the current key, or the previous key's data while it loads. */
	data: T | null;
	error: Error | null;
	/** Nothing to show yet (first load of this query). */
	loading: boolean;
	/** `data` belongs to a previous key; the current key is still loading. */
	stale: boolean;
	/** A background request is in flight. */
	refreshing: boolean;
	/** When the shown data was fetched. */
	updatedAt: number | null;
	/** It asks again by itself (`pollMs` while enabled): an error clears without Try again. */
	polling: boolean;
	/** Failed requests in a row for the current key (0 once one succeeds). `error` shows over data from the second. */
	failures: number;
	refetch: () => void;
}

/** Warm the cache for a key the user is likely to open next. No-op if cached for this version. */
export function prefetchQuery<T>(key: readonly unknown[], fetcher: QueryFetcher<T>, version: number): void {
	const keyString = JSON.stringify(key);
	const entry = cachedEntry(keyString);
	if (entry && entry.version >= version) return;
	// Never released: a prefetch runs to completion.
	loadQuery(keyString, currentLiveVersion(), fetcher).promise.catch(() => {});
}

export function useQuery<T>(key: readonly unknown[], fetcher: QueryFetcher<T>, options?: QueryOptions): QueryResult<T> {
	const selected = useSelectedMachine();
	const machine = options?.scope === "local" ? undefined : selected;
	const keyString = JSON.stringify(machineKey(key, machine));
	const enabled = options?.enabled ?? true;
	const streamLive = useHubStreamLive();
	const pollMs = effectivePollMs(options?.pollMs, options?.streamed, streamLive);
	const pageActive = usePageActive();
	const version = useLiveVersion(enabled && (options?.live ?? options?.scope !== "local"));

	const [, rerender] = useReducer((n: number) => n + 1, 0);
	const [settled, recheck] = useReducer((n: number) => n + 1, 0);
	const [error, setError] = useState<{ key: string; error: Error; count: number } | null>(null);
	const [refreshing, setRefreshing] = useState(false);

	const fetcherRef = useRef(fetcher);
	fetcherRef.current = fetcher;
	const keyRef = useRef(keyString);
	keyRef.current = keyString;
	const lastShown = useRef<{ key: string; data: unknown; updatedAt: number; machine: string | undefined } | null>(
		null,
	);
	const lastFetchAt = useRef(0);
	/** The request this query currently waits on. */
	const waiting = useRef<{ key: string; request: Inflight } | null>(null);

	const run = useCallback((targetKey: string) => {
		lastFetchAt.current = Date.now();
		const current = waiting.current;
		if (current?.key === targetKey && inflightRequest(targetKey) === current.request) return;
		const shownBefore = cachedEntry(targetKey)?.data;
		setRefreshing(true);
		const request = loadQuery(targetKey, currentLiveVersion(), fetcherRef.current);
		waiting.current = { key: targetKey, request };
		// Join the new request before leaving the old one, so a shared request isn't aborted in between.
		if (current) releaseQuery(current.key, current.request);
		let succeeded = false;
		request.promise
			.then(data => {
				succeeded = true;
				if (keyRef.current !== targetKey) return;
				// Revalidated to the very same object: nothing on screen changes.
				if (data === shownBefore) {
					setError(prev => (prev === null ? prev : null));
					return;
				}
				startTransition(() => {
					setError(null);
					rerender();
				});
			})
			.catch((err: unknown) => {
				if (keyRef.current !== targetKey || request.controller.signal.aborted) return;
				setError(prev => ({
					key: targetKey,
					error: toError(err),
					count: prev?.key === targetKey ? prev.count + 1 : 1,
				}));
			})
			.finally(() => {
				if (waiting.current?.request !== request) return;
				waiting.current = null;
				if (keyRef.current !== targetKey) return;
				setRefreshing(false);
				// A newer live version may have arrived while this older request was in flight.
				if (succeeded && (cachedEntry(targetKey)?.version ?? -1) < currentLiveVersion()) recheck();
			});
	}, []);

	/** Stop waiting so an abandoned multi-MB fetch can be aborted. */
	const leave = useCallback(() => {
		const current = waiting.current;
		waiting.current = null;
		if (current) releaseQuery(current.key, current.request);
	}, []);

	// Unmounting, disabling, or switching keys abandons the current request.
	useEffect(() => leave, [leave]);

	// Fetch on key change / enable / data-version bump when the cache is behind.
	useEffect(() => {
		if (!enabled || (waiting.current && waiting.current.key !== keyString)) leave();
		if (!enabled) return;
		const entry = cachedEntry(keyString);
		if (entry && entry.version >= version) return;
		const wait = entry ? lastFetchAt.current + LIVE_REFETCH_THROTTLE_MS - Date.now() : 0;
		if (wait <= 0) {
			run(keyString);
			return;
		}
		const timer = setTimeout(() => run(keyString), wait);
		return () => clearTimeout(timer);
	}, [keyString, enabled, version, settled, run, leave]);

	// A frame the hub pushed for this key: show it without asking.
	useEffect(
		() =>
			subscribeQuery(keyString, () => {
				startTransition(() => {
					setError(null);
					rerender();
				});
			}),
		[keyString],
	);

	const countsForPage = (options?.countsAsPagePolling ?? true) && pageActive;
	useEffect(() => {
		if (!enabled || !pollMs) return;
		const unregister = countsForPage ? registerPolling(pollMs) : () => {};
		const interval = setInterval(() => {
			if (!document.hidden) run(keyRef.current);
		}, pollMs);
		// Timers are throttled or frozen in a hidden tab and while offline: a query that is overdue asks at once on return.
		const catchUp = () => {
			if (!document.hidden && Date.now() - lastFetchAt.current >= pollMs) run(keyRef.current);
		};
		document.addEventListener("visibilitychange", catchUp);
		window.addEventListener("online", catchUp);
		return () => {
			clearInterval(interval);
			document.removeEventListener("visibilitychange", catchUp);
			window.removeEventListener("online", catchUp);
			unregister();
		};
	}, [enabled, pollMs, run, countsForPage]);

	const refetch = useCallback(() => run(keyRef.current), [run]);

	const entry = cachedEntry(keyString);
	if (entry) lastShown.current = { key: keyString, data: entry.data, updatedAt: entry.updatedAt, machine };
	// A key change keeps the old data on screen, but never across machines.
	if (lastShown.current && lastShown.current.machine !== machine) lastShown.current = null;
	const shown = options?.retain === false && lastShown.current?.key !== keyString ? null : lastShown.current;
	const currentError = error?.key === keyString ? error.error : null;
	const failures = error?.key === keyString ? error.count : 0;

	return {
		data: (shown?.data as T | undefined) ?? null,
		// One failed refresh behind data that is on screen is not news: it shows from the second one in a row.
		error:
			shown?.key === keyString && failures < failuresBeforeError(currentError, options?.errorAfter)
				? null
				: currentError,
		failures,
		loading: !shown && !currentError,
		stale: !!shown && shown.key !== keyString,
		refreshing,
		updatedAt: shown?.updatedAt ?? null,
		polling: enabled && !!pollMs,
		refetch,
	};
}

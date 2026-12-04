import { useEffect, useReducer, useRef } from "react";

/** The session counts as ended only after this many payloads in a row without it ... */
export const GONE_AFTER_PAYLOADS = 2;
/** ... and at least this long after the first of them. */
export const GONE_AFTER_MS = 5000;
/** While only one payload has missed the session, ask for a fresh one this often. */
export const CONFIRM_EVERY_MS = 1500;

export interface GoneTracker {
	/** Payloads in a row that did not list the session. */
	misses: number;
	/** When the first of them arrived. */
	since: number | null;
	/** The payload last counted (its server `now`). */
	lastPayload: number | null;
}

export const NOT_GONE: GoneTracker = { misses: 0, since: null, lastPayload: null };

/** Feed one render's view: whether the session is listed, and which payload that is. Pure, so it is tested without a DOM. */
export function trackGone(prev: GoneTracker, listed: boolean, payload: number, now: number): GoneTracker {
	if (listed) return NOT_GONE;
	if (prev.lastPayload === payload) return prev;
	return { misses: prev.misses + 1, since: prev.since ?? now, lastPayload: payload };
}

export function isGone(tracker: GoneTracker, now: number): boolean {
	return tracker.misses >= GONE_AFTER_PAYLOADS && tracker.since !== null && now - tracker.since >= GONE_AFTER_MS;
}

/**
 * Whether the session named by the URL has really ended: not listed in two payloads in a row and for 5 s. One payload that
 * misses it (a list run that raced the session's start, a machine in the middle of a hiccup) is not an end.
 * `payload` is the list's server time; `undefined` while there is no list.
 */
export function useSessionGone(
	selected: string | null,
	listed: boolean,
	payload: number | undefined,
	confirm?: () => void,
): boolean {
	const tracker = useRef<GoneTracker>(NOT_GONE);
	const watching = useRef<string | null>(null);
	const [, tick] = useReducer((n: number) => n + 1, 0);
	if (watching.current !== selected) {
		watching.current = selected;
		tracker.current = NOT_GONE;
	}
	if (selected && payload !== undefined) tracker.current = trackGone(tracker.current, listed, payload, Date.now());
	const since = tracker.current.since;
	const waiting = tracker.current.misses >= GONE_AFTER_PAYLOADS && since !== null;
	useEffect(() => {
		if (!waiting || since === null) return;
		const wait = since + GONE_AFTER_MS - Date.now();
		if (wait <= 0) return;
		const timer = setTimeout(tick, wait + 20);
		return () => clearTimeout(timer);
	}, [waiting, since]);
	// After the first payload without the session, ask the hub for another one ourselves: with the hub stream live the
	// list only changes when a frame says so, and a removal frame is followed by ticks alone.
	const confirmRef = useRef(confirm);
	confirmRef.current = confirm;
	const firstMiss = tracker.current.misses === 1;
	useEffect(() => {
		if (!firstMiss) return;
		const timer = setInterval(() => confirmRef.current?.(), CONFIRM_EVERY_MS);
		return () => clearInterval(timer);
	}, [firstMiss]);
	return !!selected && isGone(tracker.current, Date.now());
}

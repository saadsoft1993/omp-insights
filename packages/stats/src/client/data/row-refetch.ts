import { useEffect, useRef } from "react";
import type { HubSession } from "./hub";
import { useHubStreamLive } from "./hub-stream-state";

/** The most often a selected row's detail is asked for again because the row changed. */
export const ROW_REFETCH_THROTTLE_MS = 1000;

/** What about a row makes its brief, info and question worth asking for again; the clock-like fields are left out. */
export function rowSignature(s: HubSession): string {
	return JSON.stringify([
		s.inputRequired,
		s.busy,
		s.planReview,
		s.waitingSince,
		s.stale,
		s.agentsRunning,
		s.sessionId,
	]);
}

/**
 * While the hub stream is live, the polls behind a selected row's drawer are slow: when a frame changes the row, ask
 * for its detail (brief, info, question) again, at most once a second. Without the stream the polls cover it.
 */
export function useRowChangeRefetch(session: HubSession, enabled: boolean, run: () => void): void {
	const live = useHubStreamLive();
	const signature = rowSignature(session);
	const seen = useRef(signature);
	const runRef = useRef(run);
	runRef.current = run;
	const lastRun = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		if (seen.current === signature) return;
		seen.current = signature;
		if (!live || !enabled) return;
		if (timer.current) return;
		const wait = Math.max(0, lastRun.current + ROW_REFETCH_THROTTLE_MS - Date.now());
		timer.current = setTimeout(() => {
			timer.current = null;
			lastRun.current = Date.now();
			runRef.current();
		}, wait);
	}, [signature, live, enabled]);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
			timer.current = null;
		},
		[],
	);
}

/**
 * Where the hub stream stands, read by queries (`streamed`), the machine list and the status line. No imports from
 * the rest of the app, so `query.ts` and `machine.ts` can read it without a cycle.
 */
import { useSyncExternalStore } from "react";

/** `off`: no stream (not allowed, not supported, refused for good). `connecting`: opened, nothing heard yet. */
export type HubStreamPhase = "off" | "connecting" | "live" | "lost";

export interface HubStreamStatus {
	phase: HubStreamPhase;
	/** When a stream that had been live stopped being so; null otherwise. */
	lostAt: number | null;
}

/** How long a lost stream still reads as live in the status line. */
export const STREAM_LOST_GRACE_MS = 10_000;

/** A streamed query still asks this rarely while the stream is live. */
export const STREAMED_POLL_MS = 300_000;

let status: HubStreamStatus = { phase: "off", lostAt: null };
const listeners = new Set<() => void>();

export function hubStreamStatus(): HubStreamStatus {
	return status;
}

export function isHubStreamLive(): boolean {
	return status.phase === "live";
}

export function setHubStreamPhase(phase: HubStreamPhase, now: number = Date.now()): void {
	if (phase === status.phase) return;
	const lostAt = phase === "lost" ? (status.phase === "live" ? now : status.lostAt) : null;
	status = { phase, lostAt };
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useHubStreamStatus(): HubStreamStatus {
	return useSyncExternalStore(subscribe, hubStreamStatus);
}

/** True while the stream is delivering: queries marked `streamed` then poll rarely. */
export function useHubStreamLive(): boolean {
	return useSyncExternalStore(subscribe, isHubStreamLive);
}

/** The interval a polled query really uses: a streamed one backs off while the stream is live. */
export function effectivePollMs(
	pollMs: number | undefined,
	streamed: boolean | undefined,
	live: boolean,
): number | undefined {
	if (!pollMs || !streamed || !live) return pollMs;
	return Math.max(pollMs, STREAMED_POLL_MS);
}

/** What the status line says about the stream, or null for nothing. */
export function streamCue(s: HubStreamStatus, now: number): { text: string; tone: "dim" | "warn" } | null {
	if (s.phase === "live") return { text: "Live", tone: "dim" };
	if (s.phase === "lost" && s.lostAt !== null && now - s.lostAt >= STREAM_LOST_GRACE_MS)
		return { text: "Reconnecting: updating every 5 s meanwhile", tone: "warn" };
	if (s.phase === "lost") return { text: "Live", tone: "dim" };
	return null;
}

export function resetHubStreamForTests(): void {
	status = { phase: "off", lostAt: null };
	for (const listener of listeners) listener();
}

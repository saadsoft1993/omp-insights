import type { ReactNode } from "react";
import "./hub.css";

/** Plain-language help under a page or card title, collapsed until asked for. */
export function Help({ summary, children }: { summary: string; children: ReactNode }) {
	return (
		<details className="hub-help">
			<summary>{summary}</summary>
			{children}
		</details>
	);
}

/** "5m ago" style age of a millisecond timestamp. */
export function ago(timestamp: number | null | undefined, now = Date.now()): string {
	if (!timestamp) return "";
	const m = Math.floor((now - timestamp) / 60_000);
	if (m < 1) return "just now";
	if (m < 60) return `${m}m ago`;
	if (m < 2880) return `${Math.floor(m / 60)}h ago`;
	return `${Math.floor(m / 1440)}d ago`;
}

/** "under a minute", "5 min" or "2 h 10 min": a span of milliseconds, no "ago". */
export function duration(ms: number): string {
	const m = Math.floor(Math.max(0, ms) / 60_000);
	if (m < 1) return "under a minute";
	if (m < 60) return `${m} min`;
	const h = Math.floor(m / 60);
	const r = m % 60;
	return r === 0 ? `${h} h` : `${h} h ${r} min`;
}

/** Inline result line for an action (start, open, test alert). */
export interface Notice {
	tone: "ok" | "bad" | "warn";
	text: string;
}

export function NoticeLine({ notice }: { notice: Notice | null }) {
	if (!notice) return null;
	return (
		<p className="hub-notice" data-tone={notice.tone} role={notice.tone === "bad" ? "alert" : "status"}>
			{notice.text}
		</p>
	);
}

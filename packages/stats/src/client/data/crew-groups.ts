/** Crew runs on the Sessions page: which rows nest under their supervisor (pure, so it is tested without a DOM). */
import type { HubCrew, HubCrewLane, HubSession } from "./hub";
import { needsYou } from "./plan-review";
import { rowKey } from "./session-view";

/** One crew run on one machine: the same run name on two machines is two groups. */
export function crewKey(s: { machine?: string; crew: { run: string } }): string {
	return `${s.machine ?? "local"}:${s.crew.run}`;
}

export interface CrewArrangement {
	/** The top-level rows, in input order. */
	rows: HubSession[];
	/** Supervisor row key to its member rows (input order). A needs-you member is listed here and stays in `rows`. */
	childrenOf: Map<string, HubSession[]>;
	/** Member row key to its supervisor's row key, for every member whose supervisor row is present. */
	groupOf: Map<string, string>;
}

/**
 * Moves a member row under its supervisor's row (same machine and run). A member without a supervisor row, and a
 * member that needs you, stay top-level. Never drops a session; the input order is kept.
 */
export function arrangeCrews(rows: readonly HubSession[]): CrewArrangement {
	const supervisors = new Map<string, string>();
	for (const s of rows)
		if (s.crew?.role === "supervisor") {
			const key = crewKey({ machine: s.machine, crew: s.crew });
			if (!supervisors.has(key)) supervisors.set(key, rowKey(s));
		}
	const childrenOf = new Map<string, HubSession[]>();
	const groupOf = new Map<string, string>();
	const top: HubSession[] = [];
	for (const s of rows) {
		const supervisor =
			s.crew && s.crew.role !== "supervisor"
				? supervisors.get(crewKey({ machine: s.machine, crew: s.crew }))
				: undefined;
		if (supervisor === undefined) {
			top.push(s);
			continue;
		}
		groupOf.set(rowKey(s), supervisor);
		const list = childrenOf.get(supervisor);
		if (list) list.push(s);
		else childrenOf.set(supervisor, [s]);
		// The same test as pinning: a member that waits on the owner must not hide inside a closed group.
		if (needsYou(s)) top.push(s);
	}
	return { rows: top, childrenOf, groupOf };
}

/** "3 lanes (2 live, 1 down, 1 queued)": the supervisor row's counts; finished lanes are not counted. */
export function crewCounts(crew: HubCrew): {
	lanes: number;
	live: number;
	parked: number;
	down: number;
	queued: number;
} {
	const active = crew.summary.lanes.filter(l => !l.finished);
	const count = (state: string) => active.filter(l => l.state === state).length;
	return {
		lanes: active.length,
		live: count("live"),
		parked: count("parked"),
		down: count("down"),
		queued: crew.summary.queued.length,
	};
}

/** `crew <run> · <project> · N lanes (L live, P parked, D down, Q queued)`. */
export function crewSupervisorLine(crew: HubCrew): string {
	const c = crewCounts(crew);
	const parts = [
		c.live ? `${c.live} live` : null,
		c.parked ? `${c.parked} parked` : null,
		c.down ? `${c.down} down` : null,
		c.queued ? `${c.queued} queued` : null,
	].filter(Boolean);
	const lanes = `${c.lanes} lane${c.lanes === 1 ? "" : "s"}${parts.length ? ` (${parts.join(", ")})` : ""}`;
	return ["crew " + crew.run, crew.project, lanes].filter(Boolean).join(" · ");
}

/** The lane list entry for a session row of the same crew, matched by name first (a restart changes the session id). */
export function laneRow(
	lane: HubCrewLane,
	group: readonly HubSession[],
	all: readonly HubSession[],
): HubSession | undefined {
	return (
		group.find(s => s.crew?.name === lane.name) ??
		(lane.sessionId ? all.find(s => s.sessionId === lane.sessionId) : undefined)
	);
}

/**
 * A member's status note often starts with its own branch (`review "<branch> <head> <evidence>"`), which the lane
 * line already shows: drop that leading token. Returns null when nothing else is left.
 */
export function laneNote(note: string | null | undefined, branch: string | null | undefined): string | null {
	const text = (note ?? "").trim();
	if (!text) return null;
	if (branch && (text === branch || text.startsWith(`${branch} `) || text.startsWith(`${branch}\t`))) {
		const rest = text.slice(branch.length).trim();
		return rest || null;
	}
	return text;
}

/** Epoch ms of a status `updatedAt` (ISO text or number), or null. */
export function statusTime(value: string | number | null | undefined): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : ms;
}

const STORAGE_KEY = "sessions.crewOpen";

/** The user's open/closed choice per crew group; a group with no entry is open. */
export function readCrewOpen(): Record<string, boolean> {
	try {
		const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "boolean")) as Record<
			string,
			boolean
		>;
	} catch {
		return {};
	}
}

export function writeCrewOpen(record: Record<string, boolean>): void {
	try {
		globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(record));
	} catch {
		// Private mode or a full quota: the choice then only lasts for this page view.
	}
}

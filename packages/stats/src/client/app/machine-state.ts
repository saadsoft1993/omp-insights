/**
 * One machine's health as the hub reports it: `state` (and `at`, the last good answer in ms). Every status cue in the
 * dashboard reads this and nothing else, so a machine that misses one answer shows nothing anywhere.
 *
 *   fresh        answered just now
 *   quiet        a try failed, but not for long: no cue
 *   held         failing for a while: the hub serves its last good answer ("last update N s ago")
 *   unreachable  failing for long and more than once
 *   connecting   the hub just started and has no answer yet
 *
 * An older hub sends neither field: the state is derived from `ok` / `stale` as that hub meant them.
 */
import { useEffect, useState } from "react";

export type MachineState = "fresh" | "quiet" | "held" | "unreachable" | "connecting";

const STATES: readonly string[] = ["fresh", "quiet", "held", "unreachable", "connecting"];

export function parseMachineState(value: unknown): MachineState | null {
	return typeof value === "string" && STATES.includes(value) ? (value as MachineState) : null;
}

/** What a machine entry carries about its health, in any of the hub's report shapes. */
export interface MachineHealthFields {
	ok?: boolean;
	stale?: boolean;
	state?: MachineState | null;
	at?: number | null;
	staleSince?: number | null;
	lastOkAt?: number | null;
}

/** The hub's state, else the one today's `ok` / `stale` fields mean. */
export function machineStateOf(m: MachineHealthFields): MachineState {
	if (m.state) return m.state;
	if (m.ok === false) return "unreachable";
	return m.stale === true ? "held" : "fresh";
}

/** When the machine last answered well (ms), from whichever field the hub sent. */
export function machineAtOf(m: MachineHealthFields): number | null {
	const at =
		m.at ?? (machineStateOf(m) === "unreachable" ? (m.lastOkAt ?? m.staleSince) : (m.staleSince ?? m.lastOkAt));
	return typeof at === "number" && Number.isFinite(at) ? at : null;
}

/** The hub is serving the machine's last answer (or has none yet): its numbers are last known. */
export function isLastKnown(state: MachineState): boolean {
	return state === "held" || state === "connecting";
}

/** "12 s", "3 min", "2 h": how long ago, for a cue. */
export function ageText(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s} s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m} min`;
	return `${Math.round(m / 60)} h`;
}

/**
 * The age of a moment on the hub's clock: `payload.now - at`, plus the time since the payload arrived, so a browser
 * whose clock is wrong or a payload that sat in a cache never shows a wrong age.
 */
export function serverAgeMs(
	payloadNow: number,
	at: number,
	receivedAt: number | null,
	localNow: number = Date.now(),
): number {
	const sinceReceived = receivedAt === null ? 0 : Math.max(0, localNow - receivedAt);
	return Math.max(0, payloadNow - at + sinceReceived);
}

/**
 * The hub's clock now: its `now` from a payload plus the time since this browser received that payload. Ages shown on a
 * page (waiting 3 min, started 2 h ago) are measured on it, never against this browser's own clock.
 */
export function serverNow(
	payloadNow: number | undefined,
	receivedAt: number | null,
	localNow: number = Date.now(),
): number {
	if (payloadNow === undefined) return localNow;
	return payloadNow + (receivedAt === null ? 0 : Math.max(0, localNow - receivedAt));
}

export type CueTone = "dim" | "warn" | "bad";

export interface MachineCue {
	state: MachineState;
	tone: CueTone;
	/** The words for the status line. */
	text: string;
	/** The words for a cell's tooltip: no machine name. */
	short: string;
}

/** The server time context a cue's age is measured against. */
export interface CueClock {
	/** The hub's `now` in the payload the machine came from. */
	now: number;
	/** When this browser received that payload. */
	receivedAt: number | null;
}

/**
 * What to show for a machine, or null for nothing (fresh, quiet). Held says only how old the last answer is;
 * unreachable names the machine in a bad tone; connecting says so.
 */
export function machineCue(
	name: string,
	m: MachineHealthFields,
	clock?: CueClock,
	localNow: number = Date.now(),
): MachineCue | null {
	const state = machineStateOf(m);
	const at = machineAtOf(m);
	switch (state) {
		case "fresh":
		case "quiet":
			return null;
		case "held": {
			const age = at !== null && clock ? ageText(serverAgeMs(clock.now, at, clock.receivedAt, localNow)) : null;
			const short = age ? `last update ${age} ago` : "last update a while ago";
			return { state, tone: "dim", text: `${name}: ${short}`, short };
		}
		case "unreachable": {
			const since = at !== null ? ` since ${new Date(at).toLocaleTimeString()}` : "";
			return { state, tone: "bad", text: `${name} is unreachable${since}`, short: `unreachable${since}` };
		}
		case "connecting":
			return { state, tone: "dim", text: `${name}: connecting`, short: "connecting" };
	}
}

/** The cue lines for the machines that have one, worst first (unreachable, held, connecting). */
export function machineCues(
	machines: readonly (MachineHealthFields & { name: string })[],
	clock?: CueClock,
	localNow: number = Date.now(),
): MachineCue[] {
	const rank: Record<MachineState, number> = { unreachable: 0, held: 1, connecting: 2, quiet: 3, fresh: 4 };
	return machines
		.map(m => machineCue(m.name, m, clock, localNow))
		.filter((cue): cue is MachineCue => cue !== null)
		.sort((a, b) => rank[a.state] - rank[b.state]);
}

/** A clock that ticks every second while `active`, for cues that count seconds. */
export function useSecondTicker(active: boolean): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

/** The state of the machine with this id in a fleet list; null when the list is missing or lacks it. */
export function machineStateOfId(
	fleet: readonly (MachineHealthFields & { id: string })[] | null,
	id: string,
): MachineState | null {
	const machine = fleet?.find(m => m.id === id);
	return machine ? machineStateOf(machine) : null;
}

/**
 * The hub's own stream (`GET /api/hub/stream`): the session list, inbox, machine list, crew attention and stats
 * versions arrive as the hub computes them, and a tick every 5 s carries each machine's health. Polling stays as the
 * fallback: a query marked `streamed` slows down only while this stream is live, and is back to normal at once when
 * it is not.
 */
import { useEffect } from "react";
import { applyFleetFrame, getFleet, setFleet } from "../app/machine";
import { machineAtOf, machineStateOf, parseMachineState, type MachineState } from "../app/machine-state";
import { applyStatsVersionsFrame } from "./fleet-query";
import type { HubSessions } from "./hub";
import { setHubStreamPhase } from "./hub-stream-state";
import { retryDelay, TOO_MANY_STREAMS_RETRY_MS } from "./live";
import { noteUnauthorized } from "./pairing";
import { expandCrewSummaries } from "./crew-refs";
import { cachedEntry, setQueryData } from "./query-store";
import { useHubVersion } from "./session-capabilities";

export const HUB_STREAM_URL = "/api/hub/stream";
/** What the page opens: member rows share a run's summary (`crew-refs.ts`); an older hub ignores the parameter. */
export const HUB_STREAM_OPEN_URL = `${HUB_STREAM_URL}?crew=refs`;
/** No event (not even a tick) for this long: the stream is stuck. */
export const WATCHDOG_MS = 15_000;
/** A tab hidden this long closes its stream; showing it again reopens. */
export const HIDDEN_CLOSE_MS = 60_000;
export const BYE_RECONNECT_MS = 1_000;

/** The query keys the frames feed (`JSON.stringify` of the key, as the cache stores them). */
export const STREAM_KEYS = {
	sessions: JSON.stringify(["hub-sessions"]),
	inbox: JSON.stringify(["hub-inbox"]),
	attention: JSON.stringify(["hub-crew-attention"]),
} as const;

export interface TickMachine {
	id: string;
	state: MachineState;
	at: number | null;
}

export interface StreamEvent {
	data: string;
	lastEventId?: string;
}

/** The slice of `EventSource` the controller uses. */
export interface StreamSource {
	readyState: number;
	onopen: ((event: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
	addEventListener(name: string, listener: (event: StreamEvent) => void): void;
	close(): void;
}

export interface HubStreamEnv {
	open(url: string): StreamSource;
	fetch(input: string, init?: RequestInit): Promise<Response>;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	now(): number;
	hidden(): boolean;
	onVisibility(listener: () => void): () => void;
	/** The frames' destinations; a test replaces them. */
	apply: FrameSink;
	onUnauthorized(response: Response): Promise<void>;
}

export interface FrameSink {
	view(name: "sessions" | "inbox" | "machines" | "attention" | "stats", data: unknown): void;
	tick(tick: { now: number; machines: TickMachine[] }): void;
}

const VIEW_EVENTS = ["sessions", "inbox", "machines", "attention", "stats"] as const;
const CLOSED = 2;

export interface HubStream {
	start(): void;
	stop(): void;
}

export function createHubStream(env: HubStreamEnv): HubStream {
	let source: StreamSource | null = null;
	let watchdog: unknown = null;
	let reconnect: unknown = null;
	let hiddenTimer: unknown = null;
	let failures = 0;
	let running = false;
	let refused = false;
	let probeToken = 0;
	let unsubscribeVisibility: (() => void) | null = null;
	let everLive = false;
	const hasBeenLive = () => everLive;

	const clear = (handle: unknown) => {
		if (handle !== null) env.clearTimer(handle);
	};
	const closeSource = () => {
		const current = source;
		source = null;
		clear(watchdog);
		watchdog = null;
		probeToken++;
		if (current) {
			current.onopen = null;
			current.onerror = null;
			current.close();
		}
	};
	const armWatchdog = () => {
		clear(watchdog);
		watchdog = env.setTimer(() => {
			// Nothing for 15 s: the stream is stuck. Polls resume now; reopen at once.
			closeSource();
			setHubStreamPhase("lost", env.now());
			open();
		}, WATCHDOG_MS);
	};
	const later = (ms: number) => {
		clear(reconnect);
		reconnect = env.setTimer(() => {
			reconnect = null;
			open();
		}, ms);
	};

	const heard = () => {
		everLive = true;
		failures = 0;
		armWatchdog();
		setHubStreamPhase("live", env.now());
	};

	const probe = async () => {
		const token = ++probeToken;
		const unchanged = () => !running || token !== probeToken;
		let status = 0;
		let code: string | null = null;
		let response: Response | null = null;
		try {
			response = await env.fetch(`${HUB_STREAM_URL}?probe=1`, { headers: { Accept: "application/json" } });
			status = response.status;
			if (status >= 400) {
				const body = (await response
					.clone()
					.json()
					.catch(() => null)) as { code?: unknown } | null;
				code = typeof body?.code === "string" ? body.code : null;
			}
		} catch {
			status = 0;
		}
		if (unchanged()) return;
		if (status === 401 && response) {
			refused = true;
			setHubStreamPhase("off");
			await env.onUnauthorized(response);
			return;
		}
		if (status === 404) {
			// This hub has no stream (or it is switched off): polling only.
			refused = true;
			setHubStreamPhase("off");
			return;
		}
		failures++;
		setHubStreamPhase("lost", env.now());
		later(code === "too_many_streams" ? TOO_MANY_STREAMS_RETRY_MS : retryDelay(code, failures));
	};

	const handle = (name: string, event: StreamEvent) => {
		if (event.data === undefined) return;
		heard();
		if (name === "bye") {
			closeSource();
			setHubStreamPhase("lost", env.now());
			later(BYE_RECONNECT_MS);
			return;
		}
		let data: unknown;
		try {
			data = JSON.parse(event.data);
		} catch {
			return;
		}
		if (name === "tick") {
			const tick = parseTick(data);
			if (tick) env.apply.tick(tick);
			return;
		}
		if ((VIEW_EVENTS as readonly string[]).includes(name)) env.apply.view(name as (typeof VIEW_EVENTS)[number], data);
	};

	function open() {
		if (!running || refused || source || env.hidden()) return;
		const next = env.open(HUB_STREAM_OPEN_URL);
		source = next;
		if (!hasBeenLive()) setHubStreamPhase("connecting");
		armWatchdog();
		for (const name of [...VIEW_EVENTS, "tick", "bye"]) next.addEventListener(name, event => handle(name, event));
		next.onerror = () => {
			if (source !== next) return;
			setHubStreamPhase("lost", env.now());
			// The browser reconnects by itself unless the hub refused; a refusal closes it.
			if (next.readyState === CLOSED) {
				closeSource();
				void probe();
			}
		};
	}

	const onVisibility = () => {
		if (env.hidden()) {
			clear(hiddenTimer);
			hiddenTimer = env.setTimer(() => {
				hiddenTimer = null;
				closeSource();
				clear(reconnect);
				reconnect = null;
				setHubStreamPhase("off");
			}, HIDDEN_CLOSE_MS);
			return;
		}
		clear(hiddenTimer);
		hiddenTimer = null;
		// First frames resync everything.
		if (!source && !reconnect) open();
	};

	return {
		start() {
			if (running) return;
			running = true;
			refused = false;
			failures = 0;
			unsubscribeVisibility = env.onVisibility(onVisibility);
			open();
		},
		stop() {
			running = false;
			clear(reconnect);
			clear(hiddenTimer);
			reconnect = null;
			hiddenTimer = null;
			unsubscribeVisibility?.();
			unsubscribeVisibility = null;
			closeSource();
			setHubStreamPhase("off");
		},
	};
}

function parseTick(data: unknown): { now: number; machines: TickMachine[] } | null {
	if (typeof data !== "object" || data === null) return null;
	const { now, machines } = data as { now?: unknown; machines?: unknown };
	if (typeof now !== "number") return null;
	const rows: TickMachine[] = [];
	if (Array.isArray(machines)) {
		for (const item of machines) {
			if (typeof item !== "object" || item === null) continue;
			const { id, state, at } = item as { id?: unknown; state?: unknown; at?: unknown };
			const parsed = parseMachineState(state);
			if (typeof id === "string" && parsed) rows.push({ id, state: parsed, at: typeof at === "number" ? at : null });
		}
	}
	return { now, machines: rows };
}

/** True when a tick says something the cached rows don't: a new state, or a new age for a machine that is not fresh. */
function differs(current: { state: MachineState; at: number | null }, row: TickMachine): boolean {
	if (current.state !== row.state) return true;
	return (row.state === "held" || row.state === "unreachable") && current.at !== row.at;
}

/** Lay a tick's machine health over the cached session list and the machine list. */
export function applyTick(tick: { now: number; machines: TickMachine[] }): void {
	const byId = new Map(tick.machines.map(m => [m.id, m]));
	const cached = cachedEntry(STREAM_KEYS.sessions)?.data as HubSessions | undefined;
	if (cached?.machines) {
		let changed = false;
		const machines = cached.machines.map(m => {
			const row = byId.get(m.id);
			if (!row || !differs({ state: machineStateOf(m), at: machineAtOf(m) }, row)) return m;
			changed = true;
			return { ...m, state: row.state, at: row.at, ok: row.state !== "unreachable", stale: row.state === "held" };
		});
		if (changed) setQueryData(STREAM_KEYS.sessions, { ...cached, machines }, { keepReceipt: true });
	}
	const fleet = getFleet();
	if (fleet) {
		let changed = false;
		const next = fleet.map(m => {
			const row = byId.get(m.id);
			if (!row || !differs({ state: machineStateOf(m), at: machineAtOf(m) }, row)) return m;
			changed = true;
			return { ...m, state: row.state, at: row.at, ok: row.state !== "unreachable", stale: row.state === "held" };
		});
		if (changed) setFleet(next);
	}
}

/** Frames into the page: queries by key, the machine list, the stats versions. */
export const pageSink: FrameSink = {
	view(name, data) {
		if (name === "machines") applyFleetFrame(data);
		else if (name === "stats") applyStatsVersionsFrame(data);
		else if (name === "sessions") {
			const rows = expandCrewSummaries(data);
			if (rows !== null) setQueryData(STREAM_KEYS.sessions, rows); // a frame that names a missing summary waits for the next
		} else setQueryData(STREAM_KEYS[name], data);
	},
	tick: applyTick,
};

function browserEnv(): HubStreamEnv {
	return {
		open: url => new EventSource(url) as unknown as StreamSource,
		fetch: (input, init) => fetch(input, init),
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
		now: () => Date.now(),
		hidden: () => document.hidden,
		onVisibility: listener => {
			document.addEventListener("visibilitychange", listener);
			return () => document.removeEventListener("visibilitychange", listener);
		},
		apply: pageSink,
		onUnauthorized: noteUnauthorized,
	};
}

/**
 * The pages that may hold the hub's one stream: https (Tailscale Serve, HTTP/2), or plain http on this machine's own
 * loopback name, which is how the hub's local listener is reached (the hub accepts exactly `127.0.0.1` and
 * `localhost` there, no other Host, so a rebound name never gets this far). Any other plain-http origin polls: over
 * HTTP/1.1 a browser allows six connections per host across every tab. The hub caps the local listener's streams to
 * leave room for requests.
 */
export function hubStreamOriginAllowed(): boolean {
	if (typeof location === "undefined") return false;
	if (location.protocol === "https:") return true;
	return location.protocol === "http:" && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
}

/** Whether this page may open the stream: an allowed origin, an EventSource, and a hub that says it has one. */
export function hubStreamWanted(capable: boolean | undefined): boolean {
	return capable === true && hubStreamOriginAllowed() && typeof EventSource !== "undefined";
}

/** Mount once for an identified owner or person: owns the stream. */
export function HubStreamProvider({ children }: { children: React.ReactNode }) {
	const version = useHubVersion(undefined, true);
	const wanted = hubStreamWanted(version.data?.capabilities?.hubStream);
	useEffect(() => {
		if (!wanted) return;
		const stream = createHubStream(browserEnv());
		stream.start();
		return () => stream.stop();
	}, [wanted]);
	return children;
}

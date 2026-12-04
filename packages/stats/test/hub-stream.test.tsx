import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { getFleet, parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import {
	applyTick,
	BYE_RECONNECT_MS,
	createHubStream,
	HIDDEN_CLOSE_MS,
	HUB_STREAM_OPEN_URL,
	HUB_STREAM_URL,
	type FrameSink,
	type HubStreamEnv,
	hubStreamWanted,
	pageSink,
	STREAM_KEYS,
	WATCHDOG_MS,
} from "../src/client/data/hub-stream";
import {
	effectivePollMs,
	hubStreamStatus,
	resetHubStreamForTests,
	STREAM_LOST_GRACE_MS,
	STREAMED_POLL_MS,
	streamCue,
} from "../src/client/data/hub-stream-state";
import { useQuery } from "../src/client/data/query";
import { cachedEntry, clearQueryCache, setQueryData } from "../src/client/data/query-store";
import { FakeEventSource } from "./helpers/fake-event-source";
import { installGlobal, mount, unmount } from "./helpers/memory-dom";

const NOW = 1_796_000_000_000;

/** Advance in 5 s steps with a tick each, as a live hub does. */
function advanceWithTicks(clock: { advance(ms: number): void }, ms: number) {
	for (let left = ms; left > 0; left -= 5000) {
		clock.advance(Math.min(5000, left));
		const last = FakeEventSource.instances.at(-1);
		if (last && !last.closed) last.emit("tick", { now: NOW, machines: [] });
	}
}

function fakeClock() {
	let now = 1_000;
	let next = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => now,
		setTimer: (fn: () => void, ms: number) => {
			const id = next++;
			timers.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimer: (handle: unknown) => void timers.delete(handle as number),
		pending: () => timers.size,
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = Math.max(now, due[1].at);
				due[1].fn();
			}
			now = end;
		},
	};
}

interface Rig {
	clock: ReturnType<typeof fakeClock>;
	frames: { name: string; data: unknown }[];
	ticks: unknown[];
	hidden: { value: boolean };
	visibility: (() => void)[];
	probes: string[];
	probeAnswer: { status: number; body?: unknown };
	unauthorized: number;
	stream: ReturnType<typeof createHubStream>;
}

function rig(): Rig {
	const clock = fakeClock();
	const frames: Rig["frames"] = [];
	const ticks: unknown[] = [];
	const state: Rig = {
		clock,
		frames,
		ticks,
		hidden: { value: false },
		visibility: [],
		probes: [],
		probeAnswer: { status: 204 },
		unauthorized: 0,
		stream: null as unknown as Rig["stream"],
	};
	const sink: FrameSink = {
		view: (name, data) => void frames.push({ name, data }),
		tick: tick => void ticks.push(tick),
	};
	const env: HubStreamEnv = {
		open: url => new FakeEventSource(url),
		fetch: async url => {
			state.probes.push(url);
			return new Response(state.probeAnswer.body === undefined ? null : JSON.stringify(state.probeAnswer.body), {
				status: state.probeAnswer.status,
			});
		},
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		now: clock.now,
		hidden: () => state.hidden.value,
		onVisibility: listener => {
			state.visibility.push(listener);
			return () => {};
		},
		apply: sink,
		onUnauthorized: async () => void state.unauthorized++,
	};
	state.stream = createHubStream(env);
	return state;
}

const flush = () => act(async () => {});

beforeEach(() => {
	FakeEventSource.reset();
	resetHubStreamForTests();
	clearQueryCache();
	resetFleetForTests();
});
afterEach(async () => {
	await unmount();
	resetHubStreamForTests();
});

describe("when the stream opens", () => {
	it("over https or loopback http, with the hub's capability and an EventSource", () => {
		installGlobal("location", { protocol: "https:", hostname: "mac.tail1.ts.net" });
		installGlobal("EventSource", FakeEventSource);
		expect(hubStreamWanted(true)).toBe(true);
		expect(hubStreamWanted(false)).toBe(false);
		expect(hubStreamWanted(undefined)).toBe(false);
		installGlobal("location", { protocol: "https:", hostname: "mac.tail1.ts.net" });
		installGlobal("EventSource", undefined);
		expect(hubStreamWanted(true)).toBe(false);
	});

	it("over plain http only when the page is on this machine's loopback name", () => {
		installGlobal("EventSource", FakeEventSource);
		for (const hostname of ["127.0.0.1", "localhost"]) {
			installGlobal("location", { protocol: "http:", hostname, port: "8791" });
			expect(hubStreamWanted(true)).toBe(true);
			expect(hubStreamWanted(false)).toBe(false);
		}
		// Any other plain-http origin keeps polling: a tailnet name, an address on a LAN, a loopback look-alike,
		// IPv6 loopback (the hub's local listener does not bind it), a bare protocol with no host.
		for (const hostname of [
			"mac.tail1.ts.net",
			"100.64.0.7",
			"192.168.1.4",
			"127.0.0.1.evil.example",
			"evil-localhost",
			"localhost.evil.example",
			"127.0.0.2",
			"[::1]",
			"",
			undefined,
		]) {
			installGlobal("location", { protocol: "http:", hostname });
			expect(hubStreamWanted(true)).toBe(false);
		}
		installGlobal("location", { protocol: "ftp:", hostname: "127.0.0.1" });
		expect(hubStreamWanted(true)).toBe(false);
	});
});

describe("frames", () => {
	it("each view event reaches the sink; a frame is live", () => {
		const r = rig();
		r.stream.start();
		expect(FakeEventSource.last.url).toBe(HUB_STREAM_OPEN_URL);
		expect(hubStreamStatus().phase).toBe("connecting");
		FakeEventSource.last.open();
		FakeEventSource.last.emit("sessions", { sessions: [], now: NOW });
		expect(hubStreamStatus().phase).toBe("live");
		for (const name of ["inbox", "machines", "attention", "stats"]) FakeEventSource.last.emit(name, { name });
		expect(r.frames.map(f => f.name)).toEqual(["sessions", "inbox", "machines", "attention", "stats"]);
		FakeEventSource.last.emit("sessions", "{not json");
		expect(r.frames).toHaveLength(5);
	});

	it("a tick goes to the machine states and is not a view", () => {
		const r = rig();
		r.stream.start();
		FakeEventSource.last.emit("tick", {
			now: NOW,
			machines: [
				{ id: "a", state: "held", at: NOW - 9000 },
				{ id: "b", state: "bogus", at: null },
			],
		});
		expect(r.frames).toHaveLength(0);
		expect(r.ticks).toEqual([{ now: NOW, machines: [{ id: "a", state: "held", at: NOW - 9000 }] }]);
		expect(hubStreamStatus().phase).toBe("live");
	});

	it("older frames are rejected by the freshness rule, newer ones notify the query", async () => {
		setQueryData(STREAM_KEYS.sessions, { sessions: [{ id: "new" }], now: NOW + 5000 });
		expect(setQueryData(STREAM_KEYS.sessions, { sessions: [{ id: "old" }], now: NOW })).toBe(false);
		expect((cachedEntry(STREAM_KEYS.sessions)?.data as { sessions: { id: string }[] }).sessions[0].id).toBe("new");
		const seen: (string | null)[] = [];
		function Probe() {
			const q = useQuery(["hub-sessions"], async () => ({ sessions: [{ id: "fetched" }], now: NOW + 1 }), {
				scope: "local",
				enabled: false,
			});
			seen.push((q.data as { sessions: { id: string }[] } | null)?.sessions[0]?.id ?? null);
			return null;
		}
		const h = mount();
		await h.render(<Probe />);
		expect(seen.at(-1)).toBe("new");
		await act(async () => {
			setQueryData(STREAM_KEYS.sessions, { sessions: [{ id: "pushed" }], now: NOW + 9000 });
		});
		expect(seen.at(-1)).toBe("pushed");
	});
});

describe("watchdog, bye, hidden tab", () => {
	it("15 s without any event closes and reopens at once, and polls are back to normal", () => {
		const r = rig();
		r.stream.start();
		const first = FakeEventSource.last;
		first.emit("sessions", { now: NOW });
		expect(effectivePollMs(5000, true, hubStreamStatus().phase === "live")).toBe(STREAMED_POLL_MS);
		r.clock.advance(WATCHDOG_MS - 1);
		expect(FakeEventSource.instances).toHaveLength(1);
		r.clock.advance(2);
		expect(first.closed).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(2);
		expect(hubStreamStatus().phase).toBe("lost");
		expect(effectivePollMs(5000, true, false)).toBe(5000);
	});

	it("any event, a tick included, feeds the watchdog", () => {
		const r = rig();
		r.stream.start();
		for (let i = 0; i < 4; i++) {
			r.clock.advance(WATCHDOG_MS - 1000);
			FakeEventSource.last.emit("tick", { now: NOW, machines: [] });
		}
		expect(FakeEventSource.instances).toHaveLength(1);
	});

	it("bye reconnects after 1 s", () => {
		const r = rig();
		r.stream.start();
		FakeEventSource.last.emit("bye", { reason: "max-age" });
		expect(FakeEventSource.instances[0].closed).toBe(true);
		r.clock.advance(BYE_RECONNECT_MS - 1);
		expect(FakeEventSource.instances).toHaveLength(1);
		r.clock.advance(2);
		expect(FakeEventSource.instances).toHaveLength(2);
	});

	it("a tab hidden for 60 s closes the stream; showing it again reopens", () => {
		const r = rig();
		r.stream.start();
		FakeEventSource.last.emit("tick", { now: NOW, machines: [] });
		r.hidden.value = true;
		for (const listener of r.visibility) listener();
		advanceWithTicks(r.clock, HIDDEN_CLOSE_MS - 5000);
		expect(FakeEventSource.instances[0].closed).toBe(false);
		r.clock.advance(5001);
		expect(FakeEventSource.instances[0].closed).toBe(true);
		expect(hubStreamStatus().phase).toBe("off");
		r.hidden.value = false;
		for (const listener of r.visibility) listener();
		expect(FakeEventSource.instances).toHaveLength(2);
	});

	it("a tab shown again before 60 s keeps its stream", () => {
		const r = rig();
		r.stream.start();
		r.hidden.value = true;
		for (const listener of r.visibility) listener();
		advanceWithTicks(r.clock, 30_000);
		r.hidden.value = false;
		for (const listener of r.visibility) listener();
		advanceWithTicks(r.clock, HIDDEN_CLOSE_MS);
		expect(FakeEventSource.instances).toHaveLength(1);
		expect(FakeEventSource.instances[0].closed).toBe(false);
	});
});

describe("errors", () => {
	it("an error while the browser retries marks the stream lost; the watchdog covers a stuck retry", () => {
		const r = rig();
		r.stream.start();
		FakeEventSource.last.emit("tick", { now: NOW, machines: [] });
		FakeEventSource.last.fail(false);
		expect(hubStreamStatus().phase).toBe("lost");
		expect(r.probes).toEqual([]);
	});

	it("401 on the probe marks the browser unpaired and stops", async () => {
		const r = rig();
		r.probeAnswer = { status: 401, body: { error: "pair" } };
		r.stream.start();
		FakeEventSource.last.fail(true);
		await flush();
		expect(r.probes).toEqual([`${HUB_STREAM_URL}?probe=1`]);
		expect(r.unauthorized).toBe(1);
		r.clock.advance(60_000);
		expect(FakeEventSource.instances).toHaveLength(1);
	});

	it("404 on the probe means polling only, for good", async () => {
		const r = rig();
		r.probeAnswer = { status: 404 };
		r.stream.start();
		FakeEventSource.last.fail(true);
		await flush();
		expect(hubStreamStatus().phase).toBe("off");
		r.clock.advance(120_000);
		expect(FakeEventSource.instances).toHaveLength(1);
	});

	it("503 too_many_streams retries in 30 s", async () => {
		const r = rig();
		r.probeAnswer = { status: 503, body: { code: "too_many_streams" } };
		r.stream.start();
		FakeEventSource.last.fail(true);
		await flush();
		r.clock.advance(29_000);
		expect(FakeEventSource.instances).toHaveLength(1);
		r.clock.advance(1_500);
		expect(FakeEventSource.instances).toHaveLength(2);
	});

	it("anything else backs off 2 s, then 4 s, up to 30 s", async () => {
		const r = rig();
		r.probeAnswer = { status: 502 };
		r.stream.start();
		FakeEventSource.last.fail(true);
		await flush();
		r.clock.advance(1_900);
		expect(FakeEventSource.instances).toHaveLength(1);
		r.clock.advance(200);
		expect(FakeEventSource.instances).toHaveLength(2);
		FakeEventSource.last.fail(true);
		await flush();
		r.clock.advance(3_900);
		expect(FakeEventSource.instances).toHaveLength(2);
		r.clock.advance(200);
		expect(FakeEventSource.instances).toHaveLength(3);
	});

	it("stop closes the stream and every timer", () => {
		const r = rig();
		r.stream.start();
		r.stream.stop();
		expect(FakeEventSource.instances[0].closed).toBe(true);
		expect(r.clock.pending()).toBe(0);
		expect(hubStreamStatus().phase).toBe("off");
	});
});

describe("status line and polling", () => {
	it("says Live while live, nothing after a clean stop, and Reconnecting after the 10 s grace", () => {
		expect(streamCue({ phase: "off", lostAt: null }, NOW)).toBeNull();
		expect(streamCue({ phase: "live", lostAt: null }, NOW)?.text).toBe("Live");
		const lost = { phase: "lost" as const, lostAt: NOW };
		expect(streamCue(lost, NOW + STREAM_LOST_GRACE_MS - 1)?.text).toBe("Live");
		expect(streamCue(lost, NOW + STREAM_LOST_GRACE_MS)).toEqual({
			text: "Reconnecting: updating every 5 s meanwhile",
			tone: "warn",
		});
	});

	it("a streamed query backs off to at least 5 minutes only while live", () => {
		expect(effectivePollMs(5000, true, true)).toBe(STREAMED_POLL_MS);
		expect(effectivePollMs(400_000, true, true)).toBe(400_000);
		expect(effectivePollMs(5000, false, true)).toBe(5000);
		expect(effectivePollMs(undefined, true, true)).toBeUndefined();
	});
});

describe("page sink", () => {
	it("a tick lays machine health over the cached sessions and the fleet, and only when it changed", () => {
		setFleet(
			parseMachines({
				machines: [
					{ id: "a", name: "A", self: true, ok: true },
					{ id: "b", name: "B", ok: true },
				],
			}),
		);
		setQueryData(STREAM_KEYS.sessions, {
			sessions: [],
			now: NOW,
			machines: [
				{ id: "a", name: "A", ok: true, state: "fresh" },
				{ id: "b", name: "B", ok: true, state: "fresh" },
			],
		});
		const before = cachedEntry(STREAM_KEYS.sessions);
		applyTick({
			now: NOW + 5000,
			machines: [
				{ id: "a", state: "fresh", at: NOW },
				{ id: "b", state: "quiet", at: null },
			],
		});
		const after = cachedEntry(STREAM_KEYS.sessions);
		expect(after).not.toBe(before);
		const machines = (after?.data as { machines: { id: string; state: string }[] }).machines;
		expect(machines.map(m => m.state)).toEqual(["fresh", "quiet"]);
		expect(getFleet()?.map(m => m.state)).toEqual(["fresh", "quiet"]);
		// The same tick again changes nothing.
		applyTick({
			now: NOW + 10_000,
			machines: [
				{ id: "a", state: "fresh", at: NOW + 5000 },
				{ id: "b", state: "quiet", at: null },
			],
		});
		expect(cachedEntry(STREAM_KEYS.sessions)).toBe(after);
		applyTick({ now: NOW + 15_000, machines: [{ id: "b", state: "held", at: NOW }] });
		const held = (
			cachedEntry(STREAM_KEYS.sessions)?.data as { machines: { state: string; ok: boolean; stale: boolean }[] }
		).machines[1];
		expect(held).toMatchObject({ state: "held", ok: true, stale: true });
	});

	it("a machines frame replaces the fleet; a sessions frame fills the cache", () => {
		pageSink.view("machines", { machines: [{ id: "x", name: "X", self: true, ok: true }] });
		expect(getFleet()?.map(m => m.id)).toEqual(["x"]);
		pageSink.view("inbox", { items: [], now: NOW });
		expect(cachedEntry(STREAM_KEYS.inbox)).toBeDefined();
	});
});

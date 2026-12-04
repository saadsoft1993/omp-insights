import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { act } from "react";
import { detectFleet, getFleet, resetFleetForTests, applyFleetFrame } from "../src/client/app/machine";
import { serverAgeMs } from "../src/client/app/machine-state";
import {
	applyStatsVersionsFrame,
	resetFleetQueryForTests,
	statsVersionOf,
	updateStatsVersions,
	useStatsVersions,
} from "../src/client/data/fleet-query";
import { applyTick, STREAM_KEYS } from "../src/client/data/hub-stream";
import { CONFIRM_EVERY_MS, GONE_AFTER_MS, useSessionGone } from "../src/client/data/session-gone";
import { cachedEntry, clearQueryCache, createOrderGate, loadQuery, setQueryData } from "../src/client/data/query-store";
import { mount, settle, unmount } from "./helpers/memory-dom";

const NOW = 1_796_000_000_000;

beforeEach(() => {
	resetFleetForTests();
	resetFleetQueryForTests();
	clearQueryCache();
});
afterEach(async () => {
	await unmount();
	vi.restoreAllMocks();
});

const machinesBody = (id: string, now?: number) => ({
	machines: [{ id, name: id, self: true, ok: true }],
	...(now === undefined ? {} : { now }),
});

describe("order gate (D5 for machines and stats)", () => {
	it("a GET that started before a newer result was applied is dropped; later ones are taken", () => {
		const gate = createOrderGate();
		const slow = gate.begin();
		expect(gate.accept(null, {})).toBe(true);
		expect(gate.accept(slow, {})).toBe(false);
		const later = gate.begin();
		expect(gate.accept(later, {})).toBe(true);
	});

	it("an older server clock is dropped for a frame, and for a GET unless the clock stepped back", () => {
		const gate = createOrderGate();
		expect(gate.accept(null, { now: NOW + 10_000 })).toBe(true);
		expect(gate.accept(null, { now: NOW })).toBe(false);
		expect(gate.accept(gate.begin(), { now: NOW + 5000 })).toBe(false);
		expect(gate.accept(gate.begin(), { now: NOW - 100_000 })).toBe(true);
	});
});

describe("machine list ordering", () => {
	it("a slow GET that answers after a newer stream frame does not bring the old list back", async () => {
		const slow = Promise.withResolvers<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation((() => slow.promise) as typeof fetch);
		const pending = detectFleet();
		applyFleetFrame(machinesBody("fresh-frame"));
		expect(getFleet()?.map(m => m.id)).toEqual(["fresh-frame"]);
		slow.resolve(Response.json(machinesBody("old-get")));
		await pending;
		expect(getFleet()?.map(m => m.id)).toEqual(["fresh-frame"]);
	});

	it("two overlapping GETs: the one that started later wins whatever order they answer in", async () => {
		const first = Promise.withResolvers<Response>();
		const second = Promise.withResolvers<Response>();
		const answers = [first, second];
		vi.spyOn(globalThis, "fetch").mockImplementation((() => answers.shift()!.promise) as typeof fetch);
		const a = detectFleet();
		const b = detectFleet();
		second.resolve(Response.json(machinesBody("second")));
		await b;
		first.resolve(Response.json(machinesBody("first")));
		await a;
		expect(getFleet()?.map(m => m.id)).toEqual(["second"]);
	});

	it("a frame older by the hub's clock is dropped", () => {
		applyFleetFrame(machinesBody("newer", NOW + 5000));
		applyFleetFrame(machinesBody("older", NOW));
		expect(getFleet()?.map(m => m.id)).toEqual(["newer"]);
	});
});

describe("stats versions ordering", () => {
	function Probe() {
		useStatsVersions(true);
		return null;
	}

	it("a GET that answers after a newer frame does not undo it, and an older frame is dropped", async () => {
		const slow = Promise.withResolvers<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation((() => slow.promise) as typeof fetch);
		const h = mount();
		await h.render(<Probe />);
		applyStatsVersionsFrame({ machines: [{ id: "a", ok: true, version: 7 }], now: NOW + 1000 });
		expect(statsVersionOf("a")).toBe(7);
		slow.resolve(Response.json({ machines: [{ id: "a", ok: true, version: 3 }], now: NOW }));
		await settle(20);
		expect(statsVersionOf("a")).toBe(7);
		applyStatsVersionsFrame({ machines: [{ id: "a", ok: true, version: 5 }], now: NOW });
		expect(statsVersionOf("a")).toBe(7);
		updateStatsVersions([]);
	});
});

describe("a GET that began before a frame was applied (the list timed out or failed)", () => {
	const key = STREAM_KEYS.sessions;
	const rows = (stale: boolean, now: number) => ({ sessions: [{ id: "a", stale }], now });
	const staleOf = (data: unknown) => (data as { sessions: { stale: boolean }[] }).sessions[0]?.stale;

	it("does not undo the frame even when its own clock is later, and resolves to the frame's data", async () => {
		const slow = Promise.withResolvers<unknown>();
		const request = loadQuery(key, 0, () => slow.promise);
		// The frame comes while the GET waits on a list that timed out; the GET then answers with a later clock.
		setQueryData(key, rows(false, NOW));
		slow.resolve(rows(true, NOW + 5000));
		expect(staleOf(await request.promise)).toBe(false);
		expect(staleOf(cachedEntry(key)?.data)).toBe(false);
	});

	it("is dropped for a waiter that joined after the frame, too: the request is one", async () => {
		const slow = Promise.withResolvers<unknown>();
		const first = loadQuery(key, 0, () => slow.promise);
		setQueryData(key, rows(false, NOW));
		const joined = loadQuery(key, 0, () => Promise.reject(new Error("never called: the request is shared")));
		expect(joined).toBe(first);
		slow.resolve(rows(true, NOW + 5000));
		expect(staleOf(await joined.promise)).toBe(false);
	});

	it("is dropped after a tick overlay, which is a frame too", async () => {
		setQueryData(key, { ...rows(false, NOW), machines: [{ id: "a", name: "A", ok: true, state: "fresh", at: NOW }] });
		const slow = Promise.withResolvers<unknown>();
		const request = loadQuery(key, 0, () => slow.promise);
		applyTick({ now: NOW + 1000, machines: [{ id: "a", state: "held", at: NOW }] });
		slow.resolve({
			...rows(false, NOW + 5000),
			machines: [{ id: "a", name: "A", ok: true, state: "fresh", at: NOW + 5000 }],
		});
		await request.promise;
		const machines = (cachedEntry(key)?.data as { machines: { state: string }[] }).machines;
		expect(machines[0]?.state).toBe("held");
	});

	it("is taken when it began after the frame", async () => {
		setQueryData(key, rows(false, NOW));
		const data = await loadQuery(key, 0, async () => rows(true, NOW + 5000)).promise;
		expect(staleOf(data)).toBe(true);
		expect(staleOf(cachedEntry(key)?.data)).toBe(true);
	});

	it("is taken when the frame was dropped as older: only an applied frame counts", async () => {
		setQueryData(key, rows(false, NOW + 10_000));
		const slow = Promise.withResolvers<unknown>();
		const request = loadQuery(key, 0, () => slow.promise);
		expect(setQueryData(key, rows(false, NOW))).toBe(false);
		slow.resolve(rows(true, NOW + 20_000));
		expect(staleOf(await request.promise)).toBe(true);
	});

	it("is taken on a key that has had no frame (polling only)", async () => {
		const slow = Promise.withResolvers<unknown>();
		const request = loadQuery("hub-other", 0, () => slow.promise);
		slow.resolve({ v: 1, now: NOW });
		expect(((await request.promise) as { v: number }).v).toBe(1);
	});
});

describe("tick overlay keeps the age clock (D7)", () => {
	it("the cached payload's receipt time is not restarted by a tick", () => {
		const received = Date.now() - 12_000;
		vi.spyOn(Date, "now").mockReturnValue(received);
		setQueryData(STREAM_KEYS.sessions, {
			sessions: [],
			now: NOW,
			machines: [{ id: "a", name: "A", ok: true, state: "held", at: NOW - 20_000 }],
		});
		vi.restoreAllMocks();
		const before = cachedEntry(STREAM_KEYS.sessions);
		expect(before?.updatedAt).toBe(received);
		applyTick({ now: NOW + 12_000, machines: [{ id: "a", state: "held", at: NOW - 15_000 }] });
		const after = cachedEntry(STREAM_KEYS.sessions);
		expect(after).not.toBe(before);
		expect(after?.updatedAt).toBe(received);
		expect((after?.data as { now: number }).now).toBe(NOW);
		// The age a cue shows still counts from the original receipt: payload now + time since received.
		expect(serverAgeMs(NOW, NOW - 15_000, after?.updatedAt ?? null, received + 12_000)).toBe(27_000);
	});
});

describe("session ended with the stream live (D8)", () => {
	it("after a removal frame and then only ticks, the hook asks for a second payload and ends the session after 5 s", async () => {
		let payload = NOW;
		let confirms = 0;
		function Probe({ listed, now, confirm }: { listed: boolean; now: number; confirm: () => void }) {
			const gone = useSessionGone("sess-a", listed, now, confirm);
			return <output>{gone ? "gone" : "here"}</output>;
		}
		const h = mount();
		const confirm = () => {
			confirms++;
			// The GET answers with the same truth: the session is not listed, a newer payload.
			payload += 1000;
			void h.render(<Probe listed={false} now={payload} confirm={confirm} />);
		};
		await h.render(<Probe listed now={payload} confirm={confirm} />);
		payload += 500;
		// The removal frame: one payload without the session. No other frame follows.
		await h.render(<Probe listed={false} now={payload} confirm={confirm} />);
		expect(h.container.textContent).toBe("here");
		await settle(CONFIRM_EVERY_MS + 200);
		expect(confirms).toBeGreaterThanOrEqual(1);
		expect(h.container.textContent).toBe("here");
		await act(async () => {
			await Bun.sleep(GONE_AFTER_MS);
		});
		expect(h.container.textContent).toBe("gone");
	}, 15_000);
});

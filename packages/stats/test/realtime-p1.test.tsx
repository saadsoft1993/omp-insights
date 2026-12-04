import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { parseMachines } from "../src/client/app/machine";
import {
	ageText,
	machineCue,
	machineCues,
	machineStateOf,
	parseMachineState,
	serverAgeMs,
	serverNow,
} from "../src/client/app/machine-state";
import {
	ANSWERED_HOLD_MS,
	answeredKey,
	clearAnsweredForTests,
	isAnswered,
	markAnswered,
} from "../src/client/data/answered";
import { LIVE_GRACE_MS, machineStreamState } from "../src/client/app/LiveChip";
import { useKept } from "../src/client/data/kept";
import { useQuery } from "../src/client/data/query";
import { CLOCK_STEP_BACK_MS, cachedEntry, clearQueryCache, freshness, loadQuery } from "../src/client/data/query-store";
import { GONE_AFTER_MS, GONE_AFTER_PAYLOADS, isGone, NOT_GONE, trackGone } from "../src/client/data/session-gone";
import { countsLine, machineDown, machineHeld, sessionStatus, sessionsSubtitle } from "../src/client/data/session-view";
import { STICKY_PIN_MS, useStickyPins } from "../src/client/data/sticky";
import { mount, unmount } from "./helpers/memory-dom";

afterEach(async () => {
	await unmount();
	clearQueryCache();
	clearAnsweredForTests();
});

const NOW = 1_796_000_000_000;

describe("machine health (D1)", () => {
	it("reads the hub's state, and derives it from ok / stale for an older hub", () => {
		expect(parseMachineState("quiet")).toBe("quiet");
		expect(parseMachineState("down")).toBeNull();
		expect(machineStateOf({ ok: true, state: "quiet" })).toBe("quiet");
		expect(machineStateOf({ ok: true })).toBe("fresh");
		expect(machineStateOf({ ok: true, stale: true })).toBe("held");
		expect(machineStateOf({ ok: false, stale: true })).toBe("unreachable");
	});

	it("parseMachines carries state and at, and derives the state from an older hub's ok / stale", () => {
		const machines = parseMachines({
			machines: [
				{ id: "a", name: "A", self: true, ok: true, state: "quiet", at: NOW - 3000 },
				{ id: "b", name: "B", ok: true, stale: true, staleSince: NOW - 50_000 },
				{ id: "c", name: "C", ok: false },
				{ id: "d", name: "D", ok: true, state: "connecting", stale: true },
			],
		});
		expect(machines?.map(m => [m.id, m.state, m.at])).toEqual([
			["a", "quiet", NOW - 3000],
			["b", "held", null],
			["c", "unreachable", null],
			["d", "connecting", null],
		]);
	});

	it("quiet and fresh show no cue; held says how old; unreachable names the machine; connecting says so", () => {
		const clock = { now: NOW, receivedAt: 5_000 };
		expect(machineCue("Mac", { ok: true, state: "fresh" }, clock)).toBeNull();
		expect(machineCue("Mac", { ok: true, state: "quiet", at: NOW - 9000 }, clock)).toBeNull();
		const held = machineCue("Mac", { ok: true, state: "held", at: NOW - 20_000 }, clock, 5_000);
		expect(held?.text).toBe("Mac: last update 20 s ago");
		expect(held?.tone).toBe("dim");
		const down = machineCue("Mac", { ok: false, state: "unreachable", at: NOW - 100_000 }, clock);
		expect(down?.tone).toBe("bad");
		expect(down?.text).toContain("Mac is unreachable since");
		expect(machineCue("Mac", { ok: true, state: "connecting" }, clock)?.text).toBe("Mac: connecting");
	});

	it("lists the worst cue first and leaves quiet machines out", () => {
		const cues = machineCues([
			{ name: "A", ok: true, state: "quiet" },
			{ name: "B", ok: true, state: "held", at: NOW - 30_000 },
			{ name: "C", ok: false, state: "unreachable" },
		]);
		expect(cues.map(c => c.state)).toEqual(["unreachable", "held"]);
	});

	it("ages come from the hub's clock plus the time since the payload arrived", () => {
		// The browser's own clock is 3 hours off: it must not matter.
		const skewedLocal = NOW + 3 * 3600_000;
		expect(serverAgeMs(NOW, NOW - 12_000, skewedLocal - 4000, skewedLocal)).toBe(16_000);
		expect(serverNow(NOW, skewedLocal - 4000, skewedLocal)).toBe(NOW + 4000);
		expect(serverNow(undefined, null, 77)).toBe(77);
		expect(ageText(12_000)).toBe("12 s");
		expect(ageText(180_000)).toBe("3 min");
	});

	it("rows of a held machine keep their real label and count; only an unreachable machine reads last known (D2)", () => {
		const row = { instanceId: "i", machine: "m", stale: true, busy: true };
		const held = [{ id: "m", name: "M", ok: true, state: "held" as const }];
		const down = [{ id: "m", name: "M", ok: false, state: "unreachable" as const }];
		expect(machineDown(row, held)).toBeNull();
		expect(machineHeld(row, held)).toBe(true);
		expect(sessionStatus(row, machineDown(row, held) !== null).label).toBe("Working");
		expect(machineDown(row, down)).not.toBeNull();
		expect(sessionStatus(row, machineDown(row, down) !== null).label).toBe("Last known");
		expect(countsLine([row], held)).toBe("1 working · 0 idle");
		expect(countsLine([row], down)).toBe("0 working · 0 idle · 1 last known");
		// A machine that is only quiet is not held.
		expect(machineHeld({ ...row, stale: false }, [{ id: "m", name: "M", ok: true, state: "quiet" }])).toBe(false);
	});

	it("the subtitle says nothing about a quiet machine, and counts held and unreachable ones", () => {
		const rows = [{ instanceId: "i", machine: "a", busy: false }];
		const m = (id: string, state: "fresh" | "quiet" | "held" | "unreachable" | "connecting") => ({
			id,
			name: id,
			ok: state !== "unreachable",
			state,
		});
		expect(sessionsSubtitle(rows, [m("a", "fresh"), m("b", "quiet")])).toBe(
			"0 working · 1 idle. Click a row for its controls.",
		);
		expect(sessionsSubtitle(rows, [m("a", "fresh"), m("b", "held"), m("c", "unreachable")])).toContain(
			"1 of 3 machines answered · 1 last known · 1 didn't",
		);
		expect(
			sessionsSubtitle(
				rows,
				[m("b", "held")].map(x => ({ ...x, at: NOW - 20_000 })),
				1,
				{ now: NOW, receivedAt: null },
			),
		).toContain("b: last update");
	});
});

describe("stale answers never win (D5)", () => {
	it("an older reply by the server's clock does not replace a newer cached one", async () => {
		const first = loadQuery("k", 0, async () => ({ now: NOW + 5000, v: "new" }));
		await first.promise;
		const second = loadQuery("k", 0, async () => ({ now: NOW, v: "old" }));
		const data = (await second.promise) as { v: string };
		expect(data.v).toBe("new");
		expect((cachedEntry("k")?.data as { v: string }).v).toBe("new");
	});

	it("a GET more than 60 s older is taken: the server's clock may have stepped back", async () => {
		await loadQuery("k2", 0, async () => ({ now: NOW + CLOCK_STEP_BACK_MS + 1, v: "future" })).promise;
		await loadQuery("k2", 0, async () => ({ now: NOW, v: "after-step-back" })).promise;
		expect((cachedEntry("k2")?.data as { v: string }).v).toBe("after-step-back");
	});

	it("payloads without a clock are always taken", async () => {
		expect(freshness({ items: [] })).toBeNull();
		await loadQuery("k3", 0, async () => ({ v: 1 })).promise;
		await loadQuery("k3", 0, async () => ({ v: 2 })).promise;
		expect((cachedEntry("k3")?.data as { v: number }).v).toBe(2);
	});

	it("an answered item holds 'sent' for its own id until the hold ends; another id is not held", () => {
		const key = answeredKey("ask", "mini", "sess-a", "ask-1");
		expect(isAnswered(key)).toBe(false);
		markAnswered(key, 1000);
		expect(isAnswered(key, 1000 + ANSWERED_HOLD_MS - 1)).toBe(true);
		expect(isAnswered(key, 1000 + ANSWERED_HOLD_MS)).toBe(false);
		expect(isAnswered(answeredKey("ask", "mini", "sess-a", "ask-2"), 1001)).toBe(false);
	});
});

describe("Session ended (D8)", () => {
	it("needs two payloads in a row without the session and five seconds", () => {
		let t = trackGone(NOT_GONE, false, 100, 1000);
		expect(isGone(t, 1000)).toBe(false);
		// The same payload read again is not a second one.
		t = trackGone(t, false, 100, 7000);
		expect(t.misses).toBe(1);
		expect(isGone(t, 7000)).toBe(false);
		t = trackGone(t, false, 105, 2000);
		expect(t.misses).toBe(GONE_AFTER_PAYLOADS);
		expect(isGone(t, 1000 + GONE_AFTER_MS - 1)).toBe(false);
		expect(isGone(t, 1000 + GONE_AFTER_MS)).toBe(true);
	});

	it("one payload that lists it again starts over", () => {
		let t = trackGone(NOT_GONE, false, 1, 0);
		t = trackGone(t, false, 2, 100);
		t = trackGone(t, true, 3, 200);
		expect(t).toEqual(NOT_GONE);
	});
});

describe("hooks", () => {
	it("useStickyPins keeps a pin for 6 s after the row stops needing you", async () => {
		type Row = { id: string; needs: boolean };
		let clock = 10_000;
		const seen: boolean[] = [];
		function Probe({ rows }: { rows: Row[] }) {
			const pinned = useStickyPins(
				rows,
				r => r.id,
				r => r.needs,
				STICKY_PIN_MS,
				() => clock,
			);
			seen.push(pinned(rows[0]));
			return null;
		}
		const h = mount();
		await h.render(<Probe rows={[{ id: "a", needs: true }]} />);
		expect(seen.at(-1)).toBe(true);
		clock += 1000;
		await h.render(<Probe rows={[{ id: "a", needs: false }]} />);
		expect(seen.at(-1)).toBe(true);
		clock += STICKY_PIN_MS - 100;
		await h.render(
			<Probe
				rows={[
					{ id: "a", needs: false },
					{ id: "b", needs: false },
				]}
			/>,
		);
		expect(seen.at(-1)).toBe(true);
		clock += 200;
		await h.render(<Probe rows={[{ id: "a", needs: false }]} />);
		expect(seen.at(-1)).toBe(false);
	});

	it("useKept holds the last value for its time, then lets go", async () => {
		const seen: (string | undefined)[] = [];
		function Probe({ value }: { value: string | undefined }) {
			seen.push(useKept(value, 80));
			return null;
		}
		const h = mount();
		await h.render(<Probe value="s" />);
		await h.render(<Probe value={undefined} />);
		expect(seen.at(-1)).toBe("s");
		await act(async () => {
			await Bun.sleep(160);
		});
		expect(seen.at(-1)).toBeUndefined();
	});
});

describe("quiet failures (D6)", () => {
	it("one failed refresh behind data on screen shows no error; the second in a row does", async () => {
		let calls = 0;
		const seen: { data: number | undefined; error: boolean; failures: number }[] = [];
		function Probe() {
			const result = useQuery(
				["gating-test"],
				async () => {
					calls++;
					if (calls === 1) return 1;
					throw new Error("offline");
				},
				{ pollMs: 25 },
			);
			seen.push({ data: result.data, error: result.error !== null, failures: result.failures });
			return null;
		}
		const h = mount();
		await h.render(<Probe />);
		const settleFor = () =>
			act(async () => {
				await Bun.sleep(40);
			});
		await settleFor();
		expect(seen.some(s => s.failures === 1 && s.data === 1 && !s.error)).toBe(true);
		await settleFor();
		await settleFor();
		const last = seen.at(-1)!;
		expect(last.failures).toBeGreaterThanOrEqual(2);
		expect(last.error).toBe(true);
		expect(last.data).toBe(1);
		// Never an error with a single failure.
		expect(seen.filter(s => s.failures < 2).every(s => !s.error)).toBe(true);
	});
});

describe("the live pill's grace (D6)", () => {
	it("a stream that just dropped still reads live for 10 s, then reconnecting or stale", () => {
		expect(machineStreamState(false, NOW - 4000, NOW, 0, NOW - 3000)).toEqual({ kind: "live" });
		expect(machineStreamState(false, null, NOW + LIVE_GRACE_MS, 0, NOW).kind).toBe("reconnecting");
		expect(machineStreamState(false, NOW - 20_000, NOW + LIVE_GRACE_MS, 0, NOW).kind).toBe("stale");
		// Refused again and again is not a blip.
		expect(machineStreamState(false, null, NOW + 1000, 2, NOW).kind).toBe("not-live");
	});
});

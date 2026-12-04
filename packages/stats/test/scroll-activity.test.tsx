import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import {
	createScrollActivity,
	MAX_HOLD_MS,
	type ScrollActivity,
	SETTLE_MS,
	useSettled,
} from "../src/client/ui/scroll-activity";
import { mount, unmount } from "./helpers/memory-dom";

/** A clock the test moves by hand: timers fire in order as `advance` passes them. */
function fakeClock() {
	let now = 1_000;
	let next = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		env: {
			now: () => now,
			setTimer: (fn: () => void, ms: number) => {
				const id = next++;
				timers.set(id, { at: now + ms, fn });
				return id;
			},
			clearTimer: (handle: unknown) => void timers.delete(handle as number),
		},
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

afterEach(async () => {
	await unmount();
});

describe("scroll activity (touch hold)", () => {
	it("a tap that does not scroll ends the hold 150 ms after touchend", () => {
		const clock = fakeClock();
		const activity = createScrollActivity(clock.env);
		activity.touchStart();
		expect(activity.isActive()).toBe(true);
		clock.advance(60);
		activity.touchEnd();
		clock.advance(SETTLE_MS - 1);
		expect(activity.isActive()).toBe(true);
		clock.advance(2);
		expect(activity.isActive()).toBe(false);
	});

	it("holds while the finger is down and while the scroll goes on, then 150 ms after the last of them", () => {
		const clock = fakeClock();
		const activity = createScrollActivity(clock.env);
		activity.touchStart();
		for (let i = 0; i < 6; i++) {
			clock.advance(100);
			activity.scroll();
		}
		expect(activity.isActive()).toBe(true);
		activity.touchEnd();
		// Momentum: scroll events keep coming after the finger lifts.
		clock.advance(100);
		activity.scroll();
		clock.advance(100);
		activity.scroll();
		clock.advance(SETTLE_MS - 10);
		expect(activity.isActive()).toBe(true);
		clock.advance(20);
		expect(activity.isActive()).toBe(false);
	});

	it("a wheel scroll holds until 150 ms after its last event", () => {
		const clock = fakeClock();
		const activity = createScrollActivity(clock.env);
		activity.wheel();
		clock.advance(100);
		activity.wheel();
		activity.scroll();
		clock.advance(SETTLE_MS - 10);
		expect(activity.isActive()).toBe(true);
		clock.advance(20);
		expect(activity.isActive()).toBe(false);
	});

	it("releases at the 2 s cap during a long scroll, and the same scroll does not hold again", () => {
		const clock = fakeClock();
		const activity = createScrollActivity(clock.env);
		const seen: boolean[] = [];
		activity.subscribe(() => seen.push(activity.isActive()));
		activity.touchStart();
		for (let elapsed = 0; elapsed < MAX_HOLD_MS - 100; elapsed += 100) {
			clock.advance(100);
			activity.scroll();
		}
		expect(activity.isActive()).toBe(true);
		clock.advance(150);
		expect(activity.isActive()).toBe(false);
		// The scroll (and wheel) carries on: updates are applied, not held again.
		for (let i = 0; i < 10; i++) {
			clock.advance(100);
			activity.wheel();
			activity.scroll();
			expect(activity.isActive()).toBe(false);
		}
		expect(seen).toEqual([true, false]);
		// Once the finger is up and it has been quiet for the settle time, the next gesture holds again.
		activity.touchEnd();
		clock.advance(SETTLE_MS + 10);
		activity.touchStart();
		expect(activity.isActive()).toBe(true);
	});
});

describe("useSettled", () => {
	function Probe({ value, store, log }: { value: string; store: ScrollActivity; log: string[] }) {
		log.push(useSettled(value, store));
		return null;
	}

	it("returns the previous value while a scroll is active, then the new one", async () => {
		const clock = fakeClock();
		const store = createScrollActivity(clock.env);
		const log: string[] = [];
		const h = mount();
		await h.render(<Probe value="a" store={store} log={log} />);
		await act(async () => store.touchStart());
		await h.render(<Probe value="b" store={store} log={log} />);
		expect(log.at(-1)).toBe("a");
		await h.render(<Probe value="c" store={store} log={log} />);
		expect(log.at(-1)).toBe("a");
		await act(async () => {
			store.touchEnd();
			clock.advance(SETTLE_MS + 5);
		});
		expect(log.at(-1)).toBe("c");
	});

	it("releases 150 ms after touchend for a tap that does not scroll", async () => {
		const clock = fakeClock();
		const store = createScrollActivity(clock.env);
		const log: string[] = [];
		const h = mount();
		await h.render(<Probe value="a" store={store} log={log} />);
		await act(async () => store.touchStart());
		await h.render(<Probe value="b" store={store} log={log} />);
		expect(log.at(-1)).toBe("a");
		await act(async () => {
			clock.advance(40);
			store.touchEnd();
			clock.advance(SETTLE_MS - 1);
		});
		expect(log.at(-1)).toBe("a");
		await act(async () => clock.advance(5));
		expect(log.at(-1)).toBe("b");
	});

	it("releases at the 2 s cap during a long scroll", async () => {
		const clock = fakeClock();
		const store = createScrollActivity(clock.env);
		const log: string[] = [];
		const h = mount();
		await h.render(<Probe value="a" store={store} log={log} />);
		await act(async () => store.touchStart());
		await h.render(<Probe value="b" store={store} log={log} />);
		await act(async () => {
			for (let t = 0; t < MAX_HOLD_MS - 100; t += 100) {
				clock.advance(100);
				store.scroll();
			}
		});
		expect(log.at(-1)).toBe("a");
		await act(async () => clock.advance(200));
		expect(log.at(-1)).toBe("b");
	});
});

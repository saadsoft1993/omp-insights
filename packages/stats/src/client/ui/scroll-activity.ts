/**
 * Touch hold: while a finger or wheel is scrolling the page, data updates wait, so rows never shift under a
 * momentum scroll (a `scrollBy` correction during momentum cancels it on iOS).
 *
 * Active from `touchstart` or `wheel`. It ends 150 ms after both of: the last `touchend`/`touchcancel` (touch only)
 * and the last `scroll`. So a tap that does not scroll ends the hold 150 ms after `touchend`. It is capped at 2 s from
 * activation: after that, updates apply even if the scroll goes on, and the same gesture does not hold again.
 */
import { useRef, useSyncExternalStore } from "react";

export const SETTLE_MS = 150;
export const MAX_HOLD_MS = 2000;

export interface ScrollActivityEnv {
	now: () => number;
	setTimer: (fn: () => void, ms: number) => unknown;
	clearTimer: (handle: unknown) => void;
}

export interface ScrollActivity {
	isActive: () => boolean;
	subscribe: (listener: () => void) => () => void;
	touchStart: () => void;
	touchEnd: () => void;
	wheel: () => void;
	scroll: () => void;
	/** Listen on `target` (the window by default); returns the stop function. */
	attach: (target: Pick<EventTarget, "addEventListener" | "removeEventListener">) => () => void;
}

const realEnv: ScrollActivityEnv = {
	now: () => Date.now(),
	setTimer: (fn, ms) => setTimeout(fn, ms),
	clearTimer: handle => clearTimeout(handle as number),
};

export function createScrollActivity(env: ScrollActivityEnv = realEnv): ScrollActivity {
	let active = false;
	/** The cap fired during this gesture: wheel and touch events of it do not hold again. */
	let capped = false;
	let touching = false;
	let lastTouchEnd = Number.NEGATIVE_INFINITY;
	let lastScroll = Number.NEGATIVE_INFINITY;
	let lastWheel = Number.NEGATIVE_INFINITY;
	let timer: unknown = null;
	let capTimer: unknown = null;
	const listeners = new Set<() => void>();

	const emit = () => {
		for (const listener of listeners) listener();
	};
	const clearTimers = () => {
		if (timer !== null) env.clearTimer(timer);
		if (capTimer !== null) env.clearTimer(capTimer);
		timer = null;
		capTimer = null;
	};
	const release = () => {
		clearTimers();
		if (!active) return;
		active = false;
		emit();
	};
	/** The newest of the events that keep the hold (or the cap block) going. */
	const quietSince = () => Math.max(touching ? Number.POSITIVE_INFINITY : lastTouchEnd, lastScroll, lastWheel);
	const check = () => {
		timer = null;
		const wait = quietSince() + SETTLE_MS - env.now();
		if (wait > 0) {
			timer = env.setTimer(check, Number.isFinite(wait) ? wait : SETTLE_MS);
			return;
		}
		capped = false;
		release();
	};
	const arm = () => {
		if (timer !== null) env.clearTimer(timer);
		timer = env.setTimer(check, SETTLE_MS);
	};
	const activate = () => {
		if (capped) {
			arm();
			return;
		}
		if (!active) {
			active = true;
			capTimer = env.setTimer(() => {
				capTimer = null;
				capped = true;
				if (active) {
					active = false;
					emit();
				}
				// The block on re-holding ends once the gesture has been quiet for the settle time.
				arm();
			}, MAX_HOLD_MS);
			emit();
		}
		arm();
	};

	const api: ScrollActivity = {
		isActive: () => active,
		subscribe: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		touchStart: () => {
			touching = true;
			activate();
		},
		touchEnd: () => {
			touching = false;
			lastTouchEnd = env.now();
			if (active || capped) arm();
		},
		wheel: () => {
			lastWheel = env.now();
			activate();
		},
		scroll: () => {
			lastScroll = env.now();
			if (active || capped) arm();
		},
		attach: target => {
			const touchStart = () => api.touchStart();
			const touchEnd = () => api.touchEnd();
			const wheel = () => api.wheel();
			const scroll = () => api.scroll();
			const opts = { passive: true, capture: true } as const;
			target.addEventListener("touchstart", touchStart, opts);
			target.addEventListener("touchend", touchEnd, opts);
			target.addEventListener("touchcancel", touchEnd, opts);
			target.addEventListener("wheel", wheel, opts);
			target.addEventListener("scroll", scroll, opts);
			return () => {
				target.removeEventListener("touchstart", touchStart, opts);
				target.removeEventListener("touchend", touchEnd, opts);
				target.removeEventListener("touchcancel", touchEnd, opts);
				target.removeEventListener("wheel", wheel, opts);
				target.removeEventListener("scroll", scroll, opts);
			};
		},
	};
	return api;
}

/** The page's one store; started by {@link startScrollActivity} (the shell) and read by {@link useSettled}. */
export const scrollActivity = createScrollActivity();

let attached: (() => void) | null = null;
export function startScrollActivity(target: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window) {
	attached?.();
	const stop = scrollActivity.attach(target);
	attached = () => {
		stop();
		attached = null;
	};
	return attached;
}

/**
 * `value`, held at its previous value while the page is being scrolled, then the newest one once the scroll settles.
 * Used on lists that reorder or grow (Sessions, Inbox, Machines, the session drawer).
 */
export function useSettled<T>(value: T, store: ScrollActivity = scrollActivity): T {
	const active = useSyncExternalStore(store.subscribe, store.isActive, store.isActive);
	const held = useRef(value);
	if (!active) held.current = value;
	return held.current;
}

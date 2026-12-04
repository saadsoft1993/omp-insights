/**
 * Keeps the first visible row where it is while the content around it changes (G3: no jumps).
 *
 * One {@link ScrollAnchor} per scroll container (the window, a drawer body). It remembers the first element marked
 * `data-anchor` below the sticky header (or the focused input) and its top, on every scroll (rAF-throttled) and after
 * each correction. A ResizeObserver and a MutationObserver on the content notice a re-pin, a panel mounting, a child
 * growing or a column re-wrapping, and move the scroll position by exactly how far the anchor moved. Within
 * {@link TOP_ZONE_PX} of the top nothing is corrected: new needs-you rows then push the content down so a new
 * question is seen.
 *
 * Mode: the dashboard runs the fallback in every browser, with `overflow-anchor: none` on its containers so the
 * browser's own anchoring and this one never both correct ({@link scrollAnchorMode}). `localStorage["omp.scroll-anchor"] = "native"`
 * switches to "native where supported, this one only where it is missing" for the live probe.
 */
import { type RefObject, useEffect } from "react";

/** Within this distance of the top there is no correction. */
export const TOP_ZONE_PX = 8;
/** An anchor that moved by less than this is not corrected. */
const MOVE_EPSILON_PX = 0.5;
/** Candidates kept: if the first is removed, the next still tells how far the content moved. */
const CANDIDATES = 3;

/** How a container scrolls, and where its top visible edge is: the window, an element, or a test double. */
export interface Scroller {
	scrollTop: () => number;
	scrollBy: (dy: number) => void;
	/** The viewport y below which an element counts as visible (under the sticky header). */
	visibleTop: () => number;
	/** The furthest scroll position the content allows now; absent: unknown (no clamp is assumed). */
	maxScroll?: () => number;
}

interface AnchorRecord {
	el: Element;
	/** `getBoundingClientRect().top` when recorded. */
	top: number;
	/** The container's scroll position when recorded. */
	scrolled: number;
}

export interface ScrollAnchorOptions {
	scroller: Scroller;
	/** Observed for changes; the `data-anchor` elements and the focused input are searched inside it. */
	content: HTMLElement;
	/** Elements that must not be the anchor (they scroll in another container). */
	skip?: (el: Element) => boolean;
}

function isEditable(el: Element | null): el is HTMLElement {
	if (!el) return false;
	const tag = el.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable === true;
}

function hasBox(rect: DOMRect): boolean {
	return rect.width > 0 || rect.height > 0;
}

export class ScrollAnchor {
	#scroller: Scroller;
	#content: HTMLElement;
	#skip: ((el: Element) => boolean) | undefined;
	#records: AnchorRecord[] = [];
	#raf = 0;
	#resize: ResizeObserver | null = null;
	#mutation: MutationObserver | null = null;
	#observed = new Set<Element>();
	#stopScroll: (() => void) | null = null;

	constructor(options: ScrollAnchorOptions) {
		this.#scroller = options.scroller;
		this.#content = options.content;
		this.#skip = options.skip;
	}

	/** Remember the anchor now. */
	record(): void {
		const scrolled = this.#scroller.scrollTop();
		const focused = document.activeElement;
		if (isEditable(focused) && this.#content.contains(focused) && !this.#skip?.(focused)) {
			this.#records = [{ el: focused, top: focused.getBoundingClientRect().top, scrolled }];
			return;
		}
		const limit = this.#scroller.visibleTop();
		const records: AnchorRecord[] = [];
		for (const el of this.#content.querySelectorAll("[data-anchor]")) {
			if (this.#skip?.(el)) continue;
			const rect = el.getBoundingClientRect();
			if (!hasBox(rect) || rect.top < limit - MOVE_EPSILON_PX) continue;
			records.push({ el, top: rect.top, scrolled });
			if (records.length >= CANDIDATES) break;
		}
		this.#records = records;
	}

	/**
	 * Move the scroll position by how far the anchor moved since it was recorded (allowing for the user's own scroll in
	 * between), then record again. Returns the correction in px (0: none).
	 */
	check(): number {
		const scrolled = this.#scroller.scrollTop();
		if (scrolled <= TOP_ZONE_PX) {
			this.record();
			return 0;
		}
		let applied = 0;
		for (const record of this.#records) {
			if (!record.el.isConnected) continue;
			// The recorded position is past the new end of the content: the browser clamped it when the content got
			// shorter. Only that part of the move (recorded - max) was not the user's; any scroll beyond the clamp
			// still is, and is allowed for as before. Reading the whole difference as the user's would pull the view
			// to the top; reading all of it as a clamp would undo the user's scroll.
			const max = this.#scroller.maxScroll?.();
			const base =
				max !== undefined && record.scrolled > max + MOVE_EPSILON_PX
					? Math.min(record.scrolled, max)
					: record.scrolled;
			const expected = record.top - (scrolled - base);
			const delta = record.el.getBoundingClientRect().top - expected;
			if (Math.abs(delta) > MOVE_EPSILON_PX) {
				this.#scroller.scrollBy(delta);
				applied = delta;
			}
			break;
		}
		this.record();
		return applied;
	}

	/** Start watching; `stop()` undoes everything. */
	start(scrollTarget: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window): void {
		this.stop();
		this.record();
		const onScroll = () => {
			if (this.#raf) return;
			this.#raf = requestAnimationFrame(() => {
				this.#raf = 0;
				this.record();
			});
		};
		scrollTarget.addEventListener("scroll", onScroll, { passive: true });
		this.#stopScroll = () => scrollTarget.removeEventListener("scroll", onScroll);
		if (typeof ResizeObserver !== "undefined") {
			this.#resize = new ResizeObserver(() => this.check());
			this.#syncObserved();
		}
		if (typeof MutationObserver !== "undefined") {
			this.#mutation = new MutationObserver(() => {
				this.#syncObserved();
				this.check();
			});
			this.#mutation.observe(this.#content, {
				childList: true,
				subtree: true,
				characterData: true,
				attributes: true,
				attributeFilter: ["class", "style", "hidden", "open", "data-pinned", "data-stale"],
			});
		}
	}

	/** The content and its direct children are watched: a scroll container's own box does not change when a child grows. */
	#syncObserved(): void {
		const resize = this.#resize;
		if (!resize) return;
		const wanted = new Set<Element>([this.#content, ...Array.from(this.#content.children)]);
		for (const el of this.#observed)
			if (!wanted.has(el)) {
				resize.unobserve(el);
				this.#observed.delete(el);
			}
		for (const el of wanted)
			if (!this.#observed.has(el)) {
				resize.observe(el);
				this.#observed.add(el);
			}
	}

	stop(): void {
		this.#stopScroll?.();
		this.#stopScroll = null;
		if (this.#raf) cancelAnimationFrame(this.#raf);
		this.#raf = 0;
		this.#resize?.disconnect();
		this.#mutation?.disconnect();
		this.#resize = null;
		this.#mutation = null;
		this.#observed.clear();
		this.#records = [];
	}
}

// -- Mode ------------------------------------------------------------------------------------------------------------

/** `always`: run in every browser (native anchoring off on the containers). `fallback`: only where the browser has none. */
export type ScrollAnchorMode = "always" | "fallback";

/**
 * Decided by the live probe "a question opens on a row below the viewport" (plan §8.4). Without the probe's result the
 * safe choice is `always`: native anchoring drops its anchor when React re-inserts the rows above a newly pinned one.
 */
export const DEFAULT_SCROLL_ANCHOR_MODE: ScrollAnchorMode = "always";
export const SCROLL_ANCHOR_STORAGE_KEY = "omp.scroll-anchor";

/** The runtime choice: the stored override (`native` means `fallback`), else the default. */
export function scrollAnchorMode(): ScrollAnchorMode {
	try {
		const stored = globalThis.localStorage?.getItem(SCROLL_ANCHOR_STORAGE_KEY);
		if (stored === "native" || stored === "fallback") return "fallback";
		if (stored === "always") return "always";
	} catch {
		// No storage: the default applies.
	}
	return DEFAULT_SCROLL_ANCHOR_MODE;
}

export function nativeAnchoringSupported(): boolean {
	return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("overflow-anchor", "auto");
}

/** Whether the JS anchor runs: always in `always` mode, otherwise only where the browser has no native anchoring. */
export function shouldRunScrollAnchor(
	mode: ScrollAnchorMode = scrollAnchorMode(),
	nativeSupported: boolean = nativeAnchoringSupported(),
): boolean {
	return mode === "always" || !nativeSupported;
}

// -- Containers ------------------------------------------------------------------------------------------------------

/** The bottom edge of the top bar and of a stuck table header: elements under it are hidden. */
function stickyBottom(): number {
	const bar = document.querySelector(".topbar");
	let y = bar ? bar.getBoundingClientRect().bottom : 0;
	for (const th of document.querySelectorAll(".table--std thead th")) {
		const rect = th.getBoundingClientRect();
		if (rect.height > 0 && rect.top <= y + 1 && rect.bottom > y) y = rect.bottom;
	}
	return y;
}

export function windowScroller(): Scroller {
	return {
		scrollTop: () => window.scrollY,
		scrollBy: dy => window.scrollBy(0, dy),
		visibleTop: stickyBottom,
		maxScroll: () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
	};
}

export function elementScroller(el: HTMLElement): Scroller {
	return {
		scrollTop: () => el.scrollTop,
		scrollBy: dy => {
			el.scrollTop += dy;
		},
		visibleTop: () => el.getBoundingClientRect().top,
		maxScroll: () => Math.max(0, el.scrollHeight - el.clientHeight),
	};
}

function setOverflowAnchor(el: HTMLElement, none: boolean): () => void {
	const before = el.style.overflowAnchor;
	if (none) el.style.overflowAnchor = "none";
	return () => {
		el.style.overflowAnchor = before;
	};
}

/** The page's anchor: the window scrolls; mount once (the shell). */
export function useWindowScrollAnchor(): void {
	useEffect(() => {
		if (!shouldRunScrollAnchor()) return;
		const restore = [document.documentElement, document.body].map(el => setOverflowAnchor(el, true));
		const anchor = new ScrollAnchor({
			scroller: windowScroller(),
			content: document.body,
			// A drawer is its own scroll container, with its own anchor.
			skip: el => el.closest(".drawer") !== null,
		});
		anchor.start();
		return () => {
			anchor.stop();
			for (const undo of restore) undo();
		};
	}, []);
}

/** A scrolling element's anchor (the drawer body). `ref` must be attached while `enabled`. */
export function useElementScrollAnchor(ref: RefObject<HTMLElement | null>, enabled = true): void {
	useEffect(() => {
		const el = ref.current;
		if (!enabled || !el || !shouldRunScrollAnchor()) return;
		const restore = setOverflowAnchor(el, true);
		const anchor = new ScrollAnchor({ scroller: elementScroller(el), content: el });
		anchor.start(el);
		return () => {
			anchor.stop();
			restore();
		};
	}, [ref, enabled]);
}

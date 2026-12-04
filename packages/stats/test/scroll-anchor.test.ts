import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	nativeAnchoringSupported,
	SCROLL_ANCHOR_STORAGE_KEY,
	elementScroller,
	ScrollAnchor,
	type Scroller,
	scrollAnchorMode,
	shouldRunScrollAnchor,
	TOP_ZONE_PX,
	windowScroller,
} from "../src/client/ui/scroll-anchor";

/**
 * A page of rows with document positions: an element's viewport top is its `y` minus the scroll position, so a test
 * changes the layout (`insertAbove`, `grow`, `move`) and calls `check()` where the observers would.
 */
class FakeEl {
	connected = true;
	tagName = "TR";
	isContentEditable = false;
	constructor(
		readonly id: string,
		public y: number,
		public height = 40,
		private readonly page: FakePage,
	) {}
	get isConnected(): boolean {
		return this.connected;
	}
	getBoundingClientRect(): DOMRect {
		const top = this.y - this.page.scrollY;
		return { top, bottom: top + this.height, width: 100, height: this.height } as DOMRect;
	}
}

class FakePage {
	scrollY = 0;
	/** Document and viewport heights: with a document height, scrolling is clamped like a browser's. */
	docHeight: number | null = null;
	viewport = 300;
	/** Viewport y under the sticky header. */
	visibleTop = 0;
	els: FakeEl[] = [];
	corrections: number[] = [];

	row(id: string, y: number, height = 40): FakeEl {
		const el = new FakeEl(id, y, height, this);
		this.els.push(el);
		return el;
	}
	/** A block of `height` px appears above `y`: everything at or below it shifts down. */
	insertAbove(y: number, height: number): void {
		for (const el of this.els) if (el.y >= y) el.y += height;
	}
	maxScroll(): number {
		return this.docHeight === null ? Number.POSITIVE_INFINITY : Math.max(0, this.docHeight - this.viewport);
	}
	/** Content above `y` shrinks by `height`; the browser clamps the scroll position to the new end at once. */
	shrinkAbove(y: number, height: number): void {
		for (const el of this.els) if (el.y >= y) el.y -= height;
		if (this.docHeight !== null) {
			this.docHeight -= height;
			this.scrollY = Math.min(this.scrollY, this.maxScroll());
		}
	}
	remove(el: FakeEl): void {
		el.connected = false;
		this.els = this.els.filter(item => item !== el);
	}
	scroller(): Scroller {
		return {
			scrollTop: () => this.scrollY,
			scrollBy: dy => {
				this.scrollY = Math.min(this.maxScroll(), Math.max(0, this.scrollY + dy));
				this.corrections.push(dy);
			},
			visibleTop: () => this.visibleTop,
			maxScroll: () => this.maxScroll(),
		};
	}
	content(): HTMLElement {
		const page = this;
		return {
			querySelectorAll: () => [...page.els].sort((a, b) => a.y - b.y),
			contains: () => true,
			children: [],
		} as unknown as HTMLElement;
	}
	anchor(): ScrollAnchor {
		return new ScrollAnchor({ scroller: this.scroller(), content: this.content() });
	}
}

const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
let active: unknown = null;
beforeEach(() => {
	active = null;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		get: () => ({ activeElement: active }),
	});
});
afterEach(() => {
	if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
	else Reflect.deleteProperty(globalThis, "document");
});

function scrolledPage(): { page: FakePage; rows: FakeEl[] } {
	const page = new FakePage();
	const rows = [0, 1, 2, 3, 4, 5, 6, 7].map(i => page.row(`r${i}`, 400 + i * 40));
	page.scrollY = 420; // r1 is the first row at or under the top
	return { page, rows };
}

describe("ScrollAnchor (mocked rects)", () => {
	it("a re-pin above: a row that moves to the top pushes the anchor down, and the view follows", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[2].getBoundingClientRect().top;
		// The row below the viewport is pinned to the top of the list: everything above it shifts by its height.
		page.insertAbove(400, 60);
		expect(rows[2].getBoundingClientRect().top).not.toBe(before);
		anchor.check();
		expect(Math.abs(rows[2].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a panel mounting above the anchor", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[1].getBoundingClientRect().top;
		page.insertAbove(400, 210); // the waiting panel under the first row
		anchor.check();
		expect(Math.abs(rows[1].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a child growing after mount (a row above grows)", () => {
		const { page, rows } = scrolledPage();
		const above = page.row("above", 200, 40);
		const anchor = page.anchor();
		anchor.record();
		const before = rows[1].getBoundingClientRect().top;
		// The row above the anchor loads its detail and grows by 120.
		above.height += 120;
		for (const el of page.els) if (el.y > above.y) el.y += 120;
		anchor.check();
		expect(Math.abs(rows[1].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a column re-wrap above (rows get taller)", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[1].getBoundingClientRect().top;
		rows[0].height += 18;
		for (const el of page.els) if (el.y > rows[0].y) el.y += 18;
		anchor.check();
		expect(Math.abs(rows[1].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a row inserted above, and a row removed above", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[1].getBoundingClientRect().top;
		page.insertAbove(400, 40);
		anchor.check();
		expect(Math.abs(rows[1].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
		page.remove(rows[0]);
		for (const el of page.els) el.y -= 40;
		anchor.check();
		expect(Math.abs(rows[1].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a change below the anchor corrects nothing", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		page.insertAbove(rows[5].y, 300);
		expect(anchor.check()).toBe(0);
		expect(page.corrections).toEqual([]);
	});

	it("the user's own scroll between two checks is not undone", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const top = rows[1].getBoundingClientRect().top;
		page.scrollY += 25; // the finger moved; the scroll event has not been recorded yet
		page.insertAbove(400, 60);
		anchor.check();
		// Net: 25 px scrolled by the user plus the 60 px the content moved: the row sits 25 px higher, as the user left it.
		expect(rows[1].getBoundingClientRect().top).toBeCloseTo(top - 25, 0);
	});

	it("keeps the view still when the first candidate is removed (the next one tells how far things moved)", () => {
		const { page, rows } = scrolledPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[2].getBoundingClientRect().top;
		page.remove(rows[1]);
		for (const el of page.els) if (el.y > rows[1].y) el.y -= 40;
		page.insertAbove(400, 25);
		anchor.check();
		expect(Math.abs(rows[2].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it("a focused input is the anchor, wherever it is", () => {
		const { page, rows } = scrolledPage();
		const input = page.row("input", 560, 30);
		input.tagName = "INPUT";
		active = input;
		const anchor = page.anchor();
		anchor.record();
		const before = input.getBoundingClientRect().top;
		page.insertAbove(rows[3].y, 80);
		anchor.check();
		expect(Math.abs(input.getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});

	it(`makes no correction within ${TOP_ZONE_PX} px of the top: new rows push the content down`, () => {
		const page = new FakePage();
		const rows = [0, 1, 2].map(i => page.row(`r${i}`, 100 + i * 40));
		page.scrollY = TOP_ZONE_PX;
		const anchor = page.anchor();
		anchor.record();
		page.insertAbove(100, 60);
		expect(anchor.check()).toBe(0);
		expect(page.scrollY).toBe(TOP_ZONE_PX);
		expect(rows[0].y).toBe(160);
		page.scrollY = TOP_ZONE_PX + 1;
		anchor.record();
		page.insertAbove(100, 60);
		expect(anchor.check()).toBe(60);
	});

	it("starts below the sticky header: rows under it are not the anchor", () => {
		const { page, rows } = scrolledPage();
		page.visibleTop = 80; // the header covers the top 80 px: r1 (top 0) and r2 (top 40) are hidden under it
		const anchor = page.anchor();
		anchor.record();
		const before = rows[3].getBoundingClientRect().top; // 400+120-420 = 100: the first row below the header
		expect(before).toBeGreaterThanOrEqual(80);
		page.insertAbove(rows[3].y, 50);
		anchor.check();
		expect(Math.abs(rows[3].getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
	});
});

describe("content shrinking below the scroll position", () => {
	/** The live case: a 300 px viewport at 843 of a 1143 px page; a 510 px block above the anchor closes (page 633). */
	function shrinkingPage() {
		const page = new FakePage();
		page.docHeight = 1143;
		page.viewport = 300;
		const filler = page.row("filler", 0, 510);
		const rows = [0, 1, 2, 3].map(i => page.row(`r${i}`, 1030 + i * 40));
		page.scrollY = 843;
		return { page, filler, rows };
	}

	it("the browser's clamp is not the user's scroll: the view stays at the end, not at the top", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		const before = rows[0].getBoundingClientRect().top;
		page.remove(filler);
		page.shrinkAbove(0, 510);
		expect(page.scrollY).toBe(333);
		// The anchor row is exactly where it was, so there is nothing to correct.
		expect(rows[0].getBoundingClientRect().top).toBe(before);
		expect(anchor.check()).toBe(0);
		expect(page.scrollY).toBe(333);
		expect(page.corrections).toEqual([]);
	});

	it("with the anchor row itself removed too, the next anchor keeps its exact place", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		const next = rows[1].getBoundingClientRect().top;
		expect(next).toBe(227);
		// The block above and the first anchor row go together: 550 px in all, so the page is 593 and ends at 293.
		page.remove(filler);
		page.remove(rows[0]);
		page.shrinkAbove(0, 550);
		expect(page.scrollY).toBe(293);
		expect(rows[1].getBoundingClientRect().top).toBe(227);
		expect(anchor.check()).toBe(0);
		expect(page.corrections).toEqual([]);
		expect(page.scrollY).toBe(293);
	});

	it("only the clamp is forgiven: a user scroll up in the same window is kept (843 -> 333 -> 293)", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		page.remove(filler);
		page.shrinkAbove(0, 510);
		page.scrollY -= 40;
		expect(page.scrollY).toBe(293);
		expect(anchor.check()).toBe(0);
		expect(page.scrollY).toBe(293);
		expect(rows[0].getBoundingClientRect().top).toBe(227);
	});

	it("... and a user scroll down after the end moved out again (clamped, then the content grows, then the user scrolls)", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		page.remove(filler);
		page.shrinkAbove(0, 510);
		expect(anchor.check()).toBe(0); // the observer fires for the shrink: the clamp is settled
		page.docHeight! += 60; // content below the anchor grows: the end is now 393
		page.scrollY = 383; // the user scrolled down 50
		expect(anchor.check()).toBe(0);
		expect(page.scrollY).toBe(383);
		expect(rows[0].getBoundingClientRect().top).toBe(137);
	});

	it("after the clamp it still corrects what it can: a row grows above the anchor in the next layout", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		page.remove(filler);
		page.shrinkAbove(0, 510);
		expect(anchor.check()).toBe(0);
		page.docHeight! += 30;
		page.insertAbove(rows[0].y, 30);
		expect(rows[0].getBoundingClientRect().top).toBe(217);
		expect(anchor.check()).toBe(30);
		expect(page.scrollY).toBe(363);
		expect(rows[0].getBoundingClientRect().top).toBe(187);
	});

	it("a shrink and growth in one layout: the clamp lands on the combined end and nothing is corrected", () => {
		const { page, filler, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		page.remove(filler);
		for (const el of page.els) el.y -= 480; // 510 px gone above, 30 px added above the anchor row
		page.docHeight = 663;
		page.scrollY = Math.min(page.scrollY, page.maxScroll());
		expect(page.scrollY).toBe(363);
		expect(rows[0].getBoundingClientRect().top).toBe(187);
		expect(anchor.check()).toBe(0);
		expect(page.corrections).toEqual([]);
	});

	it("a user scroll up that has not been recorded yet is still allowed for when nothing was clamped", () => {
		const { page, rows } = shrinkingPage();
		const anchor = page.anchor();
		anchor.record();
		page.scrollY -= 40; // the user's own scroll, not yet recorded
		expect(anchor.check()).toBe(0);
		expect(rows[0].getBoundingClientRect().top).toBe(227);
	});
});

describe("scroller adapters", () => {
	const restore: (() => void)[] = [];
	afterEach(() => {
		for (const undo of restore.splice(0)) undo();
	});
	function define(name: string, value: unknown) {
		const before = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
		restore.push(() => {
			if (before) Object.defineProperty(globalThis, name, before);
			else Reflect.deleteProperty(globalThis, name);
		});
	}

	it("windowScroller: the end is the document height minus the viewport, never below 0", () => {
		const scrolls: number[] = [];
		define("window", { scrollY: 120, innerHeight: 300, scrollBy: (_x: number, y: number) => void scrolls.push(y) });
		define("document", {
			documentElement: { scrollHeight: 633 },
			querySelector: () => null,
			querySelectorAll: () => [],
		});
		const scroller = windowScroller();
		expect(scroller.maxScroll?.()).toBe(333);
		expect(scroller.scrollTop()).toBe(120);
		scroller.scrollBy(-7);
		expect(scrolls).toEqual([-7]);
		(globalThis.document as unknown as { documentElement: { scrollHeight: number } }).documentElement.scrollHeight =
			200;
		expect(scroller.maxScroll?.()).toBe(0);
	});

	it("elementScroller: the end is the element's scroll height minus its client height", () => {
		const el = { scrollTop: 50, scrollHeight: 900, clientHeight: 400, getBoundingClientRect: () => ({ top: 64 }) };
		const scroller = elementScroller(el as unknown as HTMLElement);
		expect(scroller.maxScroll?.()).toBe(500);
		scroller.scrollBy(25);
		expect(el.scrollTop).toBe(75);
		expect(scroller.visibleTop()).toBe(64);
		el.scrollHeight = 300;
		expect(scroller.maxScroll?.()).toBe(0);
	});
});

describe("mode", () => {
	it("runs in every browser by default, and only where native anchoring is missing in fallback mode", () => {
		expect(shouldRunScrollAnchor("always", true)).toBe(true);
		expect(shouldRunScrollAnchor("always", false)).toBe(true);
		expect(shouldRunScrollAnchor("fallback", true)).toBe(false);
		expect(shouldRunScrollAnchor("fallback", false)).toBe(true);
	});

	it("the stored choice switches the mode at runtime", () => {
		const store = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: (k: string) => store.get(k) ?? null },
		});
		try {
			expect(scrollAnchorMode()).toBe("always");
			store.set(SCROLL_ANCHOR_STORAGE_KEY, "native");
			expect(scrollAnchorMode()).toBe("fallback");
			store.set(SCROLL_ANCHOR_STORAGE_KEY, "always");
			expect(scrollAnchorMode()).toBe("always");
		} finally {
			Reflect.deleteProperty(globalThis, "localStorage");
		}
	});

	it("detects native support from CSS.supports", () => {
		Object.defineProperty(globalThis, "CSS", { configurable: true, value: { supports: () => false } });
		try {
			expect(nativeAnchoringSupported()).toBe(false);
			Object.defineProperty(globalThis, "CSS", { configurable: true, value: { supports: () => true } });
			expect(nativeAnchoringSupported()).toBe(true);
		} finally {
			Reflect.deleteProperty(globalThis, "CSS");
		}
	});
});

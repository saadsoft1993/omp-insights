import { expect, test } from "bun:test";
import { NAV, NAV_ITEMS, parsePinned, pinnedLayout } from "../src/client/app/nav";

test("parsePinned keeps known ids once, in order", () => {
	expect(parsePinned(["live", "bogus", "live", 3, "sessions"])).toEqual(["live", "sessions"]);
	expect(parsePinned(null)).toEqual([]);
});

test("pinnedLayout is NAV itself when nothing is pinned", () => {
	expect(pinnedLayout([])).toBe(NAV);
});

test("pinnedLayout moves pinned pages into a leading group in pin order", () => {
	const layout = pinnedLayout(["live", "sessions"]);
	expect(layout[0].heading).toBe("Pinned");
	expect(layout[0].items.map(item => item.id)).toEqual(["live", "sessions"]);
	expect(layout.find(group => group.heading === "Usage")?.items.some(item => item.id === "live")).toBe(false);
	expect(layout.find(group => group.heading === "Control")?.items.some(item => item.id === "sessions")).toBe(false);
	const ids = layout.flatMap(group => group.items.map(item => item.id));
	expect([...ids].sort()).toEqual(NAV_ITEMS.map(item => item.id).sort());
});

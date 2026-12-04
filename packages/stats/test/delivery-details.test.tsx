import { afterEach, expect, test, vi } from "bun:test";
import { act } from "react";
import { clearQueryCache } from "../src/client/data/query-store";
import { resetPairingForTests } from "../src/client/data/pairing";
import { setSavedReportStoreForTests } from "../src/client/data/saved-reports";
import DeliveryRoute from "../src/client/routes/delivery";
import fixture from "./fixtures/delivery/data.json";
import { click, mount, settle, unmount } from "./helpers/memory-dom";

const detail = (first: string) => ({
	"0": {
		reviews: 0,
		unmerged: [],
		unmerged_total: 0,
		open_mrs: [],
		closed_mrs: [],
		first,
		last: "2026-04-30",
		emails: [],
	},
});
const props = {
	active: true,
	sub: null,
	params: { from: "2026-01-01", to: "2026-04-30" },
	setParams: () => {},
	setSub: () => {},
	setControl: () => {},
};
const text = (el: Element) => el.textContent ?? "";
const intervals: (() => void)[] = [];

afterEach(async () => {
	await unmount();
	clearQueryCache();
	resetPairingForTests();
	setSavedReportStoreForTests(null);
});

test("details from the previous report generation are never shown, even while the new ones load or fail", async () => {
	setSavedReportStoreForTests(null);
	let mtime = 1;
	let report: unknown = fixture;
	let detailCalls = 0;
	let release: ((res: Response) => void) | null = null;
	const real = globalThis.setInterval;
	intervals.length = 0;
	vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
		if (ms === 60000) intervals.push(fn);
		return real(fn, ms);
	}) as typeof setInterval);
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith("/api/hub/reports"))
			return Response.json({ reports: [{ id: "delivery", mtime, parts: ["details"], pdf: false }] });
		if (url.endsWith("/api/hub/reports/delivery/details")) {
			return ++detailCalls === 1 ? Response.json(detail("OLDFIRST")) : new Promise<Response>(r => (release = r));
		}
		if (url.endsWith("/api/hub/reports/delivery")) return Response.json(report);
		return new Response("{}", { status: 404 });
	}) as typeof fetch);
	const h = mount();
	await h.render(<DeliveryRoute {...props} />);
	await settle(60);
	const body = h.container.ownerDocument.body;
	const link = Array.from(h.container.querySelectorAll("button.delivery-link")).find(b =>
		text(b).includes("Person A"),
	);
	await click(link);
	await settle(60);
	expect(text(body)).toContain("OLDFIRST");
	// A new report arrives with the roster reordered; its details are still pending.
	const people = [...(fixture as { people: unknown[] }).people].reverse();
	report = { ...(fixture as object), people };
	mtime = 2;
	await act(async () => {
		for (const fn of intervals) fn();
	});
	await settle(80);
	expect(detailCalls).toBe(2);
	expect(text(body)).not.toContain("OLDFIRST");
	// The new details fail: still no old details, and the error shows.
	await act(async () => {
		release?.(new Response("boom", { status: 500 }));
	});
	await settle(60);
	expect(text(body)).not.toContain("OLDFIRST");
	expect(text(body)).toContain("Try again");
});

import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { act } from "react";
import { forgetSavedReport, saveReport } from "../src/client/data/saved-reports";
import { clearQueryCache } from "../src/client/data/query-store";
import { markUnpaired, resetPairingForTests } from "../src/client/data/pairing";
import {
	SAVED_REPORT_SCHEMA,
	type SavedReport,
	type SavedReportStore,
	setSavedReportStoreForTests,
} from "../src/client/data/saved-reports";
import AwsRoute from "../src/client/routes/aws";
import fixture from "./fixtures/aws/fixture.json";
import { mount, settle, unmount } from "./helpers/memory-dom";

const records = new Map<string, SavedReport>();
const store = {
	get: vi.fn(async (id: string) => records.get(id)),
	put: vi.fn(async (id: string, value: SavedReport) => {
		records.set(id, value);
	}),
	delete: vi.fn(async (id: string) => {
		records.delete(id);
	}),
	clear: vi.fn(async () => {
		records.clear();
	}),
} satisfies SavedReportStore;

const labelled = (label: string) => ({
	...fixture,
	accounts: fixture.accounts.map((a, i) => (i === 0 ? { ...a, label } : a)),
});
const listing = { reports: [{ id: "aws", mtime: 5, parts: [], pdf: false }] };
const props = { active: true, sub: null, params: {}, setParams: () => {}, setSub: () => {}, setControl: () => {} };

let pending: ((res: Response) => void) | null = null;
function mockFetch(reportAnswer: () => Promise<Response>) {
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith("/api/hub/reports")) return Response.json(listing);
		if (url.endsWith("/api/hub/reports/aws")) return reportAnswer();
		return new Response("{}", { status: 404 });
	}) as typeof fetch);
}
const intervals: (() => void)[] = [];
/** Capture the 60 s listing poll so a test can fire it by hand. */
function capturePolls() {
	const real = globalThis.setInterval;
	vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
		if (ms === 60000) intervals.push(fn);
		return real(fn, ms);
	}) as typeof setInterval);
}
const firePolls = () =>
	act(async () => {
		for (const fn of intervals) fn();
	});
const hold = () => new Promise<Response>(resolve => (pending = resolve));
const text = (el: Element) => el.textContent ?? "";

beforeEach(() => {
	records.clear();
	for (const fn of Object.values(store)) fn.mockClear();
	setSavedReportStoreForTests(store);
	pending = null;
	listing.reports[0]!.mtime = 5;
	intervals.length = 0;
});
afterEach(async () => {
	await unmount();
	clearQueryCache();
	resetPairingForTests();
	setSavedReportStoreForTests(null);
});

test("a saved report shows at once, is replaced by the latest, and is saved once per stamp", async () => {
	records.set("aws", { schema: SAVED_REPORT_SCHEMA, data: labelled("Savedco"), savedAt: 1000, stamp: 4 });
	mockFetch(hold);
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle();
	expect(text(h.container)).toContain("Savedco");
	expect(text(h.container)).toContain("Showing the copy saved");
	await act(async () => {
		pending?.(Response.json(labelled("Freshco")));
	});
	await settle(30);
	expect(text(h.container)).toContain("Freshco");
	expect(text(h.container)).not.toContain("Savedco");
	expect(text(h.container)).not.toContain("Showing the copy saved");
	expect(store.put).toHaveBeenCalledTimes(1);
	expect(store.put.mock.calls[0]?.[0]).toBe("aws");
	expect(store.put.mock.calls[0]?.[1].stamp).toBe(5);
});

test("a saved copy from another schema is ignored", async () => {
	records.set("aws", { schema: 0, data: labelled("Oldco"), savedAt: 1000, stamp: 4 });
	mockFetch(hold);
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle();
	expect(text(h.container)).not.toContain("Oldco");
	expect(text(h.container)).not.toContain("Showing the copy saved");
});

test("a 404 for the report forgets the saved copy and shows the error", async () => {
	records.set("aws", { schema: SAVED_REPORT_SCHEMA, data: labelled("Savedco"), savedAt: 1000, stamp: 4 });
	mockFetch(async () => Response.json({ error: "not built yet" }, { status: 404 }));
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle(30);
	expect(store.delete).toHaveBeenCalledWith("aws");
	expect(text(h.container)).not.toContain("Savedco");
	expect(text(h.container)).toContain("not built yet");
});

test("pairing being lost clears every saved report", () => {
	markUnpaired();
	expect(store.clear).toHaveBeenCalledTimes(1);
});

test("re-render, remount and a stamp-only change never save the same data twice", async () => {
	let calls = 0;
	mockFetch(() =>
		++calls === 1 ? Promise.resolve(Response.json(labelled("Freshco"))) : new Promise<Response>(() => {}),
	);
	capturePolls();
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle(40);
	expect(store.put).toHaveBeenCalledTimes(1);
	// Re-render with the same data.
	await h.render(<AwsRoute {...props} />);
	await settle(20);
	expect(store.put).toHaveBeenCalledTimes(1);
	// Remount: the query cache still holds the very same data object.
	await h.render(<div />);
	await settle(20);
	await h.render(<AwsRoute {...props} />);
	await settle(40);
	expect(store.put).toHaveBeenCalledTimes(1);
	// The stamp moves while the refetch is still pending: the data is unchanged, so nothing is saved.
	const fetchesBefore = calls;
	listing.reports[0]!.mtime = 6;
	await firePolls();
	await settle(60);
	expect(calls).toBeGreaterThan(fetchesBefore);
	expect(store.put).toHaveBeenCalledTimes(1);
});

test("a stamp that moves before the refetch lands does not save the old data under the new stamp", async () => {
	let calls = 0;
	let release: ((res: Response) => void) | null = null;
	mockFetch(() =>
		++calls === 1 ? Promise.resolve(Response.json(labelled("OLD"))) : new Promise<Response>(r => (release = r)),
	);
	capturePolls();
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle(40);
	expect(store.put).toHaveBeenCalledTimes(1);
	expect(store.put.mock.calls[0]?.[1].stamp).toBe(5);
	listing.reports[0]!.mtime = 6;
	await firePolls();
	await settle(40);
	expect(calls).toBe(2);
	expect(store.put).toHaveBeenCalledTimes(1);
	await act(async () => {
		release?.(Response.json(labelled("NEW")));
	});
	await settle(40);
	expect(text(h.container)).toContain("NEW");
	expect(store.put).toHaveBeenCalledTimes(2);
	expect(store.put.mock.calls[1]?.[1].stamp).toBe(6);
	expect((store.put.mock.calls[1]?.[1].data as { accounts: { label: string }[] }).accounts[0]?.label).toBe("NEW");
});

test("a saved read that finishes after a refusal is ignored", async () => {
	let finish: ((v: SavedReport | undefined) => void) | null = null;
	store.get.mockImplementationOnce(() => new Promise(r => (finish = r)));
	mockFetch(async () => Response.json({ error: "no access" }, { status: 403 }));
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle(40);
	await act(async () => {
		finish?.({ schema: SAVED_REPORT_SCHEMA, data: labelled("Savedco"), savedAt: 1000, stamp: 4 });
	});
	await settle(20);
	expect(text(h.container)).not.toContain("Savedco");
	expect(text(h.container)).toContain("Try again");
});

test("a queued save is dropped when the report is forgotten before it runs", async () => {
	saveReport("aws", { a: 1 }, 5);
	forgetSavedReport("aws");
	await Bun.sleep(20);
	expect(store.put).not.toHaveBeenCalled();
});

test("the report refetches when the hub's file changes", async () => {
	let calls = 0;
	mockFetch(async () => Response.json(labelled(++calls === 1 ? "First" : "Second")));
	capturePolls();
	const h = mount();
	await h.render(<AwsRoute {...props} />);
	await settle(40);
	expect(text(h.container)).toContain("First");
	listing.reports[0]!.mtime = 6;
	await firePolls();
	await settle(60);
	expect(calls).toBe(2);
	expect(text(h.container)).toContain("Second");
});

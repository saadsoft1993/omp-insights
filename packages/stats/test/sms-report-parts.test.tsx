import { afterEach, expect, test, vi } from "bun:test";
import { act } from "react";
import { clearQueryCache } from "../src/client/data/query-store";
import { resetPairingForTests } from "../src/client/data/pairing";
import { SAVED_REPORT_SCHEMA, type SavedReport, setSavedReportStoreForTests } from "../src/client/data/saved-reports";
import SmsRoute from "../src/client/routes/sms";
import type { PlanData } from "../src/client/routes/sms/PlanView";
import type { MergeRequest } from "../src/client/routes/sms/smsModel";
import { issues, mrs } from "./fixtures/sms/fixture";
import { installPlanWorker } from "./helpers/plan-worker";
import { click, mount, settle, unmount } from "./helpers/memory-dom";

const planData: PlanData = {
	nodes: [
		{
			key: "PLT-E1-S01",
			title: "First planned story",
			url: "https://example.invalid/s1",
			lane: "core",
			wave: 1,
			slack: 0,
			deps: [],
			critical: true,
			high_risk: false,
			status: "ready",
			release: "pilot-core",
			repos: ["alpha"],
			points: 3,
			startable: true,
			phase: "P1",
		},
	],
	scopes: ["pilot-core"],
	chains: { "pilot-core": 3 },
	rules: {
		lanes: [
			{ id: "core", name: "Core lane", builder: "builder-model", repos: ["alpha"], checker: "checker", note: "" },
		],
		phases: [],
		execution: { mode: "Test mode", rules: [] },
		integrator: { name: "", repos: [], model: "", note: "" },
	},
	phase_items: {},
};
const mrList: MergeRequest[] = [
	{ ...mrs[0]!, id: 17, title: "Seventeen change" },
	{ ...mrs[1]!, id: 18, title: "Eighteen change" },
];
const base = {
	group_url: "https://example.invalid/g",
	synced_at: "2026-01-02T00:00:00Z",
	next_sync_hours: 2,
	subtask_total: 0,
	issues: issues.slice(1, 3).map(i => ({ ...i, type: "task" })),
	milestones: [],
	timeline: null,
	history: [],
};
const requests: string[] = [];
const current = {
	report: {} as Record<string, unknown>,
	delay: {} as Record<string, Promise<void> | undefined>,
	fail: {} as Record<string, number | undefined>,
	mtime: 1,
	list: [] as MergeRequest[],
};
const intervals: (() => void)[] = [];
const partRequests = () => requests.filter(r => /\/api\/hub\/reports\/sms\/[a-z]/.test(r)).map(r => r.split("/").pop());

function setup(report: Record<string, unknown>) {
	installPlanWorker();
	requests.length = 0;
	current.report = report;
	current.delay = {};
	current.fail = {};
	current.mtime = 1;
	current.list = mrList;
	intervals.length = 0;
	const realInterval = globalThis.setInterval;
	vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
		if (ms === 60000) intervals.push(fn);
		return realInterval(fn, ms);
	}) as typeof setInterval);
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const url = String(input);
		requests.push(url);
		if (url.endsWith("/api/hub/reports"))
			return Response.json({ reports: [{ id: "sms", mtime: current.mtime, parts: ["mrs", "plan"], pdf: false }] });
		if (url.endsWith("/api/hub/reports/sms")) return Response.json(current.report);
		if (url.endsWith("/sms/mrs")) {
			await current.delay.mrs;
			if (current.fail.mrs) return Response.json({ error: "not built yet" }, { status: current.fail.mrs });
			return Response.json(current.list);
		}
		if (url.endsWith("/sms/plan")) {
			await current.delay.plan;
			return Response.json(planData);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch);
	setSavedReportStoreForTests(null);
	return mount();
}
const props = { active: true, setParams: () => {}, setSub: () => {}, setControl: () => {} };
const text = (el: Element) => el.textContent ?? "";

afterEach(async () => {
	await unmount();
	clearQueryCache();
	resetPairingForTests();
	setSavedReportStoreForTests(null);
});

test("first paint of a split report asks for no merge requests and no plan", async () => {
	const h = setup(base);
	await h.render(<SmsRoute {...props} sub="overview" params={{}} />);
	await settle(40);
	expect(partRequests()).toEqual([]);
	expect(text(h.container)).toContain("Progress by Release");
});

test("the merge requests tab loads its part once, with a loading state, then lists them", async () => {
	const h = setup(base);
	let release: () => void = () => {};
	current.delay.mrs = new Promise<void>(r => (release = r));
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(40);
	expect(text(h.container)).toContain("Loading merge requests…");
	expect(text(h.container)).not.toContain("Seventeen change");
	release();
	await settle(60);
	expect(partRequests()).toEqual(["mrs"]);
	expect(text(h.container)).toContain("Seventeen change");
	expect(text(h.container)).toContain("Eighteen change");
	expect(text(h.container)).toContain("2 of 2 match");
	expect(text(h.container)).not.toContain("Loading merge requests…");
});

test("the plan tab loads its part once, with a loading state, then renders the plan", async () => {
	const h = setup(base);
	let release: () => void = () => {};
	current.delay.plan = new Promise<void>(r => (release = r));
	await h.render(<SmsRoute {...props} sub="plan" params={{}} />);
	await settle(40);
	expect(text(h.container)).toContain("Loading plan…");
	release();
	await settle(60);
	expect(partRequests()).toEqual(["plan"]);
	expect(text(h.container)).toContain("Stories in plan");
	expect(text(h.container)).toContain("Test mode");
	expect(text(h.container)).not.toContain("Loading plan…");
});

test("an older report with merge requests and plan inline fetches no parts and renders the same", async () => {
	const h = setup({ ...base, mrs: mrList, plan: planData });
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(40);
	expect(text(h.container)).toContain("Seventeen change");
	expect(text(h.container)).toContain("2 of 2 match");
	await h.render(<SmsRoute {...props} sub="plan" params={{}} />);
	await settle(40);
	expect(text(h.container)).toContain("Stories in plan");
	expect(partRequests()).toEqual([]);
});

test("a failed part shows its error and a Try again that loads it", async () => {
	const h = setup(base);
	current.fail.mrs = 404;
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(60);
	expect(text(h.container)).toContain("not built yet");
	current.fail.mrs = undefined;
	const retry = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Try again");
	await click(retry);
	await settle(60);
	expect(text(h.container)).toContain("Seventeen change");
});

test("a part of a new sync is fetched again, and the old list is not shown meanwhile", async () => {
	const h = setup(base);
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(60);
	expect(text(h.container)).toContain("Seventeen change");
	expect(partRequests()).toEqual(["mrs"]);
	let release: () => void = () => {};
	current.delay.mrs = new Promise<void>(r => (release = r));
	current.list = [{ ...mrList[0]!, id: 19, title: "Nineteen change" }];
	current.report = { ...base, synced_at: "2026-01-03T00:00:00Z" };
	current.mtime = 2;
	await act(async () => {
		for (const fn of intervals) fn();
	});
	await settle(60);
	expect(text(h.container)).toContain("Loading merge requests…");
	expect(text(h.container)).not.toContain("Seventeen change");
	release();
	await settle(60);
	expect(partRequests()).toEqual(["mrs", "mrs"]);
	expect(text(h.container)).toContain("Nineteen change");
	expect(text(h.container)).toContain("1 of 1 match");
});

test("a saved copy without the parts says so and does not ask the hub for them", async () => {
	const records = new Map<string, SavedReport>([
		["sms", { schema: SAVED_REPORT_SCHEMA, data: base, savedAt: 1000, stamp: 0 }],
	]);
	const h = setup(base);
	// the main report never arrives, so the saved copy stays on screen
	const answer = fetch as unknown as ReturnType<typeof vi.fn>;
	const real = answer.getMockImplementation()!;
	answer.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) =>
		String(input).endsWith("/api/hub/reports/sms")
			? new Promise<Response>(() => {})
			: real(input, init)) as typeof fetch);
	setSavedReportStoreForTests({
		get: async id => records.get(id),
		put: async () => {},
		delete: async () => {},
		clear: async () => {},
	});
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(60);
	expect(text(h.container)).toContain("Showing the copy saved");
	expect(text(h.container)).toContain("The saved copy does not include the merge requests");
	expect(partRequests()).toEqual([]);
});

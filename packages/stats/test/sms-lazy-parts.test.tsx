import { afterEach, expect, test, vi } from "bun:test";
import { act } from "react";
import { clearQueryCache } from "../src/client/data/query-store";
import { resetPairingForTests } from "../src/client/data/pairing";
import { setSavedReportStoreForTests } from "../src/client/data/saved-reports";
import SmsRoute from "../src/client/routes/sms";
import type { Issue, MergeRequest } from "../src/client/routes/sms/smsModel";
import { issues, mrs } from "./fixtures/sms/fixture";
import { installPlanWorker } from "./helpers/plan-worker";
import { click, mount, settle, unmount } from "./helpers/memory-dom";

const subtasks: Issue[] = [1, 2, 3].map(n => ({
	...issues[1]!,
	key: `TEST-S${n}`,
	ref: `demo#s${n}`,
	title: `Sub work ${n}`,
	type: "sub-task",
}));
const report = {
	group_url: "https://example.invalid/g",
	synced_at: "2026-01-02T00:00:00Z",
	next_sync_hours: 2,
	subtask_total: 3,
	issues: issues.slice(1, 3).map(i => ({ ...i, type: "task" })),
	mrs: [{ ...mrs[0]!, id: 17, title: "Seventeen change" } satisfies MergeRequest],
	milestones: [],
	timeline: null,
	plan: {
		nodes: [],
		scopes: [],
		chains: {},
		rules: {
			lanes: [],
			phases: [],
			execution: { mode: "", rules: [] },
			integrator: { name: "", repos: [], model: "", note: "" },
		},
		phase_items: {},
	},
	history: [],
};
const requests: string[] = [];
const current = {
	delay: {} as Record<string, Promise<void> | undefined>,
	report: report as typeof report,
	desc: "Hello desc",
	mtime: 1,
	/** Answers a part URL (with its query) before the defaults; undefined falls through. */
	mainFails: false,
	part: undefined as ((url: string) => Response | undefined) | undefined,
};
const intervals: (() => void)[] = [];

function setup() {
	installPlanWorker();
	requests.length = 0;
	current.report = report;
	current.desc = "Hello desc";
	current.mtime = 1;
	current.part = undefined;
	current.mainFails = false;
	current.delay = {};
	intervals.length = 0;
	const realInterval = globalThis.setInterval;
	vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
		if (ms === 60000) intervals.push(fn);
		return realInterval(fn, ms);
	}) as typeof setInterval);
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const full = String(input);
		const url = full.split("?")[0]!;
		requests.push(full);
		if (url.endsWith("/api/hub/reports"))
			return Response.json({ reports: [{ id: "sms", mtime: current.mtime, parts: [], pdf: false }] });
		if (url.endsWith("/api/hub/reports/sms")) await current.delay.main;
		if (url.endsWith("/api/hub/reports/sms") && current.mainFails)
			return new Response('{"error":"hub busy"}', { status: 500 });
		if (url.endsWith("/api/hub/reports/sms")) return Response.json(current.report);
		const custom = current.part?.(full);
		if (custom) return custom;
		if (url.endsWith("/sms/subtasks")) await current.delay.subtasks;
		if (url.endsWith("/sms/subtasks")) return Response.json(subtasks);
		if (url.endsWith("/sms/mr-desc-1")) await current.delay.desc;
		if (url.endsWith("/sms/mr-desc-1"))
			return Response.json({ "17": { description: current.desc, description_cut: false } });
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

test("sub-tasks are not downloaded until their level is on", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="tickets" params={{}} />);
	await settle(40);
	expect(requests.some(r => r.includes("/subtasks"))).toBe(false);
	expect(text(h.container)).toContain("2 of 5 match");
});

test("turning the sub-task level on fetches them once", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="tickets" params={{ levels: "story,task,bug,unlabelled,sub-task" }} />);
	await settle(60);
	expect(requests.filter(r => r.endsWith("/api/hub/reports/sms/subtasks"))).toHaveLength(1);
	expect(text(h.container)).toContain("5 of 5 match");
	expect(text(h.container)).toContain("Sub work 3");
});

test("a merge request's description loads from its shard when opened", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(40);
	const open = Array.from(h.container.querySelectorAll("button")).find(b => text(b).includes("Seventeen change"));
	await click(open);
	await settle(60);
	expect(requests.filter(r => r.endsWith("/api/hub/reports/sms/mr-desc-1"))).toHaveLength(1);
	expect(text(h.container.ownerDocument.body)).toContain("Hello desc");
});

test("a reopened merge request shows the description of the newest report", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(40);
	const title = () =>
		Array.from(h.container.querySelectorAll("button")).find(b => text(b).includes("Seventeen change"));
	await click(title());
	await settle(60);
	expect(text(h.container.ownerDocument.body)).toContain("Hello desc");
	const close = Array.from(h.container.ownerDocument.body.querySelectorAll("button")).find(b => text(b) === "Close");
	await click(close);
	current.report = { ...report, synced_at: "2026-01-03T00:00:00Z" };
	current.desc = "Newer desc";
	current.mtime = 2;
	const reportRequests = () => requests.filter(r => r.endsWith("/api/hub/reports/sms")).length;
	const before = reportRequests();
	await act(async () => {
		for (const fn of intervals) fn();
	});
	await settle(60);
	expect(reportRequests()).toBe(before + 1);
	await click(title());
	await settle(60);
	expect(requests.filter(r => r.endsWith("/api/hub/reports/sms/mr-desc-1"))).toHaveLength(2);
	expect(text(h.container.ownerDocument.body)).toContain("Newer desc");
});

const withGeneration = { ...report, generation: "g20260102T000000000000Z" };
const parts = ["subtasks", "mr-desc-1"];

test("parts are requested for the generation the main report names", async () => {
	const h = setup();
	current.report = withGeneration;
	await h.render(<SmsRoute {...props} sub="mrs" params={{ levels: "story,task,bug,unlabelled,sub-task" }} />);
	await settle(60);
	const open = Array.from(h.container.querySelectorAll("button")).find(b => text(b).includes("Seventeen change"));
	await click(open);
	await settle(60);
	for (const part of parts) expect(requests).toContain(`/api/hub/reports/sms/${part}?gen=g20260102T000000000000Z`);
	expect(requests.some(r => /\/sms\/(subtasks|mr-desc-1)$/.test(r))).toBe(false);
});

test("a report without a generation requests the unversioned part URLs", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="mrs" params={{ levels: "story,task,bug,unlabelled,sub-task" }} />);
	await settle(60);
	expect(requests).toContain("/api/hub/reports/sms/subtasks");
	expect(requests.some(r => r.includes("gen="))).toBe(false);
});

const genA = "g20260102T000000000000Z";
const genB = "g20260103T000000000000Z";
const { mrs: _inlineMrs, ...reportWithoutMrs } = report;
const oneMr = [{ ...mrs[0]!, id: 17, title: "Seventeen change" }];

const subLevels = { levels: "story,task,bug,unlabelled,sub-task" };
const reportA = { ...report, synced_at: "2026-01-02T00:00:00Z", generation: genA } as typeof report;
const reportB = {
	...report,
	synced_at: "2026-01-03T00:00:00Z",
	generation: genB,
	issues: [...report.issues, { ...issues[3]!, key: "TEST-B", title: "Only in report B", type: "task" }],
} as typeof report;
const subtasksB = subtasks.map(i => ({ ...i, title: `B ${i.title}` }));
/** The hub has swept generation A and now publishes B. */
const hubMovedOn = (url: string) => {
	if (url.endsWith(`/sms/subtasks?gen=${genA}`)) return new Response('{"error":"not built yet"}', { status: 404 });
	if (url.endsWith(`/sms/subtasks?gen=${genB}`)) return Response.json(subtasksB);
	return undefined;
};
const subtasksRequests = (gen: string) => requests.filter(r => r.endsWith(`/sms/subtasks?gen=${gen}`));

test("a missing part refreshes the main report, and the new generation's parts load under it", async () => {
	const h = setup();
	current.report = reportA;
	current.part = url => {
		if (url.endsWith(`/sms/subtasks?gen=${genA}`)) current.report = reportB; // the hub's next main report
		return hubMovedOn(url);
	};
	await h.render(<SmsRoute {...props} sub="tickets" params={subLevels} />);
	await settle(100);
	expect(subtasksRequests(genA)).toHaveLength(1);
	expect(subtasksRequests(genB)).toHaveLength(1);
	expect(text(h.container)).toContain("Only in report B");
	expect(text(h.container)).toContain("B Sub work 3");
});

test("a part of the new generation is never shown under the old report while the main refresh is slow", async () => {
	const h = setup();
	current.report = reportA;
	await h.render(<SmsRoute {...props} sub="tickets" params={{}} />);
	await settle(60);
	let release: () => void = () => {};
	current.delay.main = new Promise<void>(r => (release = r));
	current.part = url => {
		if (url.endsWith(`/sms/subtasks?gen=${genA}`)) current.report = reportB;
		return hubMovedOn(url);
	};
	await h.render(<SmsRoute {...props} sub="tickets" params={subLevels} />);
	await settle(100);
	// report A is still on screen: B's sub-tasks were not requested and are not listed
	expect(subtasksRequests(genB)).toHaveLength(0);
	expect(text(h.container)).not.toContain("B Sub work");
	expect(text(h.container)).not.toContain("Only in report B");
	release();
	await settle(100);
	expect(subtasksRequests(genB)).toHaveLength(1);
	expect(text(h.container)).toContain("Only in report B");
	expect(text(h.container)).toContain("B Sub work 3");
});

test("when the main refresh fails the page shows the error and no part of the other generation", async () => {
	const h = setup();
	current.report = reportA;
	current.mainFails = false;
	await h.render(<SmsRoute {...props} sub="tickets" params={{}} />);
	await settle(60);
	current.part = url => {
		if (url.endsWith(`/sms/subtasks?gen=${genA}`)) current.mainFails = true;
		return hubMovedOn(url);
	};
	await h.render(<SmsRoute {...props} sub="tickets" params={subLevels} />);
	await settle(100);
	expect(subtasksRequests(genB)).toHaveLength(0);
	expect(text(h.container)).not.toContain("B Sub work");
	expect(text(h.container)).toContain("not built yet");
	// the hub answers again: the next report poll brings B, and B's parts load under it
	current.mainFails = false;
	current.report = reportB;
	current.mtime = 2;
	await act(async () => {
		for (const fn of intervals) fn();
	});
	await settle(100);
	expect(text(h.container)).toContain("Only in report B");
	expect(text(h.container)).toContain("B Sub work 3");
});

test("merge requests: a missing part leaves the list empty until the new report arrives", async () => {
	const h = setup();
	current.report = { ...reportWithoutMrs, generation: genA } as typeof report;
	current.part = url => {
		if (url.endsWith(`/sms/mrs?gen=${genA}`)) {
			current.report = { ...reportWithoutMrs, synced_at: "2026-01-03T00:00:00Z", generation: genB } as typeof report;
			return new Response('{"error":"not built yet"}', { status: 404 });
		}
		if (url.endsWith(`/sms/mrs?gen=${genB}`)) return Response.json(oneMr);
		return undefined;
	};
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(100);
	expect(requests.filter(r => r.endsWith(`/sms/mrs?gen=${genB}`))).toHaveLength(1);
	expect(text(h.container)).toContain("Seventeen change");
});

const newSync = async () => {
	current.report = { ...report, synced_at: "2026-01-03T00:00:00Z" };
	current.mtime = 2;
	await act(async () => {
		for (const fn of intervals) fn();
	});
};

test("while the new sub-tasks load, the old ones are not listed", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="tickets" params={{ levels: "story,task,bug,unlabelled,sub-task" }} />);
	await settle(60);
	expect(text(h.container)).toContain("Sub work 3");
	let release: () => void = () => {};
	current.delay.subtasks = new Promise<void>(r => (release = r));
	await newSync();
	await settle(60);
	expect(text(h.container)).not.toContain("Sub work 3");
	expect(text(h.container)).toContain("2 of 5 match");
	release();
	await settle(60);
	expect(text(h.container)).toContain("Sub work 3");
	expect(text(h.container)).toContain("5 of 5 match");
});

test("an open merge request drawer shows Loading, not the old text, while the new shard loads", async () => {
	const h = setup();
	await h.render(<SmsRoute {...props} sub="mrs" params={{}} />);
	await settle(40);
	const open = Array.from(h.container.querySelectorAll("button")).find(b => text(b).includes("Seventeen change"));
	await click(open);
	await settle(60);
	const body = h.container.ownerDocument.body;
	expect(text(body)).toContain("Hello desc");
	let release: () => void = () => {};
	current.delay.desc = new Promise<void>(r => (release = r));
	current.desc = "Newer desc";
	await newSync();
	await settle(60);
	expect(text(body)).toContain("Loading description…");
	expect(text(body)).not.toContain("Hello desc");
	release();
	await settle(60);
	expect(text(body)).toContain("Newer desc");
});

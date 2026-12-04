import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { prefetchQuery } from "../src/client/data/query";
import { clearQueryCache } from "../src/client/data/query-store";
import type { HubSession } from "../src/client/data/hub";
import { hasPermission, type Principal } from "../src/client/data/me";
import {
	askContext,
	blockedTasks,
	currentPhase,
	type HubBrief,
	parseBrief,
	standing,
} from "../src/client/data/session-brief";
import { SessionSummary } from "../src/client/routes/SessionSummary";
import { byText, mount, settle, text, unmount } from "./helpers/memory-dom";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await unmount();
	vi.restoreAllMocks();
});

const NOW = 1_796_000_000_000;

function sess(over: Partial<HubSession> = {}): HubSession {
	return { instanceId: "inst-1", sessionId: "sess-12345678", cwd: "/x", ...over } as HubSession;
}

function brief(over: Record<string, unknown> = {}): HubBrief {
	return {
		available: true,
		v: 1,
		updatedAt: NOW - 1000,
		turn: "working",
		now: { tool: "bash", intent: "Run the tests", since: NOW - 120_000 },
		recent: [],
		lastMessage: null,
		todo: null,
		openAsk: null,
		partial: false,
		...over,
	} as HubBrief;
}

describe("standing", () => {
	it("follows the table, first match winning", () => {
		const plan = { reviewId: "r", title: "Add retry", openedAt: "2026-11-16T08:00:00Z" };
		expect(standing(sess({ planReview: plan }), null, true)).toMatchObject({
			tone: "bad",
			headline: "Machine unreachable: last known state",
			blocking: false,
		});
		expect(standing(sess({ planReview: plan, inputRequired: true }), null, false)).toMatchObject({
			tone: "accent",
			headline: "Waiting for you to approve a plan",
			detail: "Add retry",
			blocking: true,
		});
		const ask = brief({ openAsk: { askId: "a", intent: "Pick a plan", lead: null } });
		expect(standing(sess({ inputRequired: true }), ask, false)).toMatchObject({
			headline: "Waiting for your answer",
			detail: "Pick a plan",
			blocking: true,
		});
		expect(standing(sess({ inputRequired: true }), null, false).detail).toBeNull();
		expect(
			standing(
				sess({
					terminal: {
						available: true,
						unknown: false,
						waiting: { kind: "oauth", line: "Paste code", observedAt: "" },
					},
				}),
				null,
				false,
			),
		).toMatchObject({ headline: "Waiting at a terminal prompt", detail: "Paste code", blocking: true });
		expect(standing(sess({ busy: true }), brief(), false)).toMatchObject({
			tone: "ok",
			headline: "Working: it does not need you",
			detail: "Run the tests",
			since: NOW - 120_000,
			blocking: false,
		});
		expect(standing(sess({ agentsRunning: 2 }), null, false).headline).toBe("Working: it does not need you");
		expect(standing(sess({ busy: false }), null, false)).toMatchObject({
			tone: "neutral",
			headline: "Finished its turn: idle until you send a message",
			detail: "Its latest message is below.",
		});
		expect(standing(sess(), brief({ turn: "ended" }), false).headline).toContain("Finished its turn");
		expect(standing(sess(), { available: false, reason: "not_recorded" }, false)).toMatchObject({
			headline: "State not known yet",
			detail: null,
		});
		expect(standing(sess(), null, false).headline).toBe("State not known yet");
	});
});

describe("brief parsing and helpers", () => {
	it("drops malformed parts and keeps the rest", () => {
		expect(parseBrief(null)).toBeNull();
		expect(parseBrief({ available: "maybe" })).toBeNull();
		expect(parseBrief({ available: false, reason: "not_recorded" })).toEqual({
			available: false,
			reason: "not_recorded",
		});
		const parsed = parseBrief({
			available: true,
			v: 1,
			updatedAt: "yesterday",
			turn: "weird",
			now: { tool: 3 },
			recent: [{ tool: "bash", at: 5, done: true }, { nope: 1 }],
			lastMessage: { text: 4 },
			todo: { at: 1, phases: [{ name: "P", tasks: [{ content: "t", status: "bogus" }, { status: "done" }] }, "x"] },
			openAsk: { askId: "" },
		});
		expect(parsed).toMatchObject({
			available: true,
			updatedAt: null,
			turn: "unknown",
			now: null,
			recent: [{ tool: "bash", intent: null, at: 5, done: true }],
			lastMessage: null,
			todo: { phases: [{ name: "P", tasks: [{ content: "t", status: "pending", blocker: null }] }] },
			openAsk: null,
		});
	});

	it("lists only blocked tasks, never a completed one with a leftover blocker", () => {
		const b = brief({
			todo: {
				at: 1,
				phases: [
					{
						name: "A",
						tasks: [
							{ content: "ship", status: "blocked", blocker: "needs a key" },
							{ content: "old", status: "completed", blocker: "stale" },
						],
					},
				],
			},
		});
		expect(blockedTasks(b)).toEqual([{ phase: "A", content: "ship", blocker: "needs a key" }]);
		expect(blockedTasks(null)).toEqual([]);
		expect(currentPhase(b)).toMatchObject({ name: "A", done: 1, total: 2 });
	});

	it("gives ask context only for the matching ask", () => {
		const lead = { text: "before", at: 1, truncated: false };
		const b = brief({ openAsk: { askId: "a1", intent: "Q", lead } });
		expect(askContext(b, "a1")).toEqual({ headline: "Q", lead });
		expect(askContext(b, "other")).toBeNull();
		expect(askContext(null, "a1")).toBeNull();
	});

	it("hasPermission: owner yes, person by grants, others no", () => {
		expect(hasPermission({ kind: "owner", person: null }, "watch")).toBe(true);
		expect(hasPermission({ kind: "loading", person: null }, "watch")).toBe(false);
		const p = (permissions: string[]) =>
			({ kind: "person", person: { grants: [{ permissions }] } }) as unknown as Principal;
		expect(hasPermission(p(["watch"]), "watch")).toBe(true);
		expect(hasPermission(p(["answer_choices"]), "watch")).toBe(false);
	});
});

function mockHub(me: unknown, reply: unknown) {
	const calls: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const body = url === "/api/hub/me" ? me : url.endsWith("/brief") ? reply : {};
		return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch);
	return calls;
}

const props = {
	now: NOW,
	machineName: "MacBook",
	down: false,
	active: true,
	capability: "on" as const,
	goal: null,
	askPanel: null,
	onReviewPlan: () => {},
	onOpenTerminal: null,
};

describe("Summary tab", () => {
	it("shows the transcript sections for the owner", async () => {
		mockHub({ owner: true }, brief({ lastMessage: { text: "All done here", at: NOW, truncated: false } }));
		const h = mount();
		await h.render(<SessionSummary {...props} session={sess({ busy: true })} />);
		await settle();
		expect(text(h.container)).toContain("Working: it does not need you");
		expect(text(h.container)).toContain("Run the tests");
		expect(text(h.container)).toContain("All done here");
		expect(byText(h.container, "h3", "Now")).not.toBeNull();
	});

	it("hides the transcript sections for a person without watch and says why", async () => {
		const me = {
			id: "p1",
			name: "W",
			login: "w@example.com",
			grants: [{ id: "g", role: "R", scope: "all", permissions: ["answer_choices"], expiresAt: null }],
			warnMinutes: 15,
			ending: [],
		};
		const calls = mockHub(me, brief({ lastMessage: { text: "secret text", at: NOW, truncated: false } }));
		const h = mount();
		await h.render(<SessionSummary {...props} session={sess({ inputRequired: true })} />);
		await settle();
		expect(calls.some(c => c.endsWith("/brief"))).toBe(false);
		expect(text(h.container)).toContain("Waiting for your answer");
		expect(text(h.container)).toContain("You can see what this session waits on, not its transcript.");
		expect(text(h.container)).not.toContain("secret text");
	});

	it("explains each unavailable reason", async () => {
		mockHub({ owner: true }, { available: false, reason: "stats_unavailable" });
		const h = mount();
		await h.render(<SessionSummary {...props} session={sess()} />);
		await settle();
		expect(text(h.container)).toContain("The stats service on MacBook did not answer.");
	});

	const warm = (version: number, value: HubBrief) =>
		prefetchQuery(["session-brief", "", "sess-12345678"], () => Promise.resolve(value), version);

	it("drops a warm cached brief when the principal loses watch", async () => {
		const me = {
			id: "p1",
			name: "W",
			login: "w@example.com",
			grants: [{ id: "g", role: "R", scope: "all", permissions: ["answer_choices"], expiresAt: null }],
			warnMinutes: 15,
			ending: [],
		};
		mockHub(me, brief());
		warm(0, brief({ lastMessage: { text: "cached words", at: NOW, truncated: false } }));
		await settle();
		const h = mount();
		await h.render(<SessionSummary {...props} session={sess({ busy: true })} />);
		await settle();
		expect(text(h.container)).not.toContain("cached words");
		expect(text(h.container)).toContain("You can see what this session waits on, not its transcript.");
	});

	it("hides the previously shown latest message once /brief answers 403", async () => {
		let briefCalls = 0;
		const lastMessage = { text: "earlier words", at: NOW, truncated: false };
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
			const url = String(input);
			const forbidden = url.endsWith("/brief") && ++briefCalls > 1;
			const body =
				url === "/api/hub/me"
					? { owner: true }
					: url.endsWith("/brief")
						? forbidden
							? { error: "forbidden" }
							: brief({ lastMessage })
						: {};
			return new Response(JSON.stringify(body), {
				status: forbidden ? 403 : 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch);
		const h = mount();
		await h.render(<SessionSummary {...props} session={sess({ busy: true })} />);
		await settle();
		expect(text(h.container)).toContain("earlier words");
		await settle(10_500);
		expect(briefCalls).toBeGreaterThan(1);
		expect(text(h.container)).not.toContain("earlier words");
		expect(text(h.container)).toContain("You can see what this session waits on, not its transcript.");
	}, 30_000);
});

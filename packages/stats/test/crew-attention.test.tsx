import { afterEach, describe, expect, it, vi } from "bun:test";
import { act } from "react";
import { parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import {
	answerKey,
	answerProblem,
	attentionRows,
	openDecisionKeys,
	pruneAnswers,
} from "../src/client/data/crew-attention";
import { laneNote } from "../src/client/data/crew-groups";
import type { HubCrewAttentionRun, HubCrewDecision, HubSession } from "../src/client/data/hub";
import { crewAttentionCount, needsYou } from "../src/client/data/plan-review";
import { clearQueryCache } from "../src/client/data/query-store";
import { sessionsSubtitle } from "../src/client/data/session-view";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { SessionsRoute } from "../src/client/routes/SessionsRoute";
import { crewOf, lane } from "./helpers/crew";
import {
	all,
	byText,
	click,
	installGlobal,
	isDisabled,
	mount,
	settle,
	text,
	type,
	unmount,
} from "./helpers/memory-dom";
import { challengeBody } from "./helpers/hub-mock";
import { installPlanWorker } from "./helpers/plan-worker";

afterEach(async () => {
	await unmount();
	vi.restoreAllMocks();
	resetFleetForTests();
	clearQueryCache();
});

const FLEET = [{ id: "server", name: "Ada Server", self: true, ok: true }];
const CAPS = { askAnswer: true, sessionMessage: true, planNotes: true, sessionGoal: true, liveCost: true };
const NOW = Date.now();
const LONG_QUESTION = `Should the migration drop the legacy column? ${"Consequences either way are spelled out here. ".repeat(12)}Recommend: keep it.`;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function row(id: string, over: Record<string, unknown> = {}) {
	return {
		instanceId: `inst-${id}`,
		sessionId: `sess-${id}`,
		sessionName: `Session ${id}`,
		cwd: `/Users/me/projects/${id}`,
		busy: false,
		relay: "tailnet",
		control: true,
		pid: 100,
		startedAt: NOW - 3_600_000,
		machine: "server",
		costSoFar: 1,
		lastActivityAt: NOW - 60_000,
		...over,
	};
}

const DECISION: HubCrewDecision = {
	key: "drop-column",
	question: LONG_QUESTION,
	createdAt: Math.floor(NOW / 1000) - 600,
	origin: "supervisor",
};
const LAST_WORK = {
	text: "Wrote the migration and its test; waiting on the column decision.",
	source: "handoff",
	updatedAt: Math.floor(NOW / 1000) - 120,
};

function supervisor(summary: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
	return row("sup", {
		sessionName: "Crew supervisor",
		crew: crewOf("r1", "supervisor", "supervisor", {
			summary: {
				supervisorSessionId: "sess-sup",
				lanes: [lane("m1")],
				queued: [],
				decisions: [DECISION],
				alerts: [],
				trouble: [],
				lastWork: LAST_WORK,
				...summary,
			},
		}),
		...over,
	});
}

interface Call {
	url: string;
	method: string;
	body: Record<string, unknown> | null;
}

interface Hub {
	rows: unknown[];
	attention: HubCrewAttentionRun[] | "older";
	calls: Call[];
	/** Answers `crew-answer` and may change what the next refetch lists. */
	onAnswer?: () => void;
	/** The reply to `crew-answer`; admitted by default. */
	answer?: (body: Record<string, unknown> | null) => Response;
	/** The reply to `GET .../ask`; one radio question by default. */
	ask?: unknown;
	/** What `/api/hub/me` says; the owner by default. */
	me?: unknown;
}

function mockHub(hub: Hub) {
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
		hub.calls.push({ url, method: init?.method ?? "GET", body });
		if (url === "/api/hub/sessions")
			return json({
				sessions: hub.rows,
				machines: FLEET.map(m => ({ id: m.id, name: m.name, ok: true })),
				now: Date.now(),
			});
		if (url === "/api/hub/me") return json(hub.me ?? { owner: true });
		if (url === "/api/hub/crew-attention")
			return hub.attention === "older" ? json({ error: "not found" }, 404) : json({ runs: hub.attention });
		if (url.endsWith("/crew-answer")) {
			hub.onAnswer?.();
			return hub.answer ? hub.answer(body) : json({ state: "admitted" });
		}
		if (url.endsWith("/api/hub/version"))
			return json({ hub: { commit: "abc", dirty: false, startedAt: 0 }, ui: null, capabilities: CAPS });
		if (url.endsWith("/session-info"))
			return json({ interruptMode: "immediate", model: null, thinkingLevel: null, thinkingLevels: [], models: [] });
		if (url.endsWith("/ask") && hub.ask) return json(hub.ask);
		if (url.endsWith("/ask"))
			return json({
				open: true,
				askId: "ask-1",
				fields: [
					{
						name: "choice",
						type: "radio",
						label: "Which plan?",
						required: true,
						options: [{ value: "a", label: "Replace it" }],
						default: null,
						multiple: false,
						allowOther: false,
					},
				],
			});
		return json({});
	}) as typeof fetch);
}

async function page(rows: unknown[], attention: Hub["attention"] = [], extra: Partial<Hub> = {}) {
	installPlanWorker();
	setFleet(parseMachines(FLEET));
	installGlobal("localStorage", { getItem: () => null, setItem: () => {} });
	const hub: Hub = { rows, attention, calls: [], ...extra };
	mockHub(hub);
	const h = mount();
	(globalThis.window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	});
	await h.render(
		<>
			<SessionsRoute active selected={null} onSelect={() => {}} />
			<StepUpDialog />
		</>,
	);
	await settle(40);
	return { h, hub };
}

const panels = (container: Element) => all(container, ".attn-panel");
const posts = (hub: Hub) => hub.calls.filter(c => c.method === "POST" && c.url.endsWith("/crew-answer"));

/** The light DOM has no implicit submission: submit the button's form the way a press would. */
async function press(button: Element | null) {
	const form = button?.closest("form");
	if (!form) throw new Error("press: no form");
	await act(async () => {
		form.dispatchEvent(
			new (globalThis.window as unknown as { Event: typeof Event }).Event("submit", {
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}

describe("needs-you state of a crew supervisor", () => {
	it("needsYou is true for decisions, alerts or trouble, and only on a supervisor row", () => {
		const base = supervisor() as unknown as HubSession;
		expect(needsYou(base)).toBe(true);
		const idle = supervisor({ decisions: [] }) as unknown as HubSession;
		expect(needsYou(idle)).toBe(false);
		const alert = supervisor({
			decisions: [],
			alerts: [{ kind: "watcher-silent", text: "no beat" }],
		}) as unknown as HubSession;
		expect(crewAttentionCount(alert)).toBe(1);
		expect(needsYou(alert)).toBe(true);
		const trouble = supervisor({
			decisions: [],
			trouble: [{ name: "m1", title: "Dev", kind: "stalled", note: "x", since: 1 }],
		}) as unknown as HubSession;
		expect(needsYou(trouble)).toBe(true);
		const member = row("m", { crew: crewOf("r1", "member", "m") }) as unknown as HubSession;
		expect(needsYou(member)).toBe(false);
	});

	it("pins an idle supervisor holding a decision, with the full question and its last work", async () => {
		const { h } = await page([supervisor(), row("plain")]);
		const pinned = all(h.container, 'tbody tr[data-pinned="true"]');
		expect(pinned).toHaveLength(1);
		expect(text(pinned[0])).toContain("Crew supervisor");
		expect(text(pinned[0])).toContain("Needs you");
		const panel = panels(h.container);
		expect(panel).toHaveLength(1);
		expect(panel[0].hasAttribute("open")).toBe(true);
		const body = text(panel[0]);
		expect(body).toContain("Waiting for you");
		expect(body).toContain("drop-column");
		expect(body).toContain("asked 10m ago");
		// Never cut short: the whole question, down to its last word.
		expect(body).toContain(LONG_QUESTION);
		expect(body).toContain(LAST_WORK.text);
		expect(text(h.container)).toContain("1 needs you");
	});

	it("lists alerts and stuck members in the panel", async () => {
		const { h } = await page([
			supervisor(
				{
					decisions: [],
					alerts: [{ kind: "watcher-silent", text: "The watcher has been silent for 4 minutes." }],
					trouble: [
						{
							name: "m1",
							title: "Backend developer",
							kind: "stalled",
							note: "tests hang",
							since: Math.floor(NOW / 1000) - 3600,
						},
					],
				},
				{},
			),
		]);
		const body = text(panels(h.container)[0]);
		expect(body).toContain("The watcher has been silent for 4 minutes.");
		expect(body).toContain("Backend developer");
		expect(body).toContain("stalled · 1h ago");
		expect(body).toContain("tests hang");
	});
});

describe("answering a decision", () => {
	it("posts the key with the text, and the Sent state survives a refetch while the key is still listed", async () => {
		const { h, hub } = await page([supervisor()]);
		const box = h.container.querySelector("textarea") as HTMLTextAreaElement;
		const send = () => byText(h.container, "button", "Send answer");
		expect(isDisabled(send())).toBe(true);
		await type(box, "keep it");
		expect(isDisabled(send())).toBe(false);
		await press(send());
		await settle(40);
		expect(posts(hub)).toHaveLength(1);
		expect(posts(hub)[0].url).toBe("/m/server/api/hub/sessions/sess-sup/crew-answer");
		expect(posts(hub)[0].body).toEqual({ key: "drop-column", text: "keep it" });
		const sentText = "Sent, waiting for the supervisor to record it.";
		expect(text(h.container)).toContain(sentText);
		// The send refetched the rows (the decision is still open): the note and the typed text are still there.
		const before = hub.calls.filter(c => c.url === "/api/hub/sessions").length;
		await settle(40);
		expect(hub.calls.filter(c => c.url === "/api/hub/sessions").length).toBeGreaterThanOrEqual(before);
		expect(text(h.container)).toContain(sentText);
		expect((h.container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("keep it");
		expect(isDisabled(send())).toBe(true);
	});

	it("keeps a typed draft in one box while another answer is sent and the rows refetch", async () => {
		const second = { ...DECISION, key: "name-it", question: "What should the flag be called?" };
		const { h, hub } = await page([supervisor({ decisions: [DECISION, second] })]);
		const boxes = () => all(h.container, "textarea") as HTMLTextAreaElement[];
		await type(boxes()[0], "half an answer");
		await type(boxes()[1], "use calc");
		const rows = hub.calls.filter(c => c.url === "/api/hub/sessions").length;
		await press(all(h.container, "button").filter(b => text(b) === "Send answer")[1]);
		await settle(40);
		expect(posts(hub)[0].body).toEqual({ key: "name-it", text: "use calc" });
		expect(hub.calls.filter(c => c.url === "/api/hub/sessions").length).toBeGreaterThan(rows);
		expect(boxes()[0].value).toBe("half an answer");
	});

	it("explains a disabled answer box when control is off", async () => {
		const { h } = await page([supervisor({}, { control: false })]);
		await type(h.container.querySelector("textarea"), "yes");
		expect(isDisabled(byText(h.container, "button", "Send answer"))).toBe(true);
		expect(text(h.container)).toContain("started without remote control");
	});

	it("answerProblem names every reason, and prune drops answers for decisions that left", () => {
		const live = { sessionId: "s", control: true as boolean | undefined };
		expect(answerProblem(live, "", null)).toBe("Type an answer.");
		expect(answerProblem(live, "ok", null)).toBeNull();
		expect(answerProblem({ sessionId: undefined, control: true }, "ok", null)).toContain("No supervisor session");
		expect(answerProblem({ ...live, control: false }, "ok", null)).toContain("remote control");
		expect(answerProblem(live, "ok", "Ada Server is unreachable")).toBe("Ada Server is unreachable");
		expect(answerProblem(live, "x".repeat(4001), null)).toContain("at most 4000");
		const open = openDecisionKeys([supervisor() as unknown as HubSession]);
		expect(open.has(answerKey("server", "r1", "drop-column"))).toBe(true);
		const kept = answerKey("server", "r1", "drop-column");
		const gone = answerKey("server", "r1", "other");
		expect(pruneAnswers({ [kept]: "a", [gone]: "b" }, open)).toEqual({ [kept]: "a" });
	});
});

describe("a run with no listed supervisor", () => {
	const run: HubCrewAttentionRun = {
		machine: "server",
		run: "r9",
		project: "sms",
		supervisorSessionId: null,
		supervisorLive: false,
		decisions: [DECISION],
		alerts: [{ kind: "supervisor-down", text: "The supervisor session is down." }],
		trouble: [],
		lastWork: LAST_WORK as HubCrewAttentionRun["lastWork"],
	};

	it("is its own pinned row, with its panel and an answer box that says why it can't send", async () => {
		const { h, hub } = await page([row("plain")], [run]);
		const pinned = all(h.container, 'tbody tr[data-pinned="true"]');
		expect(pinned).toHaveLength(1);
		expect(text(pinned[0])).toContain("r9: supervisor not running");
		expect(text(pinned[0])).toContain("sms");
		expect(text(pinned[0])).toContain("Ada Server");
		const body = text(panels(h.container)[0]);
		expect(body).toContain(LONG_QUESTION);
		expect(body).toContain("The supervisor session is down.");
		expect(body).toContain(LAST_WORK.text);
		await type(h.container.querySelector("textarea"), "keep it");
		expect(isDisabled(byText(h.container, "button", "Send answer"))).toBe(true);
		expect(text(h.container)).toContain("No supervisor session is running");
		expect(posts(hub)).toHaveLength(0);
		expect(text(h.container)).toContain("1 needs you");
	});

	it("is not added when the supervisor's own row is listed", () => {
		const rows = [supervisor() as unknown as HubSession];
		expect(attentionRows(rows, [{ ...run, run: "r1" }])).toEqual([]);
		expect(attentionRows(rows, [run])).toHaveLength(1);
		expect(attentionRows(rows, [{ ...run, decisions: [], alerts: [] }])).toEqual([]);
	});

	it("counts in the subtitle", () => {
		const stray = attentionRows([], [run]);
		expect(sessionsSubtitle(stray, [{ id: "server", name: "Ada Server", ok: true }])).toContain("1 needs you");
	});
});

describe("one panel per session", () => {
	it("renders a needs-you member once even though it is top-level and also listed in its group", async () => {
		const rows = [
			supervisor({ lanes: [lane("m2", { sessionId: "sess-m2" })], decisions: [] }),
			row("m2", { inputRequired: true, crew: crewOf("r1", "member", "m2", { title: "QA engineer" }) }),
		];
		const { h } = await page(rows);
		expect(h.container.querySelector(".crew-members")).not.toBeNull();
		expect(text(h.container.querySelector(".crew-members") as Element)).toContain("m2");
		const mine = panels(h.container).filter(p => p.getAttribute("data-session") === "sess-m2");
		expect(mine).toHaveLength(1);
		expect(panels(h.container)).toHaveLength(1);
	});
});

describe("a session asking a question", () => {
	it("shows its question in the panel, fetched only for needs-you rows", async () => {
		const { h, hub } = await page([
			row("a", { inputRequired: true, waitingSince: NOW - 60_000, waitingObserved: true }),
			row("b"),
		]);
		const panel = panels(h.container);
		expect(panel).toHaveLength(1);
		expect(text(panel[0])).toContain("Which plan?");
		expect(hub.calls.filter(c => c.method === "GET" && c.url.endsWith("/sessions/sess-a/ask"))).toHaveLength(1);
		expect(hub.calls.some(c => c.url.includes("sess-b"))).toBe(false);
	});
});

describe("a person's session", () => {
	it("never asks for the owner's crew-attention list", async () => {
		const me = { owner: false, name: "Sam", grants: [] };
		const { hub } = await page([row("plain")], [], { me });
		expect(hub.calls.some(c => c.url === "/api/hub/crew-attention")).toBe(false);
	});
});

describe("an older hub", () => {
	it("renders rows without the new fields exactly as before, with the attention endpoint missing", async () => {
		const legacy = row("sup", {
			sessionName: "Crew supervisor",
			crew: crewOf("r1", "supervisor", "supervisor", {
				summary: { supervisorSessionId: "sess-sup", lanes: [lane("m1")], queued: [] },
			}),
		});
		const { h } = await page([legacy, row("plain")], "older");
		expect(panels(h.container)).toHaveLength(0);
		expect(all(h.container, 'tbody tr[data-pinned="true"]')).toHaveLength(0);
		expect(text(h.container)).toContain("0 working · 2 idle");
		expect(text(h.container)).not.toContain("needs you");
		expect(text(h.container)).not.toContain("Waiting for you");
		expect(h.container.querySelector(".crew-members")).not.toBeNull();
	});
});

describe("status note in lane lines", () => {
	it("drops a leading token equal to the lane's branch", () => {
		expect(laneNote("feat/m1 abc1234 tests green", "feat/m1")).toBe("abc1234 tests green");
		expect(laneNote("feat/m1", "feat/m1")).toBeNull();
		expect(laneNote("feat/m1x abc", "feat/m1")).toBe("feat/m1x abc");
		expect(laneNote("writing tests", "feat/m1")).toBe("writing tests");
		expect(laneNote("feat/m1 abc", null)).toBe("feat/m1 abc");
		expect(laneNote("  ", "feat/m1")).toBeNull();
		expect(laneNote(null, "feat/m1")).toBeNull();
	});

	it("shows the lane line without the repeated branch", async () => {
		const status = {
			state: "review",
			note: "feat/m1 abc1234 tests green",
			updatedAt: new Date(NOW - 60_000).toISOString(),
		};
		const { h } = await page([supervisor({ lanes: [lane("m1", { status })], decisions: [] }), row("plain")]);
		const lanes = text(h.container.querySelector(".crew-lanes") as Element);
		expect(lanes).toContain("abc1234 tests green");
		expect(lanes.split("feat/m1").length - 1).toBe(1);
	});
});

describe("the strip at the top of the open drawer", () => {
	const tab = (h: ReturnType<typeof mount>, label: string) => byText(h.body, "[role=tab]", label);
	async function drawer(rows: unknown[], selected: string, extra: Partial<Hub> = {}) {
		installPlanWorker();
		setFleet(parseMachines(FLEET));
		const hub: Hub = { rows, attention: [], calls: [], ...extra };
		mockHub(hub);
		const h = mount();
		(globalThis.window as unknown as Record<string, unknown>).matchMedia = () => ({
			matches: true,
			addEventListener() {},
			removeEventListener() {},
		});
		installGlobal("localStorage", { getItem: () => null, setItem: () => {} });
		const view = (id: string | null) => <SessionsRoute active selected={id} onSelect={() => {}} />;
		await h.render(view(selected));
		await settle(40);
		return { h, hub, view };
	}
	const asking = () => [row("a", { inputRequired: true, waitingSince: NOW - 60_000, waitingObserved: true })];
	const strips = (h: ReturnType<typeof mount>) => all(h.body, ".sd-attn");
	const selectedTab = (h: ReturnType<typeof mount>) =>
		text(h.body.querySelector('[role=tab][aria-selected="true"]') as Element);

	it("sits inside the drawer, above the tabs, and shows the question on every tab", async () => {
		const { h } = await drawer(asking(), "sess-a");
		expect(strips(h)).toHaveLength(1);
		const dialog = h.body.querySelector('[role="dialog"]') as Element;
		expect(dialog.contains(strips(h)[0])).toBe(true);
		const tabList = dialog.querySelector('[role="tablist"]') as Element;
		// The strip comes before the tab list in the drawer.
		expect(strips(h)[0].compareDocumentPosition(tabList) & 4).toBe(4);
		for (const label of ["Summary", "Controls", "Instructions"]) {
			await click(tab(h, label));
			await settle(20);
			expect(selectedTab(h)).toContain(label);
			expect(strips(h)).toHaveLength(1);
			expect(dialog.contains(strips(h)[0])).toBe(true);
			expect(text(strips(h)[0])).toContain("Which plan?");
		}
		// One strip per drawer: the table's own panel is not drawn for the row the drawer shows.
		expect(h.container.querySelector(".attn-panel")).toBeNull();
	});

	it("has no form of its own; Answer on another tab switches to Summary, where the drawer's form is", async () => {
		const { h } = await drawer(asking(), "sess-a");
		expect(strips(h)[0].querySelector("form")).toBeNull();
		expect(byText(strips(h)[0], "button", "Answer")).toBeNull();
		expect(text(strips(h)[0])).toContain("Answer below.");
		await click(tab(h, "Controls"));
		await settle(20);
		expect(text(strips(h)[0])).toContain("Answer on the Summary tab.");
		await click(byText(strips(h)[0], "button", "Answer"));
		await settle(20);
		expect(selectedTab(h)).toContain("Summary");
		expect(all(h.body, ".sd-ask")).toHaveLength(1);
	});

	it("carries a supervisor's decisions and their answer box on the Controls tab", async () => {
		const { h, hub } = await drawer([supervisor()], "sess-sup");
		await click(tab(h, "Controls"));
		await settle(20);
		const dialog = h.body.querySelector('[role="dialog"]') as Element;
		expect(strips(h)).toHaveLength(1);
		expect(dialog.contains(strips(h)[0])).toBe(true);
		expect(text(strips(h)[0])).toContain(LONG_QUESTION);
		const box = strips(h)[0].querySelector("textarea") as HTMLTextAreaElement;
		await type(box, "keep it");
		await press(byText(strips(h)[0], "button", "Send answer"));
		await settle(40);
		expect(posts(hub)[0].body).toEqual({ key: "drop-column", text: "keep it" });
		expect(text(strips(h)[0])).toContain("Sent, waiting for the supervisor to record it.");
		expect(h.container.querySelector(".attn-panel")).toBeNull();
	});

	it("shows the whole question read-only: text blocks, lists, tables, code, then each field with its options", async () => {
		const field = (name: string, label: string, options: string[]) => ({
			name,
			type: "radio",
			label,
			required: true,
			options: options.map(o => ({ value: o, label: o })),
			default: null,
			multiple: false,
			allowOther: true,
		});
		const ask = {
			open: true,
			askId: "ask-rich",
			fields: [field("decision", "Decision", ["Delete it", "Keep it"]), field("when", "When", ["Now", "Later"])],
			layout: [
				{ kind: "text", text: "May I delete the legacy column?" },
				{ kind: "list", ordered: false, items: ["used by one report", "unused for 90 days"] },
				{ kind: "field", name: "decision" },
				{ kind: "table", header: ["Plan"], rows: [["fast"], ["safe"]] },
				{ kind: "code", text: "ALTER TABLE t\n DROP COLUMN c" },
				{ kind: "text", text: "<img src=x onerror=alert(1)>" },
				{ kind: "field", name: "when" },
			],
		};
		const { h } = await drawer(asking(), "sess-a", { ask });
		await click(tab(h, "Controls"));
		await settle(20);
		const strip = strips(h)[0];
		const dialog = h.body.querySelector('[role="dialog"]') as Element;
		expect(dialog.contains(strip)).toBe(true);
		const shown = text(strip);
		for (const part of [
			"May I delete the legacy column?",
			"used by one report",
			"unused for 90 days",
			"Decision",
			"Delete it",
			"Keep it",
			"safe",
			"When",
			"Now",
			"Later",
			"Other…",
			"<img src=x onerror=alert(1)>",
		])
			expect(shown).toContain(part);
		expect(strip.querySelector("pre.sd-qcode")?.textContent).toBe("ALTER TABLE t\n DROP COLUMN c");
		expect(strip.querySelector("img, form, input")).toBeNull();
		// Reading order follows the layout: the text first, the field where the agent put it.
		expect(shown.indexOf("May I delete")).toBeLessThan(shown.indexOf("Decision"));
		expect(shown.indexOf("Decision")).toBeLessThan(shown.indexOf("When"));
	});

	it("keeps an unfinished answer when the form moves from the row to the drawer", async () => {
		const { h, view } = await drawer(asking(), "sess-a");
		await h.render(view(null));
		await settle(40);
		await click(all(h.container, '.attn-panel input[type="radio"]')[0]);
		await h.render(view("sess-a"));
		await settle(40);
		const radio = h.body.querySelector('.sd-ask input[type="radio"]') as HTMLInputElement;
		expect(radio.checked).toBe(true);
	});
});

describe("a crew session waiting in its terminal", () => {
	it("shows the dialog text for a member, as for any other row", async () => {
		const terminal = {
			available: true,
			waiting: { kind: "confirm", line: "Allow the edit to calc.py? (y/n)", observedAt: "2026-11-28T10:00:00Z" },
		};
		const { h } = await page([row("m3", { terminal, crew: crewOf("r1", "member", "m3") })]);
		const panel = panels(h.container);
		expect(panel).toHaveLength(1);
		expect(text(panel[0])).toContain("Allow the edit to calc.py? (y/n)");
	});
});

describe("delivery of a decision answer", () => {
	const second = { ...DECISION, key: "name-it", question: "What should the flag be called?" };
	const buttons = (h: ReturnType<typeof mount>, label: string) =>
		all(h.container, "button").filter(b => text(b) === label);

	it("shows why sending is off before anything is typed", async () => {
		const { h } = await page([supervisor({}, { control: false })]);
		expect(text(h.container)).toContain("started without remote control");
	});

	it("says so upfront when no supervisor session runs", async () => {
		const { h } = await page([], [{ ...STRAY, decisions: [DECISION] }]);
		expect(text(h.container)).toContain("No supervisor session is running");
	});

	it("offers Resend after ten quiet minutes; a failing resend shows its error and keeps the draft", async () => {
		const { h, hub } = await page([supervisor({ decisions: [DECISION, second] })], [], {
			answer: () => json({ state: "pending" }, 202),
		});
		const boxes = () => all(h.container, "textarea") as HTMLTextAreaElement[];
		await type(boxes()[0], "keep it");
		await type(boxes()[1], "use calc");
		await press(buttons(h, "Send answer")[0]);
		await settle(40);
		expect(text(h.container)).toContain("Sent, waiting for the supervisor to record it.");
		expect(buttons(h, "Resend")).toHaveLength(0);
		// Ten minutes later a refetch (here: the other answer going out) still lists the decision.
		const later = Date.now() + 11 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(later);
		hub.answer = () => json({ state: "admitted" });
		await press(buttons(h, "Send answer")[1]);
		await settle(40);
		expect(text(h.container)).toContain("Not recorded yet; the supervisor may be busy.");
		hub.answer = () => json({ error: "the supervisor session is not reachable" }, 502);
		const before = posts(hub).length;
		await click(buttons(h, "Resend")[0]);
		await settle(40);
		expect(posts(hub).length).toBe(before + 1);
		// The same key and text again: the hub derives the message id from them, so this cannot double.
		expect(posts(hub)[before].body).toEqual({ key: "drop-column", text: "keep it" });
		expect(text(h.container)).toContain("Not confirmed");
		expect((all(h.container, "textarea") as HTMLTextAreaElement[])[0].value).toBe("keep it");
	});

	it("shows a refused answer and keeps the draft so it can be sent again", async () => {
		const { h } = await page([supervisor()], [], { answer: () => json({ state: "failed", reason: "session busy" }) });
		await type(h.container.querySelector("textarea"), "keep it");
		await press(buttons(h, "Send answer")[0]);
		await settle(40);
		expect(text(h.container)).toContain("Failed: session busy");
		expect(text(h.container)).not.toContain("Sent, waiting");
		expect((h.container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("keep it");
		expect(isDisabled(buttons(h, "Send answer")[0])).toBe(false);
	});
});

describe("text from the hub", () => {
	it("renders a decision question as text, never as markup", async () => {
		const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script><b>bold</b>';
		const { h } = await page([supervisor({ decisions: [{ ...DECISION, question: payload }] })]);
		const panel = panels(h.container)[0];
		expect(text(panel)).toContain(payload);
		expect(panel.querySelector("img, script, b")).toBeNull();
	});
});

const STRAY: HubCrewAttentionRun = {
	machine: "server",
	run: "r7",
	project: "sms",
	supervisorSessionId: null,
	supervisorLive: false,
	decisions: [],
	alerts: [],
	trouble: [],
	lastWork: null,
};

describe("the hub's step-up on a decision answer", () => {
	const needsCode = (body: Record<string, unknown> | null, after: () => Response) =>
		body?.code ? after() : json(challengeBody("Send an answer to the supervisor"), 428);
	const send = (h: ReturnType<typeof mount>) => byText(h.container, "button", "Send answer");
	const draft = (h: ReturnType<typeof mount>) => (h.container.querySelector("textarea") as HTMLTextAreaElement).value;

	it("asks for the code, sends the same body with it, and ends up Sent with the draft kept throughout", async () => {
		const { h, hub } = await page([supervisor()], [], {
			answer: body => needsCode(body, () => json({ state: "admitted", messageId: "crew-abc" })),
		});
		await type(h.container.querySelector("textarea"), "keep it");
		await press(send(h));
		await settle(40);
		expect(text(h.body)).toContain("Confirm this change");
		expect(text(h.body)).toContain("Send an answer to the supervisor");
		expect(text(h.container)).toContain("Waiting for your confirmation code");
		expect(draft(h)).toBe("keep it");
		expect(text(h.container)).not.toContain("Sent, waiting");
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle(40);
		expect(posts(hub)).toHaveLength(2);
		expect(posts(hub)[0].body).toEqual({ key: "drop-column", text: "keep it" });
		expect(posts(hub)[1].body).toEqual({
			key: "drop-column",
			text: "keep it",
			stepUpId: "a1b2c3d4e5f60718",
			code: "123456",
		});
		expect(text(h.container)).toContain("Sent, waiting for the supervisor to record it.");
		expect(text(h.body)).not.toContain("Confirm this change");
		expect(draft(h)).toBe("keep it");
	});

	it("shows a wrong code's reason in the dialog, keeps the draft, and says nothing was sent when cancelled", async () => {
		const { h } = await page([supervisor()], [], {
			answer: body =>
				needsCode(body, () =>
					json({ error: "That code is not right. 2 tries left.", reason: "wrong_code", tries_left: 2 }, 403),
				),
		});
		await type(h.container.querySelector("textarea"), "keep it");
		await press(send(h));
		await settle(40);
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "000000");
		await click(byText(h.body, "button", "Confirm"));
		await settle(40);
		expect(text(h.body)).toContain("That code is not right. 2 tries left.");
		expect(text(h.container)).not.toContain("Sent, waiting");
		expect(draft(h)).toBe("keep it");
		await click(byText(h.body, "button", "Cancel"));
		await settle(40);
		expect(text(h.container)).toContain("Cancelled. Nothing was sent");
		expect(draft(h)).toBe("keep it");
		expect(isDisabled(send(h))).toBe(false);
	});

	it("shows a refusal that no code can fix next to the decision, keeping the draft", async () => {
		const { h } = await page([supervisor()], [], {
			answer: body =>
				needsCode(body, () =>
					json({ error: "The decision changed while you confirmed.", reason: "stale_version" }, 403),
				),
		});
		await type(h.container.querySelector("textarea"), "keep it");
		await press(send(h));
		await settle(40);
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle(40);
		expect(text(h.body)).not.toContain("Confirm this change");
		expect(text(h.container)).toContain("The decision changed while you confirmed.");
		expect(text(h.container)).not.toContain("Sent, waiting");
		expect(draft(h)).toBe("keep it");
	});
});

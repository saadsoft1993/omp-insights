import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import App from "../src/client/App";
import { resetFleetForTests } from "../src/client/app/machine";
import { resetHubForTests } from "../src/client/data/hub-presence";
import { resetPairingForTests } from "../src/client/data/pairing";
import { resetListenerScopeForTests } from "../src/client/data/listener-store";
import { clearQueryCache } from "../src/client/data/query-store";
import { cfAskFields, listenerScopeOf } from "../src/client/data/listener-scope";
import type { AskField } from "../src/client/data/session-ask";
import { DevicesRoute } from "../src/client/routes/DevicesRoute";
import { ASK_FIELDS, INBOX_ITEM, installCfHub, json } from "./helpers/cf-hub";
import { all, byText, click, installGlobal, mount, settle, text, unmount } from "./helpers/memory-dom";

/**
 * Plan B6 step 2c. Through Cloudflare the hub answers only the routes in its R1 list: the pages must load with no error
 * banner, answer what can be answered, and say "Answer this from the tailnet" where a form or control is not on offer.
 */
const CF_ME = { owner: true, listenerScope: "cf" };
const NOTE = "Answer this from the tailnet.";

/** The hub's R1 list as the pages use it (mirrors `CF_ROUTES`; every other hub route answers 403). */
function r1(method: string, rawPath: string): boolean {
	const path = rawPath.replace(/^\/m\/[a-z][a-z0-9-]*/, "");
	if (method === "GET")
		return (
			/^\/api\/hub\/(version|me|me\/prefs|sessions|machines|inbox|held)$/.test(path) ||
			/^\/api\/hub\/sessions\/[^/]+\/(ask|brief|session-info|plan-review|message-status)$/.test(path)
		);
	// The hub's CfHandler refuses every POST under /m/<machine>/: a POST is allowed only on the unprefixed route.
	return method === "POST" && /^\/api\/hub\/sessions\/[^/]+\/(ask-answer|plan-answer)$/.test(rawPath);
}

beforeEach(() => {
	resetListenerScopeForTests();
	resetPairingForTests();
	resetFleetForTests();
	resetHubForTests();
	clearQueryCache();
});

afterEach(async () => {
	await unmount();
	resetListenerScopeForTests();
	resetPairingForTests();
	resetFleetForTests();
	resetHubForTests();
	clearQueryCache();
	vi.restoreAllMocks();
});

function at(hash: string) {
	const location = { hash, pathname: "/", search: "" };
	installGlobal("location", location);
	Object.defineProperty(window, "location", { configurable: true, value: location });
	installGlobal("history", { replaceState: () => {}, pushState: () => {} });
	installGlobal(
		"EventSource",
		class {
			set onmessage(_listener: unknown) {}
			close() {}
		},
	);
	(globalThis.window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	});
}

const answerOk = (method: string, path: string) =>
	method === "POST" && path.endsWith("/ask-answer")
		? json({ state: "admitted" })
		: method === "POST" && path.endsWith("/plan-answer")
			? json({ outcome: "accepted" })
			: undefined;

async function open(hash: string, inbox: unknown[] = []) {
	const view = mount();
	const hub = installCfHub({ allow: r1, me: CF_ME, inbox, handle: answerOk });
	at(hash);
	await view.render(<App />);
	await settle(80);
	return { view, hub };
}

function submit(form: Element): Promise<void> {
	return act(async () => {
		form.dispatchEvent(
			new (globalThis.window as unknown as { Event: typeof Event }).Event("submit", {
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}

/** The open session drawer (earlier tests' portals can linger in the body). */
const drawer = (root: Element, name: string): Element => {
	const found = all(root, "[role=dialog]").find(d => text(d).includes(name));
	expect(found).toBeTruthy();
	return found as Element;
};

const noBanner = (root: Element) => {
	expect(all(root, '[role="alert"]')).toHaveLength(0);
	expect(text(root)).not.toContain("forbidden");
};

describe("the Cloudflare listener scope", () => {
	it("reads the scope from me", () => {
		expect(listenerScopeOf({ owner: true, listenerScope: "cf" })).toBe("cf");
		expect(listenerScopeOf({ owner: true, listenerScope: "tailnet" })).toBe("tailnet");
		expect(listenerScopeOf({ owner: true })).toBeNull();
		expect(listenerScopeOf({ listenerScope: "nope" })).toBeNull();
		expect(listenerScopeOf(null)).toBeNull();
	});

	it("drops free-text fields and 'other', and blocks a question that needs free text", () => {
		const choice = ASK_FIELDS[0] as unknown as AskField;
		const free = { ...choice, name: "why", type: "textarea", options: [], required: false } as AskField;
		const kept = cfAskFields([{ ...choice, allowOther: true } as AskField, free]);
		expect(kept.blocked).toBe(false);
		expect(kept.fields.map(f => f.name)).toEqual(["choice"]);
		expect(kept.fields[0].allowOther).toBe(false);
		expect(cfAskFields([choice, { ...free, required: true } as AskField]).blocked).toBe(true);
	});
});

describe("Sessions through Cloudflare", () => {
	it("loads the list and a Summary drawer with no error banner, and offers no terminal or instructions", async () => {
		const { view, hub } = await open("#/sessions/sess-ask");
		noBanner(view.body);
		const tabs = all(view.body, '[role="tab"]').map(t => text(t));
		expect(tabs.some(t => t.startsWith("Summary"))).toBe(true);
		expect(tabs.some(t => t.startsWith("Terminal") || t.startsWith("Instructions"))).toBe(false);
		expect(text(view.body)).toContain("Which plan?");
		expect(hub.requests.filter(r => r.startsWith("POST"))).toEqual([]);
	});

	it("sends no message box or commands on Controls, and says why", async () => {
		const { view } = await open("#/sessions/sess-ask");
		await click(byText(view.body, '[role="tab"]', "Controls"));
		await settle(40);
		noBanner(view.body);
		expect(text(view.body)).toContain(NOTE);
		expect(byText(view.body, "button", "Kill…")).toBeNull();
	});

	it("shows the question as text with the tailnet note for a session on another machine", async () => {
		const { view } = await open("#/sessions/sess-mac?m=macbook");
		noBanner(view.body);
		expect(text(view.body)).toContain("Which plan?");
		expect(text(view.body)).toContain(NOTE);
		expect(all(view.body, ".sd-ask")).toHaveLength(0);
	});
});

describe("Answers through Cloudflare", () => {
	it("approves a plan on this machine through an unprefixed URL the hub accepts", async () => {
		const { view, hub } = await open("#/sessions/sess-plan");
		const panel = drawer(view.body, "Session plan");
		await click(byText(panel, '[role="tab"]', "Plan to approve"));
		await settle(60);
		noBanner(panel);
		await click(byText(panel, ".plan-actions button", "Approve and execute"));
		await settle(20);
		const confirm = all(view.body, "[role=dialog]").find(d => text(d).includes("Approve and execute") && d !== panel);
		expect(confirm).toBeTruthy();
		await click((confirm as Element).querySelector("button[data-variant=primary]"));
		await settle(40);
		const sent = hub.calls.filter(c => c.method === "POST");
		expect(sent.map(c => c.path)).toEqual(["/api/hub/sessions/sess-plan/plan-answer"]);
		expect(sent[0].body).toMatchObject({ reviewId: "rev-1", choice: "execute" });
		expect(text(view.body)).not.toContain("forbidden");
	});

	it("answers a choice in the drawer through an unprefixed URL the hub accepts", async () => {
		const { view, hub } = await open("#/sessions/sess-ask");
		const form = drawer(view.body, "Session ask").querySelector(".sd-ask") as Element;
		await click(all(form, 'input[type="radio"]')[0]);
		await submit(form);
		await settle();
		const sent = hub.calls.filter(c => c.method === "POST");
		expect(sent.map(c => c.path)).toEqual(["/api/hub/sessions/sess-ask/ask-answer"]);
		noBanner(view.body);
	});
});

describe("Inbox through Cloudflare", () => {
	it("answers a question on this machine from its card", async () => {
		const { view, hub } = await open("#/inbox", [INBOX_ITEM()]);
		await click(byText(view.container, '[role="tab"]', "Inbox items"));
		await settle(60);
		noBanner(view.container);
		const form = view.container.querySelector(".sd-ask") as Element;
		expect(form).toBeTruthy();
		await click(all(form, 'input[type="radio"]')[0]);
		await submit(form);
		await settle();
		const sent = hub.calls.filter(c => c.method === "POST");
		expect(sent).toHaveLength(1);
		expect(sent[0].path).toBe("/api/hub/sessions/sess-ask/ask-answer");
		expect(sent[0].body).toMatchObject({ askId: "ask-1", answers: { choice: { value: "a" } } });
	});

	it("shows the tailnet note and no form for a card on another machine", async () => {
		const item = INBOX_ITEM({ id: "i3", machine: "macbook", machineName: "Ada MacBook", session: "sess-mac" });
		const { view } = await open("#/inbox", [item]);
		await click(byText(view.container, '[role="tab"]', "Inbox items"));
		await settle(60);
		noBanner(view.container);
		expect(text(view.container)).toContain(NOTE);
		expect(all(view.container, ".sd-ask")).toHaveLength(0);
	});
});

describe("Devices", () => {
	it("labels a Cloudflare browser", async () => {
		const answer = {
			devices: [
				{
					id: "cccccccc",
					scope: "cf",
					label: "Safari on iPhone",
					pairedAt: 1,
					expiresAt: null,
					auto: false,
					current: false,
				},
			],
			autoPair: false,
			scope: "tailnet",
			canLink: true,
		};
		vi.spyOn(globalThis, "fetch").mockImplementation((async () => json(answer)) as typeof fetch);
		const h = mount();
		await h.render(<DevicesRoute active />);
		await settle();
		expect(text(h.container)).toContain("Cloudflare");
	});
});

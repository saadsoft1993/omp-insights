import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ExpiryBanner } from "../src/client/app/ExpiryBanner";
import { PairScreen } from "../src/client/app/PairScreen";
import { Shell } from "../src/client/app/Shell";
import { audienceAllows, NAV, shortcutSection, type NavItem } from "../src/client/app/nav";
import { resetFleetForTests } from "../src/client/app/machine";
import { resetHubForTests } from "../src/client/data/hub-presence";
import { noteUnauthorized, resetPairingForTests } from "../src/client/data/pairing";
import {
	auditAction,
	eventDetail,
	endingLine,
	expiryField,
	expiryOptions,
	loginProblem,
	pktClock,
	scopeLabel,
	sharedLine,
	timeLeft,
} from "../src/client/data/people";
import { clearQueryCache } from "../src/client/data/query-store";
import { ActivityRoute } from "../src/client/routes/ActivityRoute";
import { SessionsRoute } from "../src/client/routes/SessionsRoute";
import { installGlobal, mount, settle, text, unmount, all } from "./helpers/memory-dom";
import { json, mockHub } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await unmount();
	resetPairingForTests();
	resetFleetForTests();
	resetHubForTests();
});

const PERSON = {
	id: "p1",
	name: "Sam Taylor",
	login: "sam@example.com",
	grants: [
		{ id: "g1", role: "Manager", scope: "project:sms", permissions: ["watch", "stop"], expiresAt: 1_796_028_800 },
	],
	warnMinutes: 15,
	ending: [{ scope: "project:sms", endsInMinutes: 15, message: "Your access to project:sms ends in 15 minutes." }],
};

describe("expiry banner (AC-6.4)", () => {
	it("tells a person their access ends soon, in the scope's words", async () => {
		mockHub(() => PERSON);
		const h = mount();
		await h.render(<ExpiryBanner />);
		await settle();
		expect(text(h.container.querySelector('[role="status"]') as Element)).toBe(
			"Your access to Project: sms ends in 15 minutes.",
		);
	});

	it("shows nothing for the owner, or when no grant is near its end", async () => {
		mockHub(() => ({ owner: true }));
		const h = mount();
		await h.render(<ExpiryBanner />);
		await settle();
		expect(h.container.querySelector('[role="status"]')).toBeNull();
		await unmount();
		clearQueryCache();
		mockHub(() => ({ ...PERSON, ending: [] }));
		const next = mount();
		await next.render(<ExpiryBanner />);
		await settle();
		expect(next.container.querySelector('[role="status"]')).toBeNull();
	});
});

describe("My activity", () => {
	it("shows what is shared with the person, the ending notice and their own lines", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? PERSON
				: {
						lines: [
							{
								time: "2026-11-26T13:42:00+00:00",
								action: "stop",
								outcome: "ok",
								person: "sam@example.com",
								sessionId: "01a1e593abc",
								machine: "server",
							},
						],
						events: [],
					},
		);
		const h = mount();
		await h.render(<ActivityRoute active />);
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Signed in as Sam Taylor (sam@example.com).");
		expect(shown).toContain("Project: sms as Manager");
		expect(shown).toContain("Your access to Project: sms ends in 15 minutes.");
		expect(shown).toContain("26 Nov, 18:42 PKT");
		expect(shown).toContain("server · 01a1e593");
	});

	it("says nothing is shared when the person has no grants", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? { ...PERSON, grants: [], ending: [], empty: "Nothing is shared with you right now." }
				: { lines: [], events: [] },
		);
		const h = mount();
		await h.render(<ActivityRoute active />);
		await settle();
		expect(text(h.container)).toContain("Nothing is shared with you right now.");
		expect(text(h.container)).toContain("Nothing yet");
	});

	it("shows the hub's words when it refuses (paused or permission denied)", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? json({ error: "Access is paused by the owner." }, 403)
				: json({ error: "Access is paused by the owner." }, 403),
		);
		const h = mount();
		await h.render(<ActivityRoute active />);
		await settle();
		const alerts = all(h.container, '[role="alert"]').map(a => text(a));
		expect(alerts.some(a => a.includes("Access is paused by the owner."))).toBe(true);
	});
});

describe("navigation for a person", () => {
	const items = NAV.flatMap(g => g.items);
	const find = (id: string) => items.find(i => i.id === id) as NavItem;

	it("hides the owner's pages and keeps Sessions and My activity", () => {
		const person = { reports: new Set<string>(), person: true, screens: { audit: false, settings: false } };
		expect(audienceAllows(find("sessions"), person)).toBe(true);
		expect(audienceAllows(find("activity"), person)).toBe(true);
		for (const id of ["devices", "machines", "overview", "costs", "digest"])
			expect(audienceAllows(find(id), person)).toBe(false);
		expect(shortcutSection("m", true, true, person)).toBeUndefined();
	});

	it("shows the owner everything except My activity", () => {
		const owner = { reports: new Set<string>() };
		expect(audienceAllows(find("activity"), owner)).toBe(false);
		expect(audienceAllows(find("settings"), owner)).toBe(true);
		expect(audienceAllows(find("history"), owner)).toBe(true);
	});

	it("lists People & settings for a person only when a grant gives them Audit or Settings", () => {
		const base = { reports: new Set<string>(), person: true };
		const settings = find("settings");
		expect(settings.visible?.({ ...base, screens: { audit: false, settings: false } })).toBe(false);
		expect(settings.visible?.({ ...base, screens: { audit: true, settings: false } })).toBe(true);
		expect(settings.visible?.({ ...base, screens: { audit: false, settings: true } })).toBe(true);
		expect(settings.visible?.({ reports: new Set() })).toBe(true);
	});

	it("the shell lists only a person's pages, and the banner shows above them", async () => {
		const h = mount();
		const values = new Map<string, string>();
		installGlobal("localStorage", {
			getItem: (k: string) => values.get(k) ?? null,
			setItem: (k: string, v: string) => values.set(k, v),
		});
		Object.defineProperty(window, "scrollTo", { configurable: true, value: () => {} });
		mockHub(call => (call.url === "/api/hub/me" ? PERSON : undefined));
		await h.render(
			<Shell section="sessions" onSectionChange={() => {}} range="24h" onRangeChange={() => {}}>
				Content
			</Shell>,
		);
		await settle(60);
		const labels = all(h.container, ".nav-row-label").map(l => text(l));
		expect(labels).toContain("Sessions");
		expect(labels).toContain("My activity");
		expect(labels).not.toContain("Devices");
		expect(text(h.container.querySelector(".expiry-banner") as Element)).toContain("ends in 15 minutes");
	});
});

describe("Pair screen for a person", () => {
	async function refuse(body: unknown, status = 401) {
		await noteUnauthorized(new Response(JSON.stringify(body), { status }));
	}

	it("tells a person whose browser was paired for someone else to ask for a new link (AC-3.3)", async () => {
		const h = mount();
		await refuse({
			error: "This browser was paired for someone else. Ask Alex Morgan for a new pairing link.",
			pairing: true,
		});
		await h.render(<PairScreen />);
		expect(text(h.container)).toContain(
			"This browser was paired for someone else. Ask Alex Morgan for a new pairing link.",
		);
		expect(text(h.container)).toContain("Ask the hub owner for a pairing link made for your Tailscale login.");
		expect(text(h.container)).not.toContain("serve.py --pair");
		expect(text(h.container)).not.toContain("Casey");
	});

	it("falls back to the hub owner when the hub gives no words", async () => {
		const h = mount();
		await refuse({ pairing: true });
		await h.render(<PairScreen />);
		expect(text(h.container)).toContain("Ask the hub owner for a pairing link.");
		expect(text(h.container)).not.toContain("Casey");
	});

	it("keeps the owner's steps for a plain 401", async () => {
		const h = mount();
		await refuse({ error: "not paired" });
		await h.render(<PairScreen />);
		expect(text(h.container)).toContain("serve.py --pair");
	});
});

describe("person-facing wording", () => {
	it("says the scope and the end in PRD A's words", () => {
		expect(scopeLabel("all")).toBe("Everything");
		expect(scopeLabel("machine:macbook")).toBe("Machine: macbook");
		expect(scopeLabel("session:server/01a1e593")).toBe("Session: 01a1e593 on server");
		expect(endingLine("project:sms", 1)).toBe("Your access to Project: sms ends in 1 minute.");
		expect(sharedLine("Sam Taylor", "Manager", null)).toBe("Shared with Sam Taylor (Manager) with no end date.");
		expect(sharedLine("Sam Taylor", "Manager", 1_796_000_000)).toMatch(
			/^Shared with Sam Taylor \(Manager\) until \d\d:\d\d PKT\.$/,
		);
		expect(pktClock(0)).toBe("05:00 PKT");
	});

	it("measures time left and builds the expiry fields", () => {
		expect(timeLeft(null, 0)).toBe("no end");
		expect(timeLeft(100, 100)).toBe("ended");
		expect(timeLeft(1000 + 90 * 60, 1000)).toBe("1h 30m left");
		expect(timeLeft(1000 + 30 * 60, 1000)).toBe("30 minutes left");
		expect(expiryField("default")).toEqual({});
		expect(expiryField("none")).toEqual({ expiry_min: null });
		expect(expiryField("60")).toEqual({ expiry_min: 60 });
		expect(expiryOptions(480)[0]).toEqual({ value: "default", label: "Default (8 hours)" });
		expect(expiryOptions(null)[0]?.label).toBe("Default (no expiry)");
	});

	it("validates a login the way the hub does", () => {
		expect(loginProblem("", [])).toBe("Enter a Tailscale login, for example name@example.com.");
		expect(loginProblem("name@", [])).toBe("Enter a Tailscale login, for example name@example.com.");
		expect(loginProblem("*@example.com", [])).toBe("Enter a Tailscale login, for example name@example.com.");
		expect(loginProblem("a@example.com", [])).toBeNull();
		expect(loginProblem("A@Example.com", [{ login: "a@example.com" } as never])).toBe(
			"This Tailscale login is already in the list.",
		);
	});

	it("keeps a security event's detail to who, what and when", () => {
		const detail = eventDetail({
			time: "2026-11-26T13:00:00+00:00",
			event: "grant-create",
			actor: "Casey",
			person: "Sam Taylor",
			role: "Manager",
			scope: "all",
			permissions: ["watch", "stop"],
			expiresAt: "2026-11-26T22:57:18Z",
			label: "-",
			n: 4,
		} as never);
		expect(detail).toBe("person: Sam Taylor · role: Manager · scope: all · 2 permissions · ends 27 Nov, 03:57 PKT");
	});

	it("reads an audit line as a sentence", () => {
		expect(auditAction({ action: "plan-answer", outcome: "ok" })).toBe("plan answer");
		expect(auditAction({ action: "stop", outcome: "refused:forbidden" })).toBe("stop (refused forbidden)");
	});
});

describe("Sessions list for a person", () => {
	it("is the hub's empty answer, not an invitation to start a session", async () => {
		mockHub(call =>
			call.url === "/api/hub/sessions"
				? { sessions: [], count: 0, now: 1, empty: "Nothing is shared with you right now." }
				: undefined,
		);
		const h = mount();
		await h.render(<SessionsRoute active selected={null} onSelect={() => {}} />);
		await settle();
		expect(text(h.container)).toContain("Nothing is shared with you right now.");
		expect(text(h.container)).not.toContain("Start a session");
	});
});

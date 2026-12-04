import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Dashboard } from "../src/client/App";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import { NAV_ITEMS, routeAllowed } from "../src/client/app/nav";
import { personScreens, principalVisibility } from "../src/client/data/me";
import type { PersonMe } from "../src/client/data/people";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { PeopleTab } from "../src/client/routes/settings/PeopleTab";
import { SessionsRoute } from "../src/client/routes/SessionsRoute";
import { SettingsRoute } from "../src/client/routes/settings/SettingsRoute";
import { all, byText, click, installGlobal, keydown, mount, settle, text, type, unmount } from "./helpers/memory-dom";
import { challengeBody, json, mockHub, posts } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
	vi.restoreAllMocks();
	resetFleetForTests();
});

function person(grants: PersonMe["grants"] = []): PersonMe {
	return { id: "p1", name: "Sam Taylor", login: "sam@example.com", grants, warnMinutes: 15, ending: [] };
}
const grant = (permissions: string[], scope = "all") => ({
	id: "g1",
	role: "Role",
	scope,
	permissions,
	expiresAt: null,
});

/** The dashboard at `hash`, with the address bar kept in a plain object. */
function at(hash: string): { hash: string } {
	const location = { hash };
	Object.defineProperty(window, "location", { configurable: true, value: location });
	installGlobal("history", {
		replaceState: (_: unknown, __: string, next: string) => {
			location.hash = next;
		},
		pushState: (_: unknown, __: string, next: string) => {
			location.hash = next;
		},
	});
	return location;
}

const OWNER_ONLY =
	/\/api\/(stats|events|sync|close)|\/api\/hub\/(reports|pause|devices|version|machine|jobs|alerts|relay|digest)/;

function withMedia() {
	(globalThis.window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	});
}

describe("a person never reaches the owner's screens", () => {
	it("is sent to Sessions from an owner page, and nothing the owner reads is asked for", async () => {
		const calls = mockHub(call => {
			if (call.url === "/api/hub/me") return person();
			if (call.url === "/api/hub/sessions")
				return { sessions: [], now: 1, empty: "Nothing is shared with you right now." };
			return undefined;
		});
		const h = mount();
		withMedia();
		const location = at("#/devices?range=24h");
		await h.render(<Dashboard />);
		await settle(60);
		expect(location.hash).toContain("#/sessions");
		expect(text(h.container)).toContain("Nothing is shared with you right now.");
		expect(h.container.querySelector("h1")?.textContent).toBe("Sessions");
		expect(calls.filter(c => OWNER_ONLY.test(c.url))).toEqual([]);
		expect(text(h.container)).not.toContain("Devices");
	});

	it("does the same for a bookmark of any other owner page", async () => {
		for (const hash of [
			"#/overview?range=7d",
			"#/costs?range=7d",
			"#/devices?range=7d",
			"#/history?range=7d",
			"#/relay?range=7d",
		]) {
			clearQueryCache();
			const calls = mockHub(call =>
				call.url === "/api/hub/me"
					? person()
					: call.url === "/api/hub/sessions"
						? { sessions: [], now: 1 }
						: undefined,
			);
			const h = mount();
			withMedia();
			const location = at(hash);
			await h.render(<Dashboard />);
			await settle(60);
			expect(location.hash).toContain("#/sessions");
			expect(
				calls.filter(c => !/\/api\/hub\/(me|sessions|quota)/.test(c.url) && c.method === "GET").map(c => c.url),
			).toEqual([]);
			await unmount();
			vi.restoreAllMocks();
		}
	});

	it("mounts nothing and fetches only who it is while the hub has not said", async () => {
		const release = Promise.withResolvers<void>();
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
			requests.push(String(input));
			await release.promise;
			return json(person());
		}) as typeof fetch);
		const h = mount();
		withMedia();
		at("#/overview?range=24h");
		await h.render(<Dashboard />);
		await settle(60);
		expect(requests).toEqual(["/api/hub/me"]);
		expect(text(h.container)).toContain("Connecting to the hub");
		expect(h.container.querySelector("nav")).toBeNull();
		release.resolve();
	});

	it("keeps Settings from acting as the owner's while it is not known who this is", async () => {
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
			requests.push(String(input));
			return new Promise<Response>(() => {});
		}) as typeof fetch);
		const h = mount();
		await h.render(<SettingsRoute active sub={null} setSub={() => {}} />);
		await settle(60);
		expect(requests).toEqual(["/api/hub/me"]);
		expect(all(h.container, '[role="tab"]')).toHaveLength(0);
	});

	for (const [name, answer] of [
		["a server error", () => json({ error: "boom" }, 500)],
		["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
		["a body it cannot read", () => new Response("<html>not json</html>", { status: 200 })],
		["a body of the wrong shape", () => json({ hello: "world" })],
	] as const) {
		it(`stays restricted, with Retry, when who this is fails with ${name}`, async () => {
			const requests: string[] = [];
			let healthy = false;
			vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
				const url = String(input);
				requests.push(url);
				if (url === "/api/hub/me") return healthy ? json({ owner: true }) : answer();
				return json({
					sessions: [],
					now: 1,
					reports: [],
					hub: { commit: null, dirty: false, startedAt: 0 },
					ui: null,
				});
			}) as typeof fetch);
			const h = mount();
			withMedia();
			const location = at("#/relay?range=24h");
			await h.render(<Dashboard />);
			await settle(3000);
			expect(text(h.container)).toContain("Couldn't reach the hub.");
			expect(byText(h.container, "button", "Retry")).not.toBeNull();
			expect(h.container.querySelector("nav")).toBeNull();
			expect(h.container.querySelector("h1")).toBeNull();
			expect(requests.every(url => url === "/api/hub/me")).toBe(true);
			// Retry asks again, and a good answer opens the dashboard.
			healthy = true;
			await click(byText(h.container, "button", "Retry"));
			await settle(60);
			expect(h.container.querySelector("h1")?.textContent).toBe("Relay");
			expect(location.hash).toContain("#/relay");
		});
	}

	it("treats a hub with no /me route (404) as one that has no people: the owner's", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? json({ error: "not found" }, 404)
				: { sessions: [], now: 1, reports: [], hub: { commit: null, dirty: false, startedAt: 0 }, ui: null },
		);
		const h = mount();
		withMedia();
		at("#/relay?range=24h");
		await h.render(<Dashboard />);
		await settle(60);
		expect(h.container.querySelector("h1")?.textContent).toBe("Relay");
	});

	it("gives the owner the owner's pages, and sends the owner away from My activity", async () => {
		const calls = mockHub(call =>
			call.url === "/api/hub/me"
				? { owner: true }
				: call.url === "/api/hub/sessions"
					? { sessions: [], now: 1 }
					: undefined,
		);
		const h = mount();
		withMedia();
		const location = at("#/activity?range=24h");
		await h.render(<Dashboard />);
		await settle(60);
		expect(location.hash).toContain("#/sessions");
		expect(calls.some(c => c.url === "/api/hub/reports")).toBe(true);
		await unmount();
		clearQueryCache();
		mockHub(call =>
			call.url === "/api/hub/me"
				? { owner: true }
				: call.url === "/api/hub/sessions"
					? { sessions: [], now: 1 }
					: undefined,
		);
		const next = mount();
		withMedia();
		at("#/devices?range=24h");
		await next.render(<Dashboard />);
		await settle(60);
		expect(next.container.querySelector("h1")?.textContent).toBe("Devices");
	});

	it("refuses every owner page to a person, and the pages a person is shown to nobody else", () => {
		const base = principalVisibility({ kind: "person", person: person() }, new Set());
		const owner = principalVisibility({ kind: "owner", person: null }, new Set());
		const refused = principalVisibility({ kind: "refused", person: null, message: "no" }, new Set());
		for (const item of NAV_ITEMS) {
			const personal = item.id === "sessions" || item.id === "activity" || item.id === "myalerts";
			expect(routeAllowed(item.id, base)).toBe(personal);
			expect(routeAllowed(item.id, refused)).toBe(personal);
			expect(routeAllowed(item.id, owner)).toBe(item.id !== "activity" && item.id !== "myalerts");
		}
		expect(
			routeAllowed(
				"settings",
				principalVisibility({ kind: "person", person: person([grant(["audit_read"])]) }, new Set()),
			),
		).toBe(true);
	});
});

describe("Settings screens a grant reaches", () => {
	it("gives an Everything edit_budgets grant the settings list, and a narrower one nothing", () => {
		expect(personScreens(person([grant(["edit_budgets"], "all")]))).toEqual({
			audit: false,
			settings: true,
			inbox: false,
		});
		expect(personScreens(person([grant(["edit_budgets"], "project:sms")]))).toEqual({
			audit: false,
			settings: false,
			inbox: false,
		});
		expect(personScreens(person([grant(["edit_settings"], "project:sms")]))).toEqual({
			audit: false,
			settings: true,
			inbox: false,
		});
		expect(personScreens(person([grant(["audit_read"])]))).toEqual({ audit: true, settings: false, inbox: false });
		expect(personScreens(person([grant(["approve_plans"])])).inbox).toBe(true);
		expect(personScreens(person([grant(["inbox_reassign"], "project:sms")])).inbox).toBe(true);
		expect(personScreens(null)).toEqual({ audit: false, settings: false, inbox: false });
	});

	it("lists People & settings, and its Settings tab, for that grant", async () => {
		expect(
			routeAllowed(
				"settings",
				principalVisibility({ kind: "person", person: person([grant(["edit_budgets"], "all")]) }, new Set()),
			),
		).toBe(true);
		expect(
			routeAllowed(
				"settings",
				principalVisibility(
					{ kind: "person", person: person([grant(["edit_budgets"], "machine:server")]) },
					new Set(),
				),
			),
		).toBe(false);
		mockHub(call =>
			call.url === "/api/hub/me" ? person([grant(["edit_budgets"], "all")]) : { settings: [], peopleHub: true },
		);
		const h = mount();
		await h.render(<SettingsRoute active sub={null} setSub={() => {}} />);
		await settle();
		expect(all(h.container, '[role="tab"]').map(t => text(t))).toEqual(["Settings"]);
	});
});

describe("screens read only while shown", () => {
	const PEOPLE = (name: string) => ({
		people: [
			{
				id: "p1",
				name,
				login: "sam@example.com",
				status: "active",
				createdAt: 1,
				devices: [],
				paired: false,
				grants: [],
			},
		],
		acl: null,
		peopleHub: true,
	});

	it("asks for nothing while hidden, and reads again each time it is shown", async () => {
		let name = "Sam Taylor";
		const calls = mockHub(call =>
			call.url === "/api/hub/people"
				? PEOPLE(name)
				: { roles: [], grantable: [], instructClass: [], ownerOnlyNote: "", instructWarning: "" },
		);
		const h = mount();
		await h.render(<PeopleTab active={false} />);
		await settle();
		expect(calls).toHaveLength(0);

		await h.render(<PeopleTab active />);
		await settle();
		expect(text(h.container)).toContain("Sam Taylor");
		const first = calls.filter(c => c.url === "/api/hub/people").length;

		await h.render(<PeopleTab active={false} />);
		name = "Sam renamed elsewhere";
		await settle();
		expect(calls.filter(c => c.url === "/api/hub/people")).toHaveLength(first);

		await h.render(<PeopleTab active />);
		await settle();
		expect(calls.filter(c => c.url === "/api/hub/people")).toHaveLength(first + 1);
		expect(text(h.container)).toContain("Sam renamed elsewhere");
	});
});

describe("Escape closes the newest dialog only", () => {
	it("closes the step-up dialog first and the form after", async () => {
		mockHub(call => {
			if (call.method === "POST") return json(challengeBody("Add person Sam Taylor"), 428);
			if (call.url === "/api/hub/people") return { people: [], acl: null, peopleHub: true };
			if (call.url === "/api/hub/roles")
				return { roles: [], grantable: [], instructClass: [], ownerOnlyNote: "", instructWarning: "" };
			if (call.url === "/api/hub/grants") return { grants: [], now: 1, defaultExpiryMin: 480 };
			return { roots: [] };
		});
		const h = mount();
		await h.render(
			<>
				<PeopleTab active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await click(byText(h.container, "button", "Add person"));
		await type(h.body.querySelector('[id="f-name"]'), "Sam Taylor");
		await type(h.body.querySelector('[id="f-tailscale-login"]'), "sam@example.com");
		await click(h.body.querySelector(".modal-footer .btn[data-variant='primary']"));
		await settle();
		const dialogs = () => all(h.body, '[role="dialog"]').map(d => text(d));
		expect(dialogs()).toHaveLength(2);

		await keydown(window, "Escape");
		await settle();
		expect(dialogs()).toHaveLength(1);
		expect(dialogs()[0]).toContain("Add person");
		expect(dialogs()[0]).not.toContain("Confirm this change");

		await keydown(window, "Escape");
		await settle();
		expect(dialogs()).toHaveLength(0);
	});
});

describe("Escape in a drawer", () => {
	it("closes Share first and the session drawer second, with a page that really holds the selection", async () => {
		setFleet(parseMachines([{ id: "server", self: true, ok: true }]));
		mockHub(call => {
			if (call.url === "/api/hub/me") return { owner: true };
			if (call.url === "/api/hub/sessions")
				return {
					sessions: [
						{
							instanceId: "inst-1",
							sessionId: "sess-1",
							machine: "server",
							cwd: "/p",
							sessionName: "Work",
							busy: false,
						},
					],
					now: Date.now(),
				};
			if (call.url === "/api/hub/people") return { people: [], acl: null, peopleHub: true };
			if (call.url === "/api/hub/roles")
				return { roles: [], grantable: [], instructClass: [], ownerOnlyNote: "", instructWarning: "" };
			if (call.url === "/api/hub/grants") return { grants: [], now: 1, defaultExpiryMin: 480 };
			return { roots: [] };
		});
		function Page() {
			const [selected, setSelected] = useState<string | null>("sess-1");
			return <SessionsRoute active selected={selected} onSelect={setSelected} />;
		}
		const h = mount();
		withMedia();
		await h.render(<Page />);
		await settle();
		const dialogs = () => all(h.body, '[role="dialog"]').map(d => text(d));
		expect(dialogs()).toHaveLength(1);
		await click(byText(h.body, "button", "Share…"));
		await settle();
		expect(dialogs()).toHaveLength(2);

		await keydown(window, "Escape");
		await settle();
		expect(dialogs()).toHaveLength(1);
		expect(dialogs()[0]).toContain("Share…");

		await keydown(window, "Escape");
		await settle();
		expect(dialogs()).toHaveLength(0);
	});
});

describe("Share from a session", () => {
	const SESSION = {
		instanceId: "inst-1",
		sessionId: "sess-1",
		machine: "server",
		cwd: "/p/app",
		sessionName: "Work",
		busy: false,
	};
	const route = (me: unknown, grantAnswer: unknown = undefined) =>
		mockHub(call => {
			if (call.url === "/api/hub/me") return me;
			if (call.url === "/api/hub/sessions") return { sessions: [SESSION], now: Date.now() };
			if (call.url === "/api/hub/people")
				return {
					people: [
						{
							id: "p1",
							name: "Sam Taylor",
							login: "w@example.com",
							status: "active",
							createdAt: 1,
							devices: [],
							paired: false,
							grants: [],
						},
					],
					acl: null,
					peopleHub: true,
				};
			if (call.url === "/api/hub/roles")
				return {
					roles: [{ id: "r1", name: "Manager", permissions: ["watch"], template: true, retired: false, used: 0 }],
					grantable: ["watch"],
					instructClass: [],
					ownerOnlyNote: "",
					instructWarning: "",
				};
			if (call.url === "/api/hub/projects/roots") return { roots: [] };
			if (call.url === "/api/hub/grants" && call.method === "GET")
				return { grants: [], now: Date.now(), defaultExpiryMin: 480 };
			if (call.url === "/api/hub/grants") return grantAnswer;
			return undefined;
		});

	it("is the owner's: it names this session as the scope and says who it was shared with and until when (AC-5.1)", async () => {
		setFleet(parseMachines([{ id: "server", self: true, ok: true }]));
		const calls = route(
			{ owner: true },
			{
				grant: {
					id: "g1",
					person: "Sam Taylor",
					role: "Manager",
					scope: "session:server/sess-1",
					expiresAt: 1_796_028_800,
				},
			},
		);
		const h = mount();
		withMedia();
		await h.render(<SessionsRoute active selected="sess-1" onSelect={() => {}} />);
		await settle();
		await click(byText(h.body, "button", "Share…"));
		await settle();
		await type(h.body.querySelector('[id="f-person"]'), "p1");
		await type(h.body.querySelector('[id="f-role"]'), "r1");
		await click(h.body.querySelector(".modal-footer .btn[data-variant='primary']"));
		await settle();
		expect(posts(calls, "/api/hub/grants")[0]?.body).toEqual({
			person: "p1",
			role: "r1",
			scope: "session:server/sess-1",
		});
		expect(text(h.container)).toMatch(/Shared with Sam Taylor \(Manager\) until \d\d:\d\d PKT\./);
	});

	it("is not offered to a person, or before the hub says who this is", async () => {
		setFleet(parseMachines([{ id: "server", self: true, ok: true }]));
		route(person([grant(["watch"], "session:server/sess-1")]));
		const h = mount();
		withMedia();
		await h.render(<SessionsRoute active selected="sess-1" onSelect={() => {}} />);
		await settle();
		expect(byText(h.body, "button", "Rename")).not.toBeNull();
		expect(byText(h.body, "button", "Share…")).toBeNull();
	});
});

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { PeopleTab } from "../src/client/routes/settings/PeopleTab";
import { all, byText, click, mount, settle, text, type, unmount } from "./helpers/memory-dom";
import { challengeBody, type HubCall, json, mockHub, posts } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
});

const SAM = {
	id: "p1",
	name: "Sam Taylor",
	login: "sam@example.com",
	status: "active",
	createdAt: 1_796_000_000,
	devices: [],
	paired: false,
	grants: [
		{
			id: "g1",
			personId: "p1",
			person: "Sam Taylor",
			roleId: "r1",
			role: "Manager",
			permissions: ["watch"],
			scope: "project:sms",
			createdAt: 1_796_000_000,
			expiresAt: null,
			revokedAt: null,
			active: true,
		},
	],
};
const ACL = {
	groups: { "group:people": ["sam@example.com"] },
	acls: [{ action: "accept", src: ["group:people"], dst: ["hub.example:8794"] }],
	tests: [],
};
const ROLES = {
	roles: [
		{ id: "r1", name: "Manager", permissions: ["watch", "send_messages"], template: true, retired: false, used: 1 },
	],
	grantable: ["watch", "send_messages"],
	instructClass: ["send_messages"],
	ownerOnlyNote: "Some actions are owner-only and can't be given to anyone.",
	instructWarning: "This lets the person instruct the agent, which can run commands on the machine.",
};

function hub(people: unknown[], extra: (call: HubCall) => Response | unknown = () => undefined) {
	return mockHub(call => {
		if (call.method === "GET" && call.url === "/api/hub/people") return { people, acl: ACL, peopleHub: true };
		if (call.method === "GET" && call.url === "/api/hub/roles") return ROLES;
		if (call.method === "GET" && call.url === "/api/hub/grants")
			return { grants: [], now: 1_796_000_000_000, defaultExpiryMin: 480 };
		if (call.method === "GET" && call.url === "/api/hub/projects/roots")
			return { roots: [{ id: "k1", key: "sms", machine: "server", path: "/p/sms" }] };
		return extra(call);
	});
}

async function page() {
	const h = mount();
	await h.render(
		<>
			<PeopleTab active />
			<StepUpDialog />
		</>,
	);
	await settle();
	return h;
}

const topDialog = (h: { body: Element }) => all(h.body, '[role="dialog"]').at(-1) as Element;
const footerButton = (h: { body: Element }) => h.body.querySelector(".modal-footer .btn[data-variant='primary']");
const field = (h: { body: Element }, label: string) =>
	h.body.querySelector(`.modal [id="f-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}"]`);

describe("Settings › People", () => {
	it("shows the loading state, then the empty state with what to do", async () => {
		const release = Promise.withResolvers<void>();
		const answer = hub([]);
		const real = globalThis.fetch;
		const waiting = (async (input: RequestInfo | URL, init?: RequestInit) => {
			await release.promise;
			return real(input, init);
		}) as typeof fetch;
		const h = mount();
		globalThis.fetch = waiting;
		await h.render(<PeopleTab active />);
		expect(h.container.querySelector(".skeleton")).not.toBeNull();
		expect(answer).toHaveLength(0);
		release.resolve();
		await settle();
		expect(text(h.container)).toContain("No one has been added yet");
		expect(text(h.container)).toContain("They sign in with their Tailscale login.");
	});

	it("lists a person with their login, browser state and access", async () => {
		hub([SAM]);
		const h = await page();
		const row = text(h.container);
		expect(row).toContain("Sam Taylor");
		expect(row).toContain("sam@example.com");
		expect(row).toContain("Not paired yet");
		expect(row).toContain("Manager · Project: sms");
	});

	it("shows a failed load in the hub's words, with Try again", async () => {
		mockHub(() => json({ error: "Only Casey can do this." }, 403));
		const h = mount();
		await h.render(<PeopleTab active />);
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"Could not load the people: Only Casey can do this.",
		);
		expect(byText(h.container, "button", "Try again")).not.toBeNull();
	});

	it("says people live on another hub when this one does not hold the list", async () => {
		mockHub(() => json({ error: "People are kept on the hub that holds the people list." }, 404));
		const h = mount();
		await h.render(<PeopleTab active />);
		await settle();
		expect(text(h.container)).toContain(
			"People are kept on the hub that holds the people list. Open this page from that hub.",
		);
	});

	it("refuses an empty or malformed login and a duplicate without sending anything (AC-1.3, AC-1.5)", async () => {
		const calls = hub([SAM]);
		const h = await page();
		await click(byText(h.container, "button", "Add person"));
		await type(field(h, "Name"), "Someone");
		await type(field(h, "Tailscale login"), "not-a-login");
		await click(footerButton(h));
		await settle();
		expect(text(h.body.querySelector(".modal") as Element)).toContain(
			"Enter a Tailscale login, for example name@example.com.",
		);
		await type(field(h, "Tailscale login"), "Sam@Example.com");
		await click(footerButton(h));
		await settle();
		expect(text(h.body.querySelector(".modal") as Element)).toContain("This Tailscale login is already in the list.");
		expect(posts(calls)).toHaveLength(0);
		await type(field(h, "Name"), "");
		await click(footerButton(h));
		expect(text(h.body.querySelector(".modal") as Element)).toContain("Enter the person's name.");
	});

	it("shows the hub's field error under the field (AC-1.4)", async () => {
		hub([], call =>
			call.url === "/api/hub/people"
				? json({ error: "The owner's role can't be changed here.", field: "login" }, 400)
				: undefined,
		);
		const h = await page();
		await click(byText(h.container, "button", "Add person"));
		await type(field(h, "Name"), "Casey");
		await type(field(h, "Tailscale login"), "casey@example.com");
		await click(footerButton(h));
		await settle();
		expect(text(h.body.querySelector(".modal") as Element)).toContain("The owner's role can't be changed here.");
	});

	it("adds a person through the step-up dialog, then shows the pairing link, the tailnet lines and the note", async () => {
		const calls = hub([], call => {
			if (call.method !== "POST" || call.url !== "/api/hub/people") return undefined;
			if (call.body.code === undefined)
				return json(challengeBody("Add person Sam Taylor, scope Everything, role Manager"), 428);
			return {
				person: { ...SAM, grants: [] },
				grant: SAM.grants[0],
				pairing: {
					url: "https://hub.example.ts.net:8794/pair#token=abc123",
					expiresAt: 1_796_000_300,
					forLogin: "sam@example.com",
				},
				acl: ACL,
				aclNote:
					"The hub does not change your tailnet. Add these lines in the Tailscale admin console, then send the pairing link to Sam Taylor.",
			};
		});
		const h = await page();
		await click(byText(h.container, "button", "Add person"));
		await type(field(h, "Name"), "Sam Taylor");
		await type(field(h, "Tailscale login"), "sam@example.com");
		await type(field(h, "Role"), "r1");
		await settle();
		await click(footerButton(h));
		await settle();

		// The 428 opens the dialog with the hub's summary; the same body goes again with the code.
		expect(text(topDialog(h))).toContain("Add person Sam Taylor, scope Everything, role Manager");
		expect(posts(calls, "/api/hub/people")[0]?.body).toEqual({
			name: "Sam Taylor",
			login: "sam@example.com",
			role: "r1",
			scope: "all",
		});
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/people")[1]?.body).toMatchObject({
			stepUpId: "a1b2c3d4e5f60718",
			code: "123456",
			name: "Sam Taylor",
		});

		const shown = text(h.body);
		expect(shown).toContain("Added Sam Taylor. Manager on Project: sms.");
		expect(shown).toContain("https://hub.example.ts.net:8794/pair#token=abc123");
		expect(shown).toContain("group:people");
		expect(shown).toContain(
			"The hub does not change your tailnet. Add these lines in the Tailscale admin console, then send the pairing link to Sam Taylor.",
		);
		expect(shown).toMatch(/Valid until \d\d:\d\d PKT/);
	});

	it("closing the step-up dialog says nothing changed and keeps the form", async () => {
		hub([], call =>
			call.url === "/api/hub/people" && call.method === "POST"
				? json(challengeBody("Add person Sam Taylor"), 428)
				: undefined,
		);
		const h = await page();
		await click(byText(h.container, "button", "Add person"));
		await type(field(h, "Name"), "Sam Taylor");
		await type(field(h, "Tailscale login"), "sam@example.com");
		await click(footerButton(h));
		await settle();
		expect(text(topDialog(h))).toContain("Add person Sam Taylor");
		await click(topDialog(h).querySelector(".modal-footer .btn:not([data-variant])"));
		await settle();
		expect(h.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		expect(text(h.body)).toContain("Add person");
	});

	it("makes a new pairing link for a person", async () => {
		const calls = hub([SAM], call =>
			call.url === "/api/hub/people/p1/pairing-link"
				? {
						pairing: {
							url: "https://x.ts.net:8794/pair#token=zzz",
							expiresAt: 1_796_000_300,
							forLogin: "sam@example.com",
						},
						acl: ACL,
						aclNote:
							"The hub does not change your tailnet. Add these lines in the Tailscale admin console, then send the pairing link to Sam Taylor.",
					}
				: undefined,
		);
		const h = await page();
		await click(h.container.querySelector('button[aria-label="New pairing link for Sam Taylor"]'));
		await settle();
		expect(posts(calls, "/api/hub/people/p1/pairing-link")).toHaveLength(1);
		expect(text(h.body)).toContain("https://x.ts.net:8794/pair#token=zzz");
	});

	it("renames a person", async () => {
		const calls = hub([SAM], call =>
			call.url === "/api/hub/people/p1" ? { person: { ...SAM, name: "Sam T." } } : undefined,
		);
		const h = await page();
		await click(h.container.querySelector('button[aria-label="Rename Sam Taylor"]'));
		await type(field(h, "Name"), "Sam T.");
		await click(footerButton(h));
		await settle();
		expect(posts(calls, "/api/hub/people/p1")[0]?.body).toEqual({ name: "Sam T." });
		expect(text(h.container)).toContain("Renamed to Sam T.");
	});

	it("removes a person after confirmation and reminds about the tailnet policy (AC-1.7)", async () => {
		const calls = hub([SAM], call =>
			call.url === "/api/hub/people/p1/remove"
				? {
						removed: true,
						grantsEnded: 2,
						devicesUnpaired: 1,
						reminder: "Also remove their lines from the tailnet policy.",
					}
				: undefined,
		);
		const h = await page();
		await click(h.container.querySelector('button[aria-label="Remove Sam Taylor"]'));
		expect(posts(calls)).toHaveLength(0);
		expect(text(h.body.querySelector(".modal") as Element)).toContain("All of Sam Taylor's grants end");
		await click(footerButton(h));
		await settle();
		expect(posts(calls, "/api/hub/people/p1/remove")[0]?.body).toEqual({ confirm: true });
		expect(text(h.container)).toContain(
			"Removed Sam Taylor. 2 grants ended, 1 browser unpaired. Also remove their lines from the tailnet policy.",
		);
	});
});

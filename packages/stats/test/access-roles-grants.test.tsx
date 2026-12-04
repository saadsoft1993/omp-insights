import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { GrantsTab } from "../src/client/routes/settings/GrantsTab";
import { RolesTab } from "../src/client/routes/settings/RolesTab";
import { RootsTab } from "../src/client/routes/settings/RootsTab";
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

const NOW_MS = 1_796_000_000_000;
const ROLES = {
	roles: [
		{ id: "r1", name: "Manager", permissions: ["watch", "stop"], template: true, retired: false, used: 2 },
		{ id: "r2", name: "Viewer", permissions: ["watch"], template: true, retired: false, used: 0 },
	],
	grantable: ["watch", "stop", "send_messages", "edit_settings"],
	instructClass: ["send_messages"],
	ownerOnlyNote: "Some actions are owner-only and can't be given to anyone.",
	instructWarning: "This lets the person instruct the agent, which can run commands on the machine.",
};
const GRANT = {
	id: "g1",
	personId: "p1",
	person: "Sam Taylor",
	roleId: "r1",
	role: "Manager",
	permissions: ["watch", "stop"],
	scope: "project:sms",
	createdAt: NOW_MS / 1000 - 600,
	expiresAt: NOW_MS / 1000 + 7 * 3600,
	revokedAt: null,
	active: true,
};
const PEOPLE = {
	people: [
		{
			id: "p1",
			name: "Sam Taylor",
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
};

function hub(grants: unknown[], extra: (call: HubCall) => Response | unknown = () => undefined) {
	return mockHub(call => {
		if (call.method === "GET") {
			switch (call.url) {
				case "/api/hub/roles":
					return ROLES;
				case "/api/hub/grants":
					return { grants, now: NOW_MS, defaultExpiryMin: 480 };
				case "/api/hub/people":
					return PEOPLE;
				case "/api/hub/projects/roots":
					return { roots: [{ id: "k1", key: "sms", machine: "server", path: "/p/sms" }] };
				case "/api/hub/sessions":
					return {
						sessions: [{ instanceId: "i1", sessionId: "01a1e593", sessionName: "Plan work", machine: "server" }],
						now: NOW_MS,
					};
			}
		}
		return extra(call);
	});
}

const stage = (h: { body: Element }) => all(h.body, '[role="dialog"]').at(-1) as Element;
const primary = (h: { body: Element }) => stage(h).querySelector(".modal-footer .btn[data-variant='primary']");
const field = (h: { body: Element }, label: string) =>
	stage(h).querySelector(`[id="f-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}"]`);

describe("Settings › Roles", () => {
	it("lists roles with their permissions and use, and says what is owner-only", async () => {
		hub([]);
		const h = mount();
		await h.render(<RolesTab active />);
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Manager");
		expect(shown).toContain("Template");
		expect(shown).toContain("2 grants");
		expect(shown).toContain("Some actions are owner-only and can't be given to anyone.");
	});

	it("creates a role with the ticked permissions, warns about instruct permissions and never offers owner-only ones (AC-2.1, AC-2.3, AC-5.10)", async () => {
		const calls = hub([], call =>
			call.url === "/api/hub/roles"
				? {
						role: {
							id: "r3",
							name: "Reviewer",
							permissions: ["watch", "send_messages"],
							template: false,
							retired: false,
							used: 0,
						},
					}
				: undefined,
		);
		const h = mount();
		await h.render(<RolesTab active />);
		await settle();
		await click(byText(h.container, "button", "New role"));
		const labels = all(stage(h), ".ops-check").map(el => text(el));
		expect(labels.some(l => /terminal|kill|fleet|people/i.test(l))).toBe(false);
		await type(field(h, "Role name"), "Reviewer");
		await click(all(stage(h), 'input[type="checkbox"]')[0] as Element);
		await click(all(stage(h), 'input[type="checkbox"]')[1] as Element);
		expect(text(stage(h))).toContain(
			"This lets the person instruct the agent, which can run commands on the machine.",
		);
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/roles")[0]?.body).toEqual({
			name: "Reviewer",
			permissions: ["watch", "send_messages"],
		});
		expect(text(h.container)).toContain("Created Reviewer. It can be shared right away.");
	});

	it("asks for a name and shows the hub's duplicate-name refusal (AC-2.5)", async () => {
		hub([], call =>
			call.url === "/api/hub/roles"
				? json({ error: "A role with this name already exists.", field: "name" }, 409)
				: undefined,
		);
		const h = mount();
		await h.render(<RolesTab active />);
		await settle();
		await click(byText(h.container, "button", "New role"));
		await click(primary(h));
		expect(text(stage(h))).toContain("Give the role a name.");
		await type(field(h, "Role name"), "Manager");
		await click(primary(h));
		await settle();
		expect(text(stage(h))).toContain("A role with this name already exists.");
	});

	it("saves a changed role through the step-up dialog when it gives more", async () => {
		const calls = hub([], call => {
			if (call.url !== "/api/hub/roles/r2") return undefined;
			if (call.body.code === undefined) return json(challengeBody("Add send messages to Viewer (0 people)"), 428);
			return {
				role: { id: "r2", name: "Viewer", permissions: ["watch", "stop"], template: true, retired: false, used: 0 },
				added: ["stop"],
				removed: [],
			};
		});
		const h = mount();
		await h.render(
			<>
				<RolesTab active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await click(h.container.querySelector('button[aria-label="Edit Viewer"]'));
		await click(all(stage(h), 'input[type="checkbox"]')[2] as Element);
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/roles/r2")[0]?.body).toEqual({ permissions: ["watch", "stop"] });
		expect(text(stage(h))).toContain("Add send messages to Viewer");
		await type(stage(h).querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/roles/r2")[1]?.body).toMatchObject({
			permissions: ["watch", "stop"],
			code: "123456",
		});
		expect(text(h.container)).toContain("Saved Viewer: added Stop. In effect now.");
	});

	it("refuses to retire a role that grants use, with the count (AC-2.5), and retires an unused one", async () => {
		const calls = hub([], call => (call.url === "/api/hub/roles/r2/delete" ? { deleted: true } : undefined));
		const h = mount();
		await h.render(<RolesTab active />);
		await settle();
		await click(h.container.querySelector('button[aria-label="Retire Manager"]'));
		await click(primary(h));
		expect(text(stage(h))).toContain("This role is used by 2 grants. Change or revoke them first.");
		expect(posts(calls)).toHaveLength(0);
		await click(stage(h).querySelector(".modal-footer .btn:not([data-variant])"));
		await click(h.container.querySelector('button[aria-label="Retire Viewer"]'));
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/roles/r2/delete")).toHaveLength(1);
		expect(text(h.container)).toContain("Retired Viewer.");
	});
});

describe("Settings › Grants", () => {
	it("shows the empty state, then lists grants with scope, end and time left (AC-6.3)", async () => {
		hub([]);
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		expect(text(h.container)).toContain("No active grants");
		await unmount();
		clearQueryCache();
		hub([GRANT]);
		const next = mount();
		await next.render(<GrantsTab active />);
		await settle();
		const shown = text(next.container);
		expect(shown).toContain("Sam Taylor");
		expect(shown).toContain("Project: sms");
		expect(shown).toMatch(/\d\d:\d\d PKT/);
		expect(shown).toContain("7h 0m left");
		expect(next.container.querySelector('button[aria-label^="Revoke Sam Taylor"]')).not.toBeNull();
		expect(next.container.querySelector('button[aria-label^="Edit Sam Taylor"]')).not.toBeNull();
	});

	it("shares a project through the step-up dialog and says until when (AC-5.1)", async () => {
		const calls = hub([], call => {
			if (call.url !== "/api/hub/grants" || call.method !== "POST") return undefined;
			if (call.body.code === undefined)
				return json(challengeBody("Share project sms with Sam Taylor as Manager for 8 hours"), 428);
			return { grant: { ...GRANT, expiresAt: 1_796_028_800 } };
		});
		const h = mount();
		await h.render(
			<>
				<GrantsTab active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await click(byText(h.container, "button", "Share"));
		await settle();
		await type(field(h, "Person"), "p1");
		await type(field(h, "Role"), "r1");
		await type(field(h, "Share"), "project");
		await settle();
		await type(field(h, "Project"), "sms");
		await settle();
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/grants")[0]?.body).toEqual({ person: "p1", role: "r1", scope: "project:sms" });
		expect(text(stage(h))).toContain("Share project sms with Sam Taylor");
		await type(stage(h).querySelector('input[autocomplete="one-time-code"]'), "654321");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/grants")[1]?.body).toMatchObject({ stepUpId: "a1b2c3d4e5f60718", code: "654321" });
		expect(text(h.container)).toMatch(/Shared with Sam Taylor \(Manager\) until \d\d:\d\d PKT\./);
	});

	it("sends no end for 'No expiry' and says so (AC-5.1)", async () => {
		const calls = hub([], call =>
			call.url === "/api/hub/grants" && call.method === "POST"
				? { grant: { ...GRANT, scope: "all", expiresAt: null } }
				: undefined,
		);
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		await click(byText(h.container, "button", "Share"));
		await settle();
		await type(field(h, "Person"), "p1");
		await type(field(h, "Role"), "r1");
		await type(field(h, "Access ends"), "none");
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/grants")[0]?.body).toEqual({
			person: "p1",
			role: "r1",
			scope: "all",
			expiry_min: null,
		});
		expect(text(h.container)).toContain("Shared with Sam Taylor (Manager) with no end date.");
	});

	it("asks for each missing choice and shows the hub's duplicate-grant refusal (AC-5.4)", async () => {
		hub([], call =>
			call.url === "/api/hub/grants" && call.method === "POST"
				? json(
						{ error: "Sam Taylor already has a grant on this project. Edit that one instead.", field: "scope" },
						409,
					)
				: undefined,
		);
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		await click(byText(h.container, "button", "Share"));
		await settle();
		await click(primary(h));
		expect(text(stage(h))).toContain("Pick a person.");
		expect(text(stage(h))).toContain("Pick a role.");
		await type(field(h, "Person"), "p1");
		await type(field(h, "Role"), "r1");
		await click(primary(h));
		await settle();
		expect(text(stage(h))).toContain("Sam Taylor already has a grant on this project. Edit that one instead.");
	});

	it("shows the hub's end-time refusal on the form (AC-5.5)", async () => {
		hub([], call =>
			call.url === "/api/hub/grants" && call.method === "POST"
				? json({ error: "Access can last at most 7 days.", field: "expiry" }, 400)
				: undefined,
		);
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		await click(byText(h.container, "button", "Share"));
		await settle();
		await type(field(h, "Person"), "p1");
		await type(field(h, "Role"), "r1");
		await type(field(h, "Access ends"), "43200");
		await click(primary(h));
		await settle();
		expect(text(stage(h))).toContain("Access can last at most 7 days.");
	});

	it("widens a grant with a code and sends only what changed", async () => {
		const calls = hub([GRANT], call => {
			if (call.url !== "/api/hub/grants/g1") return undefined;
			if (call.body.code === undefined) return json(challengeBody("Widen Sam Taylor: Viewer to Manager"), 428);
			return { grant: { ...GRANT, expiresAt: null } };
		});
		const h = mount();
		await h.render(
			<>
				<GrantsTab active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await click(h.container.querySelector('button[aria-label^="Edit Sam Taylor"]'));
		await settle();
		await click(primary(h));
		expect(text(stage(h))).toContain("Change the role or the end time, or close this.");
		await type(field(h, "Access ends"), "none");
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/grants/g1")[0]?.body).toEqual({ expiry_min: null });
		await type(stage(h).querySelector('input[autocomplete="one-time-code"]'), "111222");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/grants/g1")[1]?.body).toMatchObject({ expiry_min: null, code: "111222" });
		expect(text(h.container)).toContain("with no end date. In effect now.");
	});

	it("revokes after confirmation", async () => {
		const calls = hub([GRANT], call => (call.url === "/api/hub/grants/g1/revoke" ? { revoked: true } : undefined));
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		await click(h.container.querySelector('button[aria-label^="Revoke Sam Taylor"]'));
		expect(posts(calls)).toHaveLength(0);
		expect(text(stage(h))).toContain("ends now");
		await click(primary(h));
		await settle();
		expect(posts(calls, "/api/hub/grants/g1/revoke")).toHaveLength(1);
		expect(text(h.container)).toContain("Revoked Sam Taylor's Manager access to Project: sms.");
	});

	it("a refused write (permission denied) keeps the dialog open with the hub's words", async () => {
		hub([GRANT], call =>
			call.url === "/api/hub/grants/g1/revoke" ? json({ error: "Only Casey can do this." }, 403) : undefined,
		);
		const h = mount();
		await h.render(<GrantsTab active />);
		await settle();
		await click(h.container.querySelector('button[aria-label^="Revoke Sam Taylor"]'));
		await click(primary(h));
		await settle();
		expect(text(stage(h))).toContain("Only Casey can do this.");
	});
});

describe("Settings › Projects", () => {
	it("shows the empty state, adds a folder and removes it", async () => {
		const calls = mockHub(call => {
			if (call.method === "GET" && call.url === "/api/hub/projects/roots") return { roots: [] };
			if (call.url === "/api/hub/projects/roots")
				return { root: { id: "k2", key: "sms", machine: "server", path: "/p/sms" } };
			return undefined;
		});
		const h = mount();
		await h.render(<RootsTab active />);
		await settle();
		expect(text(h.container)).toContain("No project folders yet");
		await click(byText(h.container, "button", "Add folder"));
		expect(text(h.container)).toContain("Enter a project key such as sms.");
		await type(h.container.querySelector('[id="f-project-key"]'), "sms");
		await type(h.container.querySelector('[id="f-machine"]'), "server");
		await type(h.container.querySelector('[id="f-folder"]'), "/p/sms");
		await click(byText(h.container, "button", "Add folder"));
		await settle();
		expect(posts(calls, "/api/hub/projects/roots")[0]?.body).toEqual({
			key: "sms",
			machine: "server",
			path: "/p/sms",
		});
		expect(text(h.container)).toContain("Added /p/sms to sms on server.");
	});

	it("removes a folder", async () => {
		const calls = mockHub(call => {
			if (call.method === "GET") return { roots: [{ id: "k1", key: "sms", machine: "server", path: "/p/sms" }] };
			return { removed: true };
		});
		const h = mount();
		await h.render(<RootsTab active />);
		await settle();
		await click(h.container.querySelector('button[aria-label="Remove /p/sms from sms"]'));
		await settle();
		expect(posts(calls, "/api/hub/projects/roots/remove")[0]?.body).toEqual({ id: "k1" });
		expect(text(h.container)).toContain("Removed /p/sms from sms.");
	});
});

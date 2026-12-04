import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import type { HubSetting } from "../src/client/data/hub-settings";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { AuditTab } from "../src/client/routes/settings/AuditTab";
import { HubSettingsTab, parseDraft } from "../src/client/routes/settings/HubSettingsTab";
import { SettingsRoute } from "../src/client/routes/settings/SettingsRoute";
import { all, byText, click, mount, settle, text, type, unmount } from "./helpers/memory-dom";
import { challengeBody, json, mockHub, posts } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
});

function setting(over: Partial<HubSetting> = {}): HubSetting {
	return {
		name: "pairing_link_minutes",
		label: "Pairing link lifetime",
		page: "People",
		kind: "int",
		value: 5,
		default: 5,
		version: 3,
		low: 1,
		high: 60,
		unit: "minutes",
		choices: [],
		ownerOnly: true,
		permission: "people_admin",
		nodeScoped: false,
		secret: false,
		...over,
	};
}

describe("Settings › Settings list", () => {
	it("shows each value with its starting value and range, and Save only once it changed", async () => {
		mockHub(() => ({ settings: [setting()], peopleHub: true }));
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Pairing link lifetime");
		expect(shown).toContain("Owner only");
		expect(shown).toContain("Starting value: 5 · 1–60 minutes");
		const save = byText(h.container, "button", "Save") as Element;
		expect(save.hasAttribute("disabled")).toBe(true);
		expect((byText(h.container, "button", "Reset") as Element).hasAttribute("disabled")).toBe(true);
		await type(h.container.querySelector("#setting-pairing_link_minutes"), "10");
		expect(save.hasAttribute("disabled")).toBe(false);
	});

	it("rejects a value outside its range before sending (AC-14.3)", async () => {
		const calls = mockHub(() => ({ settings: [setting()], peopleHub: true }));
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		await type(h.container.querySelector("#setting-pairing_link_minutes"), "90");
		await click(byText(h.container, "button", "Save"));
		expect(text(h.container)).toContain("Pairing link lifetime must be between 1 and 60 minutes.");
		expect(posts(calls)).toHaveLength(0);
	});

	it("saves with the version it read, through the step-up dialog when the hub asks for a code", async () => {
		const calls = mockHub(call => {
			if (call.method === "GET")
				return {
					settings: [
						setting({
							name: "security_log_retention_days",
							label: "Security log retention",
							value: 400,
							default: 400,
							low: 30,
							high: 3650,
							unit: "days",
						}),
					],
					peopleHub: true,
				};
			if (call.body.code === undefined)
				return json(challengeBody("Lower security log retention from 400 to 90 days"), 428);
			return { setting: setting(), saved: "Saved. In effect now." };
		});
		const h = mount();
		await h.render(
			<>
				<HubSettingsTab active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await type(h.container.querySelector("#setting-security_log_retention_days"), "90");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls)[0]?.body).toEqual({ name: "security_log_retention_days", value: 90, version: 3 });
		expect(text(all(h.body, '[role="dialog"]').at(-1) as Element)).toContain(
			"Lower security log retention from 400 to 90 days",
		);
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls)[1]?.body).toEqual({
			name: "security_log_retention_days",
			value: 90,
			version: 3,
			stepUpId: "a1b2c3d4e5f60718",
			code: "123456",
		});
		expect(text(h.container)).toContain("Saved. In effect now.");
	});

	it("says so when the setting changed meanwhile, and reloads it", async () => {
		const calls = mockHub(call =>
			call.method === "GET"
				? { settings: [setting()], peopleHub: true }
				: json({ error: "This setting changed since you opened it.", reason: "stale_version", version: 4 }, 409),
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		await type(h.container.querySelector("#setting-pairing_link_minutes"), "10");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(text(h.container)).toContain(
			"This setting changed while you were editing. The latest value is shown; try again.",
		);
		expect(calls.filter(c => c.method === "GET").length).toBeGreaterThan(1);
	});

	it("resets to the starting value", async () => {
		const calls = mockHub(call =>
			call.method === "GET"
				? { settings: [setting({ value: 15 })], peopleHub: true }
				: { setting: setting(), saved: "Saved. In effect now." },
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		await click(byText(h.container, "button", "Reset"));
		await settle();
		expect(posts(calls)[0]?.body).toEqual({ name: "pairing_link_minutes", reset: true, version: 3 });
	});

	it("shows the hub's refusal for someone who may not change it (permission denied)", async () => {
		mockHub(call =>
			call.method === "GET"
				? {
						settings: [
							setting({
								ownerOnly: false,
								permission: "edit_settings",
								name: "inbox_refresh_s",
								label: "Inbox refresh interval",
								value: 15,
								default: 15,
							}),
						],
						peopleHub: true,
					}
				: json({ error: 'Only people with "edit_settings" can change this.' }, 403),
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		await type(h.container.querySelector("#setting-inbox_refresh_s"), "30");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			'Only people with "edit_settings" can change this.',
		);
	});

	it("a secret's value is never shown, and an empty list says nothing can be changed", async () => {
		mockHub(() => ({
			settings: [
				setting({
					kind: "secret_str",
					name: "digest_sender_secret_name",
					label: "Bot token",
					value: { set: true },
					default: null,
					secret: true,
					low: null,
					high: null,
				}),
			],
			peopleHub: true,
		}));
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		expect(text(h.container)).toContain("The value is never shown.");
		await unmount();
		clearQueryCache();
		mockHub(() => ({ settings: [], peopleHub: true }));
		const next = mount();
		await next.render(<HubSettingsTab active />);
		await settle();
		expect(text(next.container)).toContain("Nothing to change");
	});

	it("parses each kind into the value the hub expects", () => {
		expect(parseDraft(setting(), "7")).toEqual({ value: 7 });
		expect(parseDraft(setting(), "7.5")).toHaveProperty("error");
		expect(parseDraft(setting({ default: null }), "")).toEqual({ value: null });
		expect(parseDraft(setting({ kind: "bool", low: null, high: null }), "true")).toEqual({ value: true });
		expect(parseDraft(setting({ kind: "str_list" }), "a\n\n b ")).toEqual({ value: ["a", "b"] });
		expect(parseDraft(setting({ kind: "every_or_int" }), "every")).toEqual({ value: "every" });
		expect(parseDraft(setting({ kind: "escalation_rules" }), "[{")).toHaveProperty("error");
	});
});

describe("Settings › Audit", () => {
	it("lists actions and the security events, newest first, with PKT times", async () => {
		mockHub(() => ({
			lines: [
				{
					time: "2026-11-26T13:42:00+00:00",
					action: "stop",
					outcome: "refused:forbidden",
					person: "sam@example.com",
					role: "Viewer",
					scope: "project:sms",
					machine: "server",
					sessionId: "01a1e593abc",
				},
			],
			events: [
				{
					time: "2026-11-26T13:00:00+00:00",
					event: "grant-create",
					actor: "Casey",
					actorId: "owner",
					person: "Sam Taylor",
					scope: "project:sms",
				},
			],
		}));
		const h = mount();
		await h.render(<AuditTab active />);
		await settle();
		const lines = text(h.container);
		expect(lines).toContain("sam@example.com");
		expect(lines).toContain("stop (refused forbidden)");
		expect(lines).toContain("26 Nov, 18:42 PKT");
		expect(lines).toContain("Project: sms");
		await click(byText(h.container, "button", "Security events"));
		const events = text(h.container);
		expect(events).toContain("grant create");
		expect(events).toContain("Casey");
		expect(events).toContain("scope: project:sms");
	});

	it("says what is empty and what is refused", async () => {
		mockHub(() => ({ lines: [], events: [] }));
		const h = mount();
		await h.render(<AuditTab active />);
		await settle();
		expect(text(h.container)).toContain("No actions recorded");
		await click(byText(h.container, "button", "Security events"));
		expect(text(h.container)).toContain("No security events");
		await unmount();
		clearQueryCache();
		mockHub(() => json({ error: "You can't do this on this session. Ask Casey if you need it." }, 403));
		const next = mount();
		await next.render(<AuditTab active />);
		await settle();
		expect(text(next.container)).toContain(
			"Could not load the audit: You can't do this on this session. Ask Casey if you need it.",
		);
	});
});

describe("Settings screen", () => {
	const OWNER = (url: string) => url === "/api/hub/me" && { owner: true };

	it("shows every tab to the owner and opens the one in the address", async () => {
		mockHub(call => OWNER(call.url) || { lines: [], events: [] });
		const h = mount();
		let sub: string | null = "audit";
		await h.render(<SettingsRoute active sub={sub} setSub={next => (sub = next)} />);
		await settle();
		const tabs = all(h.container, '[role="tab"]').map(t => text(t));
		expect(tabs).toEqual(["People", "Roles", "Grants", "Projects", "Audit", "Settings"]);
		expect(h.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Audit");
		await click(byText(h.container, '[role="tab"]', "Roles"));
		expect(sub).toBe("roles");
	});

	it("shows a person only the screens their grants allow", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? {
						id: "p1",
						name: "Sam Taylor",
						login: "w@example.com",
						grants: [{ id: "g1", role: "Auditor", scope: "all", permissions: ["audit_read"], expiresAt: null }],
						warnMinutes: 15,
						ending: [],
					}
				: { lines: [], events: [] },
		);
		const h = mount();
		await h.render(<SettingsRoute active sub={null} setSub={() => {}} />);
		await settle();
		expect(all(h.container, '[role="tab"]').map(t => text(t))).toEqual(["Audit"]);
	});

	it("tells a person with no grants there is nothing here for them", async () => {
		mockHub(call =>
			call.url === "/api/hub/me"
				? {
						id: "p1",
						name: "Sam Taylor",
						login: "w@example.com",
						grants: [],
						warnMinutes: 15,
						ending: [],
						empty: "Nothing is shared with you right now.",
					}
				: undefined,
		);
		const h = mount();
		await h.render(<SettingsRoute active sub={null} setSub={() => {}} />);
		await settle();
		expect(text(h.container)).toContain("Nothing here for you");
		expect(all(h.container, '[role="tab"]')).toHaveLength(0);
	});
});

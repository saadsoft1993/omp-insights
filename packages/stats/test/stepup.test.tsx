import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { resetHubSetting, saveHubSetting, StaleSettingError } from "../src/client/data/hub-settings";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp, getStepUpSession, hubPostStepUp, StepUpCancelledError } from "../src/client/data/stepup";
import { PauseAllPeople } from "../src/client/routes/PauseAllPeople";
import {
	all,
	byText,
	click,
	isDisabled,
	keydown,
	mount,
	settle,
	text,
	type,
	unmount,
	valueOf,
} from "./helpers/memory-dom";

beforeEach(() => {
	clearQueryCache();
});

afterEach(async () => {
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
});

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const SUMMARY = "Resume access for all people (3 people)";

function challenge(over: Record<string, unknown> = {}) {
	return {
		error: "Confirm this on your phone.",
		reason: "step_up_required",
		stepUp: {
			id: "a1b2c3d4e5f60718",
			summary: SUMMARY,
			expiresInS: 120,
			typed: null,
			...over,
		},
	};
}

type Call = { url: string; body: Record<string, unknown> };

/** Answer each hub POST from `answers` in order; every request is recorded. */
function mockHub(
	answers: Array<() => Response>,
	pause: unknown = { paused: true, by: "owner-dashboard", since: 1796000000, broken: null },
) {
	const calls: Call[] = [];
	let pauseReads = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input) === "/api/hub/pause" && (init?.method ?? "GET") === "GET") {
			pauseReads++;
			return typeof pause === "function"
				? (pause as (n: number) => Response | Promise<Response>)(pauseReads)
				: json(pause);
		}
		calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
		const next = answers[calls.length - 1];
		return next ? next() : json({ error: "unexpected request" }, 500);
	}) as typeof fetch);
	return calls;
}

function page() {
	const h = mount();
	const render = () =>
		h.render(
			<>
				<PauseAllPeople />
				<StepUpDialog />
			</>,
		);
	return { h, render };
}

const dialog = (h: { body: Element }) => h.body.querySelector('[role="dialog"]');
const codeField = (h: { body: Element }) => h.body.querySelector('input[autocomplete="one-time-code"]');
const confirmButton = (h: { body: Element }) => byText(h.body, "button", "Confirm");
const resume = (h: { container: Element }) => byText(h.container, "button", "Resume people");

async function openResume(h: { container: Element }) {
	await click(resume(h));
	await settle();
}

describe("step-up dialog", () => {
	it("opens on a 428, shows the summary, countdown and host instruction, and sends the body again with the code", async () => {
		const calls = mockHub([() => json(challenge(), 428), () => json({ paused: false })]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const box = dialog(h);
		expect(box).not.toBeNull();
		const shown = text(box as Element);
		expect(shown).toContain(SUMMARY);
		expect(shown).toMatch(/works for [12]:\d\d more/);
		expect(shown).toContain("serve.py --confirm a1b2c3d4e5f60718");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({ url: "/api/hub/pause", body: { on: false } });
		expect(isDisabled(confirmButton(h))).toBe(true);

		await type(codeField(h), "12ab34");
		expect(valueOf(codeField(h))).toBe("1234");
		await type(codeField(h), "123456");
		expect(isDisabled(confirmButton(h))).toBe(false);
		await click(confirmButton(h));
		await settle();

		expect(calls).toHaveLength(2);
		expect(calls[1]).toEqual({
			url: "/api/hub/pause",
			body: { on: false, stepUpId: "a1b2c3d4e5f60718", code: "123456" },
		});
		expect(dialog(h)).toBeNull();
		expect(text(h.container)).toContain("Resumed. People can use their access again.");
	});

	it("an app-only challenge from an older hub asks for the app alone, with no phone text", async () => {
		mockHub([() => json(challenge({ methods: ["app"] }), 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const shown = text(dialog(h) as Element);
		expect(shown).toContain("Enter the 6-digit code from your authenticator app.");
		expect(shown).not.toContain("sent to your phone");
		expect(shown).not.toContain("serve.py --confirm");
		expect(shown).toContain("serve.py --authenticator-remove");
	});

	it("shows the hub's own words: app-only, with no phone text and no host-code command", async () => {
		const body = challenge({
			methods: ["app"],
			howToGetTheCode:
				"Enter the code from your authenticator app. If you lost the phone that holds it, run `serve.py --authenticator-remove` on the hub host.",
		});
		body.error = "Confirm this with your authenticator app.";
		mockHub([() => json(body, 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const shown = text(dialog(h) as Element);
		expect(shown).toContain("Confirm this with your authenticator app.");
		expect(shown).toContain("Enter the code from your authenticator app. If you lost the phone that holds it, run");
		expect(shown).not.toContain("We sent it to your phone");
		expect(shown).not.toContain("serve.py --confirm");
		expect(shown).not.toContain("Only the app can approve");
		expect(dialog(h)?.querySelector("code")?.textContent).toBe("serve.py --authenticator-remove");
	});

	it("shows the hub's own words for a phone challenge, with the host command", async () => {
		const how = "The code was sent to your phone. On the hub host, `serve.py --confirm a1b2c3d4e5f60718` prints it.";
		mockHub([() => json(challenge({ methods: ["phone"], howToGetTheCode: how }), 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const shown = text(dialog(h) as Element);
		expect(shown).toContain(
			"The code was sent to your phone. On the hub host, serve.py --confirm a1b2c3d4e5f60718 prints it.",
		);
		expect(shown).not.toContain("We sent it to your phone");
		expect(shown).not.toContain("On the hub host you can read it with");
	});

	it("pausing is instant and never opens the dialog", async () => {
		const calls = mockHub([() => json({ paused: true })], { paused: false, by: null, since: null, broken: null });
		const { h, render } = page();
		await render();
		await click(byText(h.container, "button", "Pause all people"));
		await settle();
		expect(calls).toEqual([{ url: "/api/hub/pause", body: { on: true } }]);
		expect(dialog(h)).toBeNull();
		expect(text(h.container)).toContain("Paused.");
	});

	it("asks for the typed text first when the hub wants it, and sends it with the code", async () => {
		const calls = mockHub([() => json(challenge({ typed: "RESUME" }), 428), () => json({ paused: false })]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const typedField = h.body.querySelector('input[type="text"]:not([autocomplete="one-time-code"])');
		expect(text(dialog(h) as Element)).toContain("Type RESUME to confirm");
		await type(codeField(h), "123456");
		expect(isDisabled(confirmButton(h))).toBe(true);
		await type(typedField, "resume");
		expect(isDisabled(confirmButton(h))).toBe(true);
		await type(typedField, "RESUME");
		await click(confirmButton(h));
		await settle();
		expect(calls[1]?.body).toEqual({ on: false, stepUpId: "a1b2c3d4e5f60718", code: "123456", typed: "RESUME" });
	});

	it("keeps the dialog open on a wrong code, says how many tries are left, and accepts the next code", async () => {
		const calls = mockHub([
			() => json(challenge(), 428),
			() =>
				json(
					{ error: "That code does not match this change. 2 tries left.", reason: "wrong_code", tries_left: 2 },
					403,
				),
			() => json({ paused: false }),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "000000");
		await click(confirmButton(h));
		await settle();

		expect(dialog(h)).not.toBeNull();
		const alert = h.body.querySelector('[role="alert"]');
		expect(text(alert as Element)).toBe("That code does not match this change. 2 tries left.");
		expect(valueOf(codeField(h))).toBe("");
		expect(codeField(h)?.getAttribute("aria-invalid")).toBe("true");
		expect(codeField(h)?.getAttribute("aria-describedby")).toContain(alert?.id as string);

		await type(codeField(h), "654321");
		await click(confirmButton(h));
		await settle();
		expect(calls[2]?.body).toEqual({ on: false, stepUpId: "a1b2c3d4e5f60718", code: "654321" });
		expect(dialog(h)).toBeNull();
	});

	it("keeps the same challenge open on a code already used for another change, and accepts the next code", async () => {
		const calls = mockHub([
			() => json(challenge(), 428),
			() =>
				json(
					{ error: "That code was already used for another change. Wait for the next code.", reason: "code_used" },
					403,
				),
			() => json({ paused: false }),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();

		expect(dialog(h)).not.toBeNull();
		expect(text(h.body.querySelector('[role="alert"]') as Element)).toContain("already used for another change");
		await type(codeField(h), "654321");
		await click(confirmButton(h));
		await settle();
		expect(calls[2]?.body).toEqual({ on: false, stepUpId: "a1b2c3d4e5f60718", code: "654321" });
		expect(dialog(h)).toBeNull();
	});

	it("locks after the last wrong try and starts again with a fresh challenge", async () => {
		const calls = mockHub([
			() => json(challenge(), 428),
			() =>
				json(
					{ error: "That code does not match this change. Start again.", reason: "wrong_code", tries_left: 0 },
					403,
				),
			() => json(challenge({ id: "ffffffffffffffff", summary: "Resume access, second ask" }), 428),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "111111");
		await click(confirmButton(h));
		await settle();

		expect(text(h.body.querySelector('[role="alert"]') as Element)).toContain("Start again.");
		expect(codeField(h)).toBeNull();
		expect(confirmButton(h)).toBeNull();
		await click(byText(h.body, "button", "Start again"));
		await settle();

		expect(calls[2]).toEqual({ url: "/api/hub/pause", body: { on: false } });
		expect(text(dialog(h) as Element)).toContain("Resume access, second ask");
		expect(h.body.querySelector('[role="alert"]')).toBeNull();
		expect(codeField(h)).not.toBeNull();
		expect(getStepUpSession()?.challenge.id).toBe("ffffffffffffffff");
	});

	it("says the code expired when the hub refuses an old one, and offers Start again", async () => {
		mockHub([
			() => json(challenge(), 428),
			() => json({ error: "That code has expired or was already used. Start again.", reason: "expired" }, 403),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();

		expect(text(h.body.querySelector('[role="alert"]') as Element)).toBe(
			"That code has expired or was already used. Start again.",
		);
		expect(byText(h.body, "button", "Start again")).not.toBeNull();
		expect(getStepUpSession()?.end).toBe("expired");
	});

	it("stops accepting the code when the countdown runs out", async () => {
		const calls = mockHub([() => json(challenge({ expiresInS: 0.4 }), 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);
		expect(codeField(h)).not.toBeNull();

		await settle(700);
		expect(text(dialog(h) as Element)).toContain("This code has expired.");
		expect(codeField(h)).toBeNull();
		expect(confirmButton(h)).toBeNull();
		expect(byText(h.body, "button", "Start again")).not.toBeNull();
		expect(calls).toHaveLength(1);
	});

	it("shows the hourly limit and offers only Close", async () => {
		mockHub([
			() => json(challenge(), 428),
			() =>
				json(
					{
						error: "Too many codes were asked for in the last hour. Wait, then try again.",
						reason: "rate_limited",
					},
					429,
				),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();

		expect(text(h.body.querySelector('[role="alert"]') as Element)).toBe(
			"Too many codes were asked for in the last hour. Wait, then try again.",
		);
		expect(byText(h.body, "button", "Start again")).toBeNull();
		expect(byText(h.body, "button", "Close")).not.toBeNull();
	});

	it("shows a 429 that answers the very first ask as an ordinary error, without a dialog", async () => {
		mockHub([
			() =>
				json(
					{
						error: "Too many codes were asked for in the last hour. Wait, then try again.",
						reason: "rate_limited",
					},
					429,
				),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		expect(dialog(h)).toBeNull();
		expect(text(h.container)).toContain("Could not resume: Too many codes were asked for in the last hour.");
	});

	it("Escape cancels without sending anything more", async () => {
		const calls = mockHub([() => json(challenge(), 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);
		expect(dialog(h)).not.toBeNull();

		await keydown(window as unknown as Window, "Escape");
		await settle();
		expect(dialog(h)).toBeNull();
		expect(calls).toHaveLength(1);
		expect(text(h.container)).toContain("Cancelled. Nothing changed.");
	});

	it("labels the code field, names the dialog and puts focus in the field", async () => {
		mockHub([() => json(challenge(), 428)]);
		const { h, render } = page();
		await render();
		await openResume(h);

		const box = dialog(h) as Element;
		expect(box.getAttribute("aria-modal")).toBe("true");
		expect(box.getAttribute("aria-labelledby")).toBeTruthy();
		expect(text(h.body.querySelector(`[id="${box.getAttribute("aria-labelledby")}"]`) as Element)).toBe(
			"Confirm this change",
		);
		expect(text(h.body.querySelector(`[id="${box.getAttribute("aria-describedby")}"]`) as Element)).toBe(SUMMARY);
		const field = codeField(h) as Element;
		const label = all(h.body, "label").find(l => l.getAttribute("for") === field.id);
		expect(text(label as Element)).toBe("6-digit code");
		expect((globalThis.document as Document).activeElement).toBe(field as unknown as HTMLElement);
	});

	it("queues a second step-up behind the open one", async () => {
		const calls = mockHub([
			() => json(challenge(), 428),
			() => json(challenge({ id: "2222222222222222", summary: "Second change" }), 428),
			() => json({ paused: false }),
			() => json({ setting: {}, saved: "Saved. In effect now." }),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		const saving = saveHubSetting("security_log_retention_days", 30, 7);
		await settle();
		expect(text(dialog(h) as Element)).toContain(SUMMARY);
		expect(text(dialog(h) as Element)).not.toContain("Second change");

		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();
		expect(text(dialog(h) as Element)).toContain("Second change");
		await type(codeField(h), "654321");
		await click(confirmButton(h));
		await settle();
		await expect(saving).resolves.toEqual({ setting: {}, saved: "Saved. In effect now." });
		expect(calls[3]).toEqual({
			url: "/api/hub/settings",
			body: {
				name: "security_log_retention_days",
				value: 30,
				version: 7,
				stepUpId: "2222222222222222",
				code: "654321",
			},
		});
	});
});

describe("refusals that are about the request, not the code", () => {
	it("close the dialog and reject a stale settings save with the hub's current version", async () => {
		const calls = mockHub([
			() => json(challenge(), 428),
			() =>
				json(
					{
						error: "This setting changed since you opened it. Reload and try again.",
						reason: "stale_version",
						version: 9,
					},
					409,
				),
		]);
		const { h, render } = page();
		await render();
		const saving = saveHubSetting("scrub", false, 4);
		const outcome = saving.catch(error => error);
		await settle();
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();
		const error = await outcome;
		expect(error).toBeInstanceOf(StaleSettingError);
		expect((error as StaleSettingError).version).toBe(9);
		expect((error as StaleSettingError).message).toBe(
			"This setting changed since you opened it. Reload and try again.",
		);
		expect(dialog(h)).toBeNull();
		expect(calls).toHaveLength(2);
	});

	it("tell the caller before any code is asked when the version is already stale", async () => {
		mockHub([
			() =>
				json(
					{
						error: "This setting changed since you opened it. Reload and try again.",
						reason: "stale_version",
						version: 9,
					},
					409,
				),
		]);
		const { h, render } = page();
		await render();
		await expect(saveHubSetting("scrub", false, 4)).rejects.toBeInstanceOf(StaleSettingError);
		expect(dialog(h)).toBeNull();
	});

	for (const reason of ["extra_keys", "hidden_field", "too_many_items"]) {
		it(`reject ${reason} without a dialog loop`, async () => {
			mockHub([
				() => json(challenge(), 428),
				() => json({ error: `Refused: ${reason}.`, reason, fields: ["x"] }, 400),
			]);
			const { h, render } = page();
			await render();
			const saving = saveHubSetting("scrub", false, 4);
			const outcome = saving.catch(error => error);
			await settle();
			await type(codeField(h), "123456");
			await click(confirmButton(h));
			await settle();
			const error = await outcome;
			expect((error as { reason: string }).reason).toBe(reason);
			expect((error as { details: { fields: string[] } }).details.fields).toEqual(["x"]);
			expect(dialog(h)).toBeNull();
		});
	}

	it("show a missing_code answer in the dialog and keep it open", async () => {
		mockHub([
			() => json(challenge(), 428),
			() => json({ error: "Send the step-up id and the code together.", reason: "missing_code" }, 400),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle();
		expect(text(h.body.querySelector('[role="alert"]') as Element)).toBe(
			"Send the step-up id and the code together.",
		);
		expect(dialog(h)).not.toBeNull();
	});

	it("explain a broken security log when lifting Pause and close the dialog", async () => {
		mockHub([
			() => json({ error: "the security log is broken (chain). people stay paused", reason: "log_broken" }, 409),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		expect(dialog(h)).toBeNull();
		expect(text(h.container)).toContain("Could not resume: the security log is broken");
	});
});

describe("expiry and the code field", () => {
	it("shows a challenge that expired while it waited in the queue as expired straight away", async () => {
		mockHub([
			() => json(challenge(), 428),
			() => json(challenge({ id: "2222222222222222", summary: "Second change", expiresInS: 0.2 }), 428),
		]);
		const { h, render } = page();
		await render();
		await openResume(h);
		const second = saveHubSetting("scrub", false, 4).catch(error => error);
		await settle(500);
		await act(async () => {
			cancelStepUp();
		});
		await settle();
		const box = text(dialog(h) as Element);
		expect(box).toContain("Second change");
		expect(box).toContain("This code has expired.");
		expect(codeField(h)).toBeNull();
		expect(byText(h.body, "button", "Start again")).not.toBeNull();
		await act(async () => {
			cancelStepUp();
		});
		await second;
	});

	it("marks the session expired when the deadline passes while a confirmation is in flight and then fails", async () => {
		let n = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/hub/pause" && (init?.method ?? "GET") === "GET")
				return json({ paused: true, by: null, since: null, broken: null });
			if (n++ === 0) return json(challenge({ expiresInS: 0.3 }), 428);
			await Bun.sleep(600);
			throw new TypeError("offline");
		}) as typeof fetch);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		await settle(900);
		expect(getStepUpSession()?.end).toBe("expired");
		expect(text(dialog(h) as Element)).toContain("This code has expired.");
		expect(codeField(h)).toBeNull();
		expect(byText(h.body, "button", "Start again")).not.toBeNull();
	});

	it("clears the code on submit, and keeps it cleared and focused for Start again, even for the same challenge id", async () => {
		let n = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/hub/pause" && (init?.method ?? "GET") === "GET")
				return json({ paused: true, by: null, since: null, broken: null });
			n++;
			if (n === 2) {
				await Bun.sleep(100);
				return json({ error: "That code has expired or was already used. Start again.", reason: "expired" }, 403);
			}
			return json(challenge(), 428);
		}) as typeof fetch);
		const { h, render } = page();
		await render();
		await openResume(h);
		await type(codeField(h), "123456");
		await click(confirmButton(h));
		expect(valueOf(codeField(h))).toBe("");
		await settle(300);
		expect(codeField(h)).toBeNull();
		await click(byText(h.body, "button", "Start again"));
		await settle();
		expect(getStepUpSession()?.challenge.id).toBe("a1b2c3d4e5f60718");
		expect(valueOf(codeField(h))).toBe("");
		expect((globalThis.document as Document).activeElement).toBe(codeField(h) as unknown as HTMLElement);
	});
});

describe("Pause state", () => {
	it("applies a successful pause at once, before the hub is read again", async () => {
		mockHub([() => json({ paused: true })], n =>
			n === 1 ? json({ paused: false, by: null, since: null, broken: null }) : new Promise<Response>(() => {}),
		);
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("Running");
		await click(byText(h.container, "button", "Pause all people"));
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Paused from the dashboard on ");
		expect(shown).not.toContain("Running");
		expect(shown).not.toContain("Not paused");
	});

	it("says the state is unknown, not the old one, when the refresh fails", async () => {
		mockHub([() => json({ paused: true })], n =>
			n === 1 ? json({ paused: false, by: null, since: null, broken: null }) : json({ error: "down" }, 500),
		);
		const { h, render } = page();
		await render();
		await settle();
		await click(byText(h.container, "button", "Pause all people"));
		await settle(100);
		const shown = text(h.container);
		expect(shown).toContain("State unknown: couldn't reach the hub.");
		expect(shown).not.toContain("Running");
		expect(shown).not.toContain("Not paused");
		expect(isDisabled(resume(h))).toBe(false);
	});

	it("shows who paused it and when", async () => {
		mockHub([], { paused: true, by: "owner-dashboard", since: 1796000000, broken: null });
		const { h, render } = page();
		await render();
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Paused");
		expect(shown).toContain("Paused from the dashboard on ");
		expect(isDisabled(byText(h.container, "button", "Pause all people"))).toBe(true);
		expect(isDisabled(resume(h))).toBe(false);
	});

	it("says so plainly when the hub paused it itself", async () => {
		mockHub([], { paused: true, by: null, since: null, broken: null });
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("the hub paused it itself");
	});

	it("shows a running hub, and disables Resume", async () => {
		mockHub([], { paused: false, by: null, since: null, broken: null });
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("Running");
		expect(isDisabled(resume(h))).toBe(true);
		expect(isDisabled(byText(h.container, "button", "Pause all people"))).toBe(false);
	});

	it("explains a broken log in plain words and disables Resume", async () => {
		mockHub([], { paused: true, by: "owner-cli", since: 1796000000, broken: "chain" });
		const { h, render } = page();
		await render();
		await settle();
		const alert = h.container.querySelector('[role="alert"]');
		expect(text(alert as Element)).toContain("The security log is broken (chain), so people stay paused.");
		expect(text(alert as Element)).toContain("--force-lift-pause");
		expect(isDisabled(resume(h))).toBe(true);
	});
});

describe("Settings saves", () => {
	it("go through the dialog and are sent again with the same name, value and version", async () => {
		const calls = mockHub([
			() => json(challenge({ summary: "Turn off: scrub secrets" }), 428),
			() => json({ setting: { name: "scrub" }, saved: "Saved. In effect now." }),
		]);
		const { h, render } = page();
		await render();
		const saving = saveHubSetting("scrub", false, 4);
		await settle();
		expect(text(dialog(h) as Element)).toContain("Turn off: scrub secrets");
		await type(codeField(h), "246810");
		await click(confirmButton(h));
		await settle();
		await expect(saving).resolves.toMatchObject({ saved: "Saved. In effect now." });
		expect(calls.map(c => c.body)).toEqual([
			{ name: "scrub", value: false, version: 4 },
			{ name: "scrub", value: false, version: 4, stepUpId: "a1b2c3d4e5f60718", code: "246810" },
		]);
	});

	it("reject with a cancel when the dialog is closed, and pass other errors through", async () => {
		mockHub([
			() => json(challenge(), 428),
			() => json({ error: "That value is out of range.", reason: "invalid" }, 400),
		]);
		const { h, render } = page();
		await render();
		const saving = resetHubSetting("scrub", 4);
		const outcome = saving.catch(error => error);
		await settle();
		await keydown(window as unknown as Window, "Escape");
		expect(await outcome).toBeInstanceOf(StepUpCancelledError);
		expect(dialog(h)).toBeNull();
		await expect(saveHubSetting("scrub", 999, 4)).rejects.toThrow("That value is out of range.");
	});
});

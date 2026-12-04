import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { AuthenticatorCard, groupSecret } from "../src/client/routes/settings/AuthenticatorCard";
import { COPY, pktDateTime, t } from "../src/client/routes/settings/authenticator-copy";
import { byText, click, isDisabled, mount, settle, text, type, unmount } from "./helpers/memory-dom";
import { challengeBody, json, mockHub, posts } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
});

const URI = "otpauth://totp/omp%20hub:Casey?secret=JBSWY3DPEHPK3PXP&issuer=omp%20hub";
const SECRET = "JBSWY3DPEHPK3PXP";
const OFF = { enrolled: false, enrolledAt: null, lastChange: null, lockedLast24h: 0, appLockedUntil: null };
const ON = {
	enrolled: true,
	enrolledAt: 1796000000,
	lastChange: { at: 1796000000, kind: "enrolled" },
	lockedLast24h: 0,
	appLockedUntil: null,
};

const dialog = (h: { body: Element }) => h.body.querySelector('[role="dialog"]');
const codeField = (h: { body: Element }) => h.body.querySelector('input[autocomplete="one-time-code"]');

function page() {
	const h = mount();
	return {
		h,
		render: () =>
			h.render(
				<>
					<AuthenticatorCard active />
					<StepUpDialog />
				</>,
			),
	};
}

/** A hub whose status is `status()` and whose start/remove ask for a code first. */
function hub(status: () => unknown, extra?: (url: string, body: Record<string, unknown>) => Response | undefined) {
	return mockHub(call => {
		if (call.method === "GET" && call.url === "/api/hub/authenticator") return status();
		const custom = extra?.(call.url, call.body);
		if (custom) return custom;
		if (call.url === "/api/hub/authenticator/start")
			return call.body.code ? { uri: URI, secret: SECRET } : json(challengeBody("Set up an authenticator app"), 428);
		if (call.url === "/api/hub/authenticator/remove")
			return call.body.code ? { removed: true } : json(challengeBody("Remove your authenticator app"), 428);
		return undefined;
	});
}

async function enroll(h: ReturnType<typeof mount>) {
	await click(byText(h.container, "button", "Set up"));
	await settle();
	await type(codeField(h), "123456");
	await click(byText(h.body, "button", "Confirm"));
	await settle();
}

describe("Authenticator card: protected-change notes", () => {
	it("warns before Replace or Remove that protected changes wait 24 h, and says they take the app code only", async () => {
		hub(() => ({ ...ON, lastChange: { at: 1_700_000_000, kind: "enrolled" } }));
		const { h, render } = page();
		await render();
		await settle();
		const shown = text(h.container);
		expect(shown).toContain(COPY["auth.replace.warn"]);
		expect(shown).toContain(COPY["auth.protectednote"]);
		expect(shown).not.toContain("Protected changes are blocked until");
	});

	it("says until when saving is held after a recent change", async () => {
		const at = Math.floor(Date.now() / 1000) - 3600;
		hub(() => ({ ...ON, lastChange: { at, kind: "replaced" } }));
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain(t("auth.holdnote", { until: pktDateTime(at + 86400) }));
	});
});

describe("Authenticator card", () => {
	it("is hidden when the hub answers 404", async () => {
		mockHub(() => undefined);
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).not.toContain("Authenticator app");
	});

	it("offers Set up when nothing is enrolled", async () => {
		hub(() => OFF);
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("Authenticator app");
		expect(byText(h.container, "button", "Set up")).not.toBeNull();
		expect(byText(h.container, "button", "Replace")).toBeNull();
	});

	it("says step-up codes are off, and shows the QR at once without a code prompt", async () => {
		const calls = hub(
			() => ({ ...OFF, stepUp: false }),
			(url, body) => (url === "/api/hub/authenticator/start" ? json({ uri: URI, secret: SECRET }) : undefined),
		);
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain(
			"Step-up codes are switched off on this hub. You can set up the app now; it is used once codes are switched back on.",
		);
		await click(byText(h.container, "button", "Set up"));
		await settle();
		expect(dialog(h)).toBeNull();
		expect(text(h.container)).toContain(groupSecret(SECRET));
		expect(posts(calls).length).toBe(1);
	});

	it("notes codes are off for an enrolled app, and stays quiet when stepUp is true or absent", async () => {
		hub(() => ({ ...ON, stepUp: false }));
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("Step-up codes are switched off on this hub.");
		await unmount();
		clearQueryCache();
		hub(() => ON);
		const again = page();
		await again.render();
		await settle();
		expect(text(again.h.container)).not.toContain("switched off");
	});

	it("shows the QR from the URI and the secret in groups after the step-up, then confirms", async () => {
		const calls = hub(
			() => OFF,
			url => (url === "/api/hub/authenticator/confirm" ? json({ enrolled: true }) : undefined),
		);
		const { h, render } = page();
		await render();
		await settle();
		await enroll(h);
		expect(posts(calls, "/api/hub/authenticator/start")).toHaveLength(2);
		expect(h.container.querySelector("svg.pair-qr path[fill='#000']")).not.toBeNull();
		expect(text(h.container)).toContain("JBSW Y3DP EHPK 3PXP");
		const confirm = byText(h.container, "button", "Confirm") as Element;
		expect(isDisabled(confirm)).toBe(true);
		await type(h.container.querySelector("#authenticator-code"), "654321");
		await click(confirm);
		await settle();
		expect(posts(calls, "/api/hub/authenticator/confirm")[0]?.body).toEqual({ code: "654321" });
		expect(text(h.container)).toContain("Authenticator app set up.");
		expect(h.container.querySelector("svg.pair-qr")).toBeNull();
	});

	it("keeps the QR after a wrong code and shows the tries left", async () => {
		hub(
			() => OFF,
			url =>
				url === "/api/hub/authenticator/confirm"
					? json({ error: "Wrong code.", reason: "wrong_code", tries_left: 4 }, 403)
					: undefined,
		);
		const { h, render } = page();
		await render();
		await settle();
		await enroll(h);
		await type(h.container.querySelector("#authenticator-code"), "000000");
		await click(byText(h.container, "button", "Confirm"));
		await settle();
		expect(text(h.container)).toContain("4 tries left");
		expect(h.container.querySelector("svg.pair-qr")).not.toBeNull();
	});

	it.each([
		["locked", 403, "Too many wrong codes"],
		["no_pending", 409, "no longer pending"],
	])("goes back to Set up on %s, dropping the secret", async (reason, status, words) => {
		hub(
			() => OFF,
			url =>
				url === "/api/hub/authenticator/confirm"
					? json({ error: "No.", reason, tries_left: 0 }, status)
					: undefined,
		);
		const { h, render } = page();
		await render();
		await settle();
		await enroll(h);
		await type(h.container.querySelector("#authenticator-code"), "000000");
		await click(byText(h.container, "button", "Confirm"));
		await settle();
		expect(text(h.container)).toContain(words);
		expect(h.container.querySelector("svg.pair-qr")).toBeNull();
		expect(h.container.innerHTML).not.toContain("JBSW");
		expect(byText(h.container, "button", "Set up")).not.toBeNull();
	});

	it("drops the secret when the card unmounts", async () => {
		hub(() => OFF);
		const { h, render } = page();
		await render();
		await settle();
		await enroll(h);
		expect(text(h.container)).toContain("JBSW");
		await h.render(<div />);
		await settle();
		expect(h.container.innerHTML).not.toContain("JBSW");
		await h.render(<AuthenticatorCard active />);
		await settle();
		expect(h.container.innerHTML).not.toContain("JBSW");
		expect(h.container.querySelector("svg.pair-qr")).toBeNull();
	});

	it("shows a set-up app with its last change, and warns about locked attempts", async () => {
		hub(() => ({ ...ON, lockedLast24h: 3 }));
		const { h, render } = page();
		await render();
		await settle();
		const shown = text(h.container);
		expect(shown).toContain("Set up on");
		expect(shown).toContain("Last change: Set up");
		expect(shown).toContain("Locked attempts in the last 24 h: 3");
		expect(h.container.querySelector('[data-tone="warn"]')).not.toBeNull();
		expect(byText(h.container, "button", "Replace")).not.toBeNull();
		expect(byText(h.container, "button", "Remove")).not.toBeNull();
	});

	it("shows the last change when not set up, after a removal", async () => {
		hub(() => ({ ...OFF, lastChange: { at: 1796000000, kind: "removed" } }));
		const { h, render } = page();
		await render();
		await settle();
		expect(text(h.container)).toContain("Last change: Removed");
		expect(byText(h.container, "button", "Set up")).not.toBeNull();
	});

	it("says app codes are paused while appLockedUntil is in the future, and not after it", async () => {
		const future = Math.floor(Date.now() / 1000) + 600;
		hub(() => ({ ...ON, appLockedUntil: future }));
		const a = page();
		await a.render();
		await settle();
		expect(text(a.h.container)).toContain("App codes are paused until");
		expect(text(a.h.container)).toContain("serve.py --authenticator-remove");
		expect(text(a.h.container)).not.toContain("serve.py --confirm");
		expect(text(a.h.container)).not.toContain("phone code");
		expect(text(a.h.container)).not.toContain("approves changes");
		await unmount();
		clearQueryCache();
		hub(() => ({ ...ON, appLockedUntil: Math.floor(Date.now() / 1000) - 5 }));
		const b = page();
		await b.render();
		await settle();
		expect(text(b.h.container)).not.toContain("App codes are paused");
		expect(text(b.h.container)).toContain("approves changes");
	});

	it("reads the status again when the tab becomes active", async () => {
		let reads = 0;
		hub(() => (++reads, ON));
		const h = mount();
		await h.render(<AuthenticatorCard active={false} />);
		await settle();
		const before = reads;
		await h.render(<AuthenticatorCard active />);
		await settle();
		expect(reads).toBeGreaterThan(before);
	});

	it("does not warn when nothing was locked, and Remove goes through the step-up", async () => {
		const calls = hub(() => ON);
		const { h, render } = page();
		await render();
		await settle();
		expect(h.container.querySelector('[data-tone="warn"]')).toBeNull();
		await click(byText(h.container, "button", "Remove"));
		await settle();
		await type(codeField(h), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/authenticator/remove")).toHaveLength(2);
		expect(text(h.container)).toContain("Authenticator app removed.");
	});
});

describe("step-up dialog text", () => {
	it("mentions the app when the challenge lists it", async () => {
		mockHub(call =>
			call.method === "GET" ? OFF : json(challengeBody("Do a thing", { methods: ["app", "phone"] }), 428),
		);
		const { h, render } = page();
		await render();
		await settle();
		await click(byText(h.container, "button", "Set up"));
		await settle();
		const shown = text(dialog(h) as Element);
		expect(shown).toContain("Enter the 6-digit code from your authenticator app, or the code sent to your phone.");
		expect(shown).toContain("serve.py --confirm");
	});

	it("keeps the phone text for phone-only and for an older hub without methods", async () => {
		for (const over of [{ methods: ["phone"] }, {}]) {
			mockHub(call => (call.method === "GET" ? OFF : json(challengeBody("Do a thing", over), 428)));
			const { h, render } = page();
			await render();
			await settle();
			await click(byText(h.container, "button", "Set up"));
			await settle();
			const shown = text(dialog(h) as Element);
			expect(shown).toContain("We sent it to your phone.");
			expect(shown).not.toContain("authenticator app, or");
			expect(shown).toContain("serve.py --confirm");
			await act(async () => {
				cancelStepUp();
			});
			await unmount();
			clearQueryCache();
		}
	});
});

describe("groupSecret", () => {
	it("splits in fours", () => {
		expect(groupSecret("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
	});
});

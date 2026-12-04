import { describe, expect, test } from "bun:test";
import {
	type DigestSubscription,
	dayLabel,
	deliveryText,
	ownerSubscription,
	subscriptionError,
	toggled,
	WEEKDAYS,
	withOwnerSubscription,
} from "./digest";

const owner: DigestSubscription = {
	person: "owner",
	channel: "slack",
	slack_member_id: null,
	time: "09:00",
	tz: "Asia/Karachi",
	days: [...WEEKDAYS],
	sections: ["totals"],
	enabled: true,
};

describe("subscription editing", () => {
	test("finds the owner's row and leaves the others alone when saving", () => {
		const other = { ...owner, person: "p-sam", time: "18:00" };
		const rows = [other, owner];
		expect(ownerSubscription({ name: "digest_subscriptions", value: rows, version: 1 })).toEqual(owner);
		const saved = withOwnerSubscription(rows, { ...owner, time: "07:30", slack_member_id: " U012ABCDEF " });
		expect(saved[0]).toEqual(other);
		expect(saved[1]).toMatchObject({ person: "owner", time: "07:30", slack_member_id: "U012ABCDEF" });
	});

	test("an empty member id is saved as null, and a missing owner row is added", () => {
		expect(withOwnerSubscription([], { ...owner, slack_member_id: "  " })[0]?.slack_member_id).toBeNull();
		expect(ownerSubscription({ name: "x", value: "nope", version: 0 })).toBeNull();
	});

	test("says why a subscription cannot be saved", () => {
		expect(subscriptionError(owner)).toBeNull();
		expect(subscriptionError({ ...owner, time: "9am" })).toBe("Send time is HH:MM, like 09:00.");
		expect(subscriptionError({ ...owner, slack_member_id: "bob" })).toBe("A Slack member ID looks like U012ABCDEF.");
		expect(subscriptionError({ ...owner, channel: "ntfy", slack_member_id: "bob" })).toBeNull();
		expect(subscriptionError({ ...owner, days: [] })).toBe("Pick at least one day.");
	});

	test("toggling keeps the section order", () => {
		expect(toggled(["totals", "coverage"], "failures", ["totals", "failures", "coverage"])).toEqual([
			"totals",
			"failures",
			"coverage",
		]);
		expect(toggled(["totals", "failures"], "totals", ["totals", "failures"])).toEqual(["failures"]);
	});
});

describe("what the page says", () => {
	test("delivery in plain words", () => {
		expect(deliveryText({ status: "sent", route: "slack" })).toBe("Sent by Slack");
		expect(deliveryText({ status: "fallback", route: "ntfy", reason: "no Slack member ID is set" })).toBe(
			"Sent by ntfy instead of Slack: no Slack member ID is set",
		);
		expect(deliveryText({ status: "failed", route: "slack", reason: "Slack said invalid_auth" })).toBe(
			"Not sent: Slack said invalid_auth",
		);
		expect(deliveryText({ status: "missed" })).toContain("not ready in time");
		expect(deliveryText(undefined)).toBe("Not sent yet");
	});

	test("a day reads as a date", () => {
		expect(dayLabel("2026-11-26")).toBe("Thu, 26 Nov 2026");
		expect(dayLabel("garbage")).toBe("garbage");
	});
});

describe("links", () => {
	test("a project line opens that project's view and a session line its session", async () => {
		const { refHref } = await import("./digest");
		expect(refHref({ kind: "project", path: "/p/school management" })).toBe(
			"#/projects?project=%2Fp%2Fschool%20management",
		);
		expect(refHref({ kind: "project", path: null, label: "acme/x" })).toBe("#/projects?project=acme%2Fx");
		expect(refHref({ kind: "session", session: "01a1e593" })).toBe("#/sessions/01a1e593");
	});
});

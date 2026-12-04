import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Shell } from "../src/client/app/Shell";
import { StepUpDialog } from "../src/client/app/StepUpDialog";
import { parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import { inboxPollMs, testFailure, waitingFor } from "../src/client/data/inbox";
import { HubError } from "../src/client/data/hub";
import { clearQueryCache } from "../src/client/data/query-store";
import { cancelStepUp } from "../src/client/data/stepup";
import { InboxRoute } from "../src/client/routes/InboxRoute";
import { MyAlertsRoute } from "../src/client/routes/MyAlertsRoute";
import { ProjectRepos } from "../src/client/routes/ProjectRepos";
import { PendingDigests } from "../src/client/routes/PendingDigests";
import { HubSettingsTab } from "../src/client/routes/settings/HubSettingsTab";
import { PeopleTab } from "../src/client/routes/settings/PeopleTab";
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
import { challengeBody, type HubCall, json, mockHub, posts } from "./helpers/hub-mock";

beforeEach(() => clearQueryCache());
afterEach(async () => {
	clearQueryCache();
	await act(async () => {
		cancelStepUp();
	});
	await unmount();
	resetFleetForTests();
});

const NOW = 1_796_000_000_000;
const OWNER = { id: "owner", name: "Casey" };
const SAM = { id: "p1", name: "Sam Taylor" };

const item = (over: Record<string, unknown> = {}) => ({
	id: "i0123456789ab",
	machine: "macbook",
	machineName: "MacBook",
	session: "s1",
	project: "sms",
	sessionName: "Fix login",
	kind: "plan",
	kindLabel: "Plan to approve",
	since: NOW - 12 * 60_000,
	openedAt: NOW - 12 * 60_000,
	assignee: OWNER,
	escalated: false,
	escalatedAt: null,
	held: 0,
	stale: false,
	canAnswer: true,
	canReassign: false,
	note: null,
	assignees: [OWNER, SAM],
	...over,
});

const inbox = (items: unknown[], over: Record<string, unknown> = {}) => ({
	items,
	count: items.length,
	notices: [],
	now: NOW,
	refreshS: 15,
	checkedAt: NOW - 3000,
	...over,
});

/** The owner by default: `/me` answers `{owner: true}`. A person passes their own `/me`. */
function hub(handler: (call: HubCall) => Response | unknown, me: unknown = { owner: true }) {
	return mockHub(call => (call.url === "/api/hub/me" ? me : handler(call)));
}

const PERSON = {
	id: "p1",
	name: "Sam Taylor",
	login: "sam@example.com",
	grants: [{ id: "g1", role: "Manager", scope: "project:sms", permissions: ["approve_plans"], expiresAt: null }],
	warnMinutes: 15,
	ending: [],
	ownerName: "Casey",
};

async function openItems(h: { container: Element }) {
	await click(byText(h.container, '[role="tab"]', "Inbox items"));
	await settle();
}

describe("Inbox › Inbox items", () => {
	it("shows the loading state while the hub answers", async () => {
		const release = Promise.withResolvers<void>();
		const real = hub(call => (call.url === "/api/hub/inbox" ? inbox([]) : undefined));
		const answer = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/hub/inbox") await release.promise;
			return answer(input, init);
		}) as typeof fetch;
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, '[role="tab"]', "Inbox items"));
		expect(h.container.querySelector(".skeleton")).not.toBeNull();
		release.resolve();
		await settle();
		expect(h.container.querySelector(".skeleton")).toBeNull();
		expect(real.some(c => c.url === "/api/hub/inbox")).toBe(true);
	});

	it("marks every rendered item as a scroll anchor", async () => {
		hub(call => (call.url === "/api/hub/inbox" ? inbox([item(), item({ id: "i2" })]) : undefined));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		const cards = all(h.container, "article.held-item");
		expect(cards).toHaveLength(2);
		expect(cards.every(card => card.hasAttribute("data-anchor"))).toBe(true);
	});

	it("lists the rows with kind, project, machine, waiting time and assignee", async () => {
		hub(call =>
			call.url === "/api/hub/inbox"
				? inbox([
						item(),
						item({
							id: "i2",
							kind: "question",
							kindLabel: "Question",
							project: "oms",
							machineName: "Mini",
							assignee: SAM,
						}),
					])
				: undefined,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		const cards = all(h.container, "article.held-item");
		expect(cards).toHaveLength(2);
		expect(text(cards[0])).toContain("Plan to approve");
		expect(text(cards[0])).toContain("sms on MacBook");
		expect(text(cards[0])).toContain("Waiting 12 min");
		expect(text(cards[0])).toContain("Assigned to Casey");
		expect(text(cards[1])).toContain("Question");
		expect(text(cards[1])).toContain("Assigned to Sam Taylor");
		expect(text(h.container)).toContain("Inbox items (2)");
		expect(text(h.container)).toContain("refreshes every 15 s");
	});

	it("marks an escalated item, its held answers and a stale machine", async () => {
		hub(call =>
			call.url === "/api/hub/inbox"
				? inbox([item({ escalated: true, escalatedAt: NOW - 1000, held: 2, stale: true, heldBy: ["Sam Taylor"] })])
				: undefined,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		const card = text(h.container.querySelector("article.held-item") as Element);
		expect(card).toContain("Escalated");
		expect(card).toContain("2 held answers");
		expect(card).toContain("Stale");
		expect(card).toContain("Held answers from Sam Taylor.");
	});

	it("shows the hub's notices about machines it could not read", async () => {
		hub(call =>
			call.url === "/api/hub/inbox"
				? inbox([], {
						notices: [
							{
								machine: "mini",
								kind: "unreachable",
								text: "Mini did not answer, so its items may be missing.",
							},
						],
					})
				: undefined,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		expect(text(h.container)).toContain("Mini did not answer, so its items may be missing.");
		expect(text(h.container)).toContain("Nothing is waiting for an answer");
	});

	it("offers Reassign only when the hub says it can, and sends the chosen person", async () => {
		let current = [item({ canReassign: true }), item({ id: "i2", session: "s2", project: "oms" })];
		const calls = hub(call => {
			if (call.url === "/api/hub/inbox") return inbox(current);
			if (call.url === "/api/hub/inbox/i0123456789ab/reassign") {
				current = [item({ canReassign: true, assignee: SAM }), current[1]];
				return { item: current[0] };
			}
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		expect(all(h.container, "select")).toHaveLength(1);
		await type(h.container.querySelector("select"), "p1");
		await settle();
		expect(posts(calls, "/api/hub/inbox/i0123456789ab/reassign")[0]?.body).toEqual({ person: "p1" });
		expect(text(h.container)).toContain("Assigned to Sam Taylor");
	});

	it("says why a reassign was refused, in the hub's words", async () => {
		hub(call => {
			if (call.url === "/api/hub/inbox") return inbox([item({ canReassign: true })]);
			if (call.url.endsWith("/reassign"))
				return json(
					{ error: "Sam Taylor can't answer this. Share it with them first.", code: "cannot_answer" },
					400,
				);
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		await type(h.container.querySelector("select"), "p1");
		await settle();
		expect(text(h.container.querySelector('[role="alert"], [role="status"].hub-notice') ?? h.container)).toContain(
			"Share it with them first.",
		);
		expect(text(h.container)).toContain("Assigned to Casey");
	});

	it("asks for a code when the hub wants one, and sends the reassign again with it", async () => {
		const calls = hub(call => {
			if (call.url === "/api/hub/inbox") return inbox([item({ canReassign: true })]);
			if (call.url.endsWith("/reassign"))
				return call.body.code ? { item: item() } : json(challengeBody("Reassign Plan to approve"), 428);
			return undefined;
		});
		const h = mount();
		await h.render(
			<>
				<InboxRoute active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await openItems(h);
		await type(h.container.querySelector("select"), "p1");
		await settle();
		expect(text(h.body)).toContain("Reassign Plan to approve");
		expect(posts(calls, "/api/hub/inbox/i0123456789ab/reassign")).toHaveLength(1);
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		const sent = posts(calls, "/api/hub/inbox/i0123456789ab/reassign");
		expect(sent).toHaveLength(2);
		expect(sent[0]?.body).toEqual({ person: "p1" });
		expect(sent[1]?.body).toEqual({ person: "p1", stepUpId: "a1b2c3d4e5f60718", code: "123456" });
	});

	it("shows the error with Try again, then the rows", async () => {
		let failing = true;
		hub(call => {
			if (call.url !== "/api/hub/inbox") return undefined;
			return failing ? json({ error: "The inbox is busy." }, 500) : inbox([item()]);
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"Could not load the inbox: The inbox is busy.",
		);
		failing = false;
		await click(byText(h.container, "button", "Try again"));
		await settle();
		expect(text(h.container)).toContain("Plan to approve");
	});

	it("says so when this hub keeps no inbox", async () => {
		hub(() => undefined);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		expect(text(h.container)).toContain("No inbox on this hub");
	});

	it("shows a person only the items, never the Held tab, and never asks for held text", async () => {
		const calls = hub(
			call => (call.url === "/api/hub/inbox" ? inbox([item({ canReassign: false })]) : undefined),
			PERSON,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		expect(all(h.container, '[role="tab"]')).toHaveLength(0);
		expect(text(h.container)).toContain("Plan to approve");
		expect(text(h.container)).toContain("Casey sees the rest.");
		expect(calls.some(c => c.url === "/api/hub/held")).toBe(false);
		expect(all(h.container, "select")).toHaveLength(0);
	});

	it("asks nothing while the page is hidden", async () => {
		const calls = hub(() => inbox([]));
		const h = mount();
		await h.render(<InboxRoute active={false} />);
		await settle();
		expect(calls.filter(c => c.url !== "/api/hub/me")).toHaveLength(0);
	});

	it("asks again on the interval the hub names, never faster than every 5 seconds", () => {
		expect(inboxPollMs(20)).toBe(20_000);
		expect(inboxPollMs(1)).toBe(5000);
		expect(inboxPollMs(null)).toBe(15_000);
		expect(waitingFor(NOW - 30_000, NOW)).toBe("Waiting less than a minute");
		expect(waitingFor(NOW - 125 * 60_000, NOW)).toBe("Waiting 2h 5m");
	});
});

const ALERTS = {
	owner: false,
	route: { channel: "ntfy", types: ["approval"] },
	channels: ["ntfy", "slack"],
	types: [
		{ id: "approval", label: "A plan or question needs you" },
		{ id: "escalation", label: "Something waited too long" },
	],
	ntfyTopicSet: true,
	slackReady: true,
	problem: null,
	digest: [],
	note: null,
};

function alertsHub(over: Record<string, unknown> = {}, extra: (call: HubCall) => Response | unknown = () => undefined) {
	return hub(
		call => (call.url === "/api/hub/me/alerts" && call.method === "GET" ? { ...ALERTS, ...over } : extra(call)),
		PERSON,
	);
}

describe("My alerts", () => {
	it("shows the channel and kinds, and the ntfy topic only as set", async () => {
		alertsHub();
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(h.container.querySelector('input[aria-label="ntfy"]')).not.toBeNull();
		expect(h.container.querySelector('input[aria-label="Slack message"]')).not.toBeNull();
		expect(text(h.container)).toContain("ntfy topic: set");
		expect(text(h.container)).toContain("A plan or question needs you");
		const field = h.container.querySelector("input[type=password]") as Element;
		expect(field.getAttribute("placeholder")).toBe("set (type to replace)");
		expect(text(h.container)).not.toContain("secret-topic");
	});

	it("sends a typed topic once, then clears the field and keeps showing only 'set'", async () => {
		const calls = alertsHub({}, call =>
			call.url === "/api/hub/me/alerts" && call.method === "POST" ? { ...ALERTS, saved: "Saved." } : undefined,
		);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await type(h.container.querySelector("input[type=password]"), "secret-topic");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls, "/api/hub/me/alerts")[0]?.body).toEqual({
			channel: "ntfy",
			types: ["approval"],
			ntfyTopic: "secret-topic",
		});
		expect(text(h.container)).toContain("Saved.");
		expect(text(h.container)).not.toContain("secret-topic");
	});

	it("does not send a topic that was not typed", async () => {
		const calls = alertsHub({}, call => (call.method === "POST" ? { ...ALERTS, saved: "Saved." } : undefined));
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls, "/api/hub/me/alerts")[0]?.body).toEqual({ channel: "ntfy", types: ["approval"] });
	});

	it("shows the hub's field error under the field", async () => {
		alertsHub({}, call =>
			call.method === "POST"
				? json({ error: "Use letters, numbers, dashes and underscores for the topic.", field: "ntfyTopic" }, 400)
				: undefined,
		);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await type(h.container.querySelector("input[type=password]"), "bad topic!");
		await click(byText(h.container, "button", "Save"));
		await settle();
		const error = h.container.querySelector("p.access-error") as Element;
		expect(text(error)).toBe("Use letters, numbers, dashes and underscores for the topic.");
		expect(h.container.querySelector("input[type=password]")?.getAttribute("aria-invalid")).toBe("true");
	});

	it("asks for at least one kind of alert before it sends anything", async () => {
		const calls = alertsHub({ route: { channel: "ntfy", types: [] } });
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await click(byText(h.container, "button", "Save"));
		expect(text(h.container)).toContain("Pick at least one kind of alert.");
		expect(posts(calls)).toHaveLength(0);
	});

	it("sends a test alert and says it went", async () => {
		const calls = alertsHub({}, call =>
			call.url === "/api/hub/me/alerts/test" ? { sent: true, channel: "ntfy" } : undefined,
		);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await click(byText(h.container, "button", "Send a test alert"));
		await settle();
		expect(posts(calls, "/api/hub/me/alerts/test")).toHaveLength(1);
		expect(text(h.container)).toContain("Test alert sent by ntfy.");
	});

	it("says a test was sent too soon (429) and that a send failed (502)", async () => {
		let status = 429;
		alertsHub({}, call =>
			call.url === "/api/hub/me/alerts/test"
				? json(
						status === 429
							? { error: "Wait 30 seconds between tests." }
							: { error: "ntfy did not accept the alert." },
						status,
					)
				: undefined,
		);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		await click(byText(h.container, "button", "Send a test alert"));
		await settle();
		expect(text(h.container)).toContain("Wait 30 seconds between tests.");
		status = 502;
		await click(byText(h.container, "button", "Send a test alert"));
		await settle();
		expect(text(h.container)).toContain("ntfy did not accept the alert.");
		expect(testFailure(new HubError(429, "/x", "HTTP error 429", null, null))).toContain("Wait half a minute");
		expect(testFailure(new HubError(502, "/x", "HTTP error 502", null, null))).toContain("did not go through");
	});

	it("disables Send a test alert and Turn alerts off until a route is saved, and says so", async () => {
		alertsHub({ route: null, ntfyTopicSet: false });
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(isDisabled(byText(h.container, "button", "Send a test alert"))).toBe(true);
		expect(isDisabled(byText(h.container, "button", "Turn alerts off"))).toBe(true);
		expect(text(h.container)).toContain("You are not getting alerts yet.");
	});

	it("warns when Slack has no member ID the owner entered", async () => {
		alertsHub({ route: { channel: "slack", types: ["approval"] }, slackReady: false });
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(text(h.container)).toContain(
			"We couldn't find your Slack account. Ask Casey to check your Slack email in People.",
		);
	});

	it("shows the digest waiting for the owner, and the paused one, in the hub's words", async () => {
		alertsHub({
			digest: [
				{
					channel: "slack",
					time: "09:00",
					tz: "PKT",
					days: [],
					sections: [],
					enabled: true,
					state: "waiting",
					text: "",
				},
				{
					channel: "ntfy",
					time: "09:00",
					tz: "PKT",
					days: [],
					sections: [],
					enabled: true,
					state: "paused",
					text: "Paused: you no longer have access to costs.",
				},
			],
		});
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		const digest = text(h.container.querySelector('section[aria-label="Digest"]') as Element);
		expect(digest).toContain("Waiting for Casey to approve");
		expect(digest).toContain("Paused: you no longer have access to costs.");
	});

	it("says there is no digest when none is set up", async () => {
		alertsHub();
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(text(h.container)).toContain("You have no digest. Casey can set one up for you.");
	});

	it("shows the loading state, then the error with Try again", async () => {
		let failing = true;
		hub(call => {
			if (call.url !== "/api/hub/me/alerts") return undefined;
			return failing ? json({ error: "Alerts are down." }, 500) : ALERTS;
		}, PERSON);
		const answer = globalThis.fetch;
		const release = Promise.withResolvers<void>();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/hub/me/alerts") await release.promise;
			return answer(input, init);
		}) as typeof fetch;
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(h.container.querySelector(".skeleton")).not.toBeNull();
		release.resolve();
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"Could not load your alerts: Alerts are down.",
		);
		failing = false;
		await click(byText(h.container, "button", "Try again"));
		await settle();
		expect(text(h.container)).toContain("A plan or question needs you");
	});

	it("says so when this hub keeps no alerts", async () => {
		hub(() => undefined, PERSON);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(text(h.container)).toContain("No alerts on this hub");
	});
});

describe("Digest › Waiting for you (owner)", () => {
	const PENDING = {
		id: "d0123456789ab",
		person: SAM,
		requestedBy: { id: "p2", name: "Jo" },
		createdAt: NOW,
		subscription: { channel: "slack", time: "09:00", tz: "PKT", days: ["mon", "tue"], enabled: true },
		text: "Jo asked for a daily digest for Sam Taylor.",
	};

	it("lists each request with who asked and what, and nothing is sent until the owner decides", async () => {
		hub(call => (call.url === "/api/hub/digest/pending" ? { pending: [PENDING] } : undefined));
		const h = mount();
		await h.render(<PendingDigests active />);
		await settle();
		const card = text(h.container.querySelector("article") as Element);
		expect(card).toContain("Jo asked for a daily digest for Sam Taylor.");
		expect(card).toContain("Slack message · at 09:00 PKT · mon, tue");
		expect(text(h.container)).toContain("Waiting for you (1)");
	});

	it("approves and rejects, then reloads the list", async () => {
		let list = [PENDING, { ...PENDING, id: "d2", text: "Jo asked for a daily digest for Ali." }];
		const calls = hub(call => {
			if (call.url === "/api/hub/digest/pending" && call.method === "GET") return { pending: list };
			if (call.url === "/api/hub/digest/pending/d0123456789ab/approve") {
				list = list.slice(1);
				return { approved: true };
			}
			if (call.url === "/api/hub/digest/pending/d2/reject") {
				list = [];
				return { approved: false };
			}
			return undefined;
		});
		const h = mount();
		await h.render(<PendingDigests active />);
		await settle();
		await click(byText(h.container, "button", "Approve"));
		await settle();
		expect(posts(calls, "/api/hub/digest/pending/d0123456789ab/approve")).toHaveLength(1);
		expect(all(h.container, "article")).toHaveLength(1);
		await click(byText(h.container, "button", "Reject"));
		await settle();
		expect(posts(calls, "/api/hub/digest/pending/d2/reject")).toHaveLength(1);
		expect(text(h.container)).toContain("Nothing is waiting for approval");
	});

	it("reloads and says so when the request is no longer waiting", async () => {
		hub(call => {
			if (call.url === "/api/hub/digest/pending" && call.method === "GET") return { pending: [PENDING] };
			if (call.method === "POST") return json({ error: "gone" }, 404);
			return undefined;
		});
		const h = mount();
		await h.render(<PendingDigests active />);
		await settle();
		await click(byText(h.container, "button", "Approve"));
		await settle();
		expect(text(h.container)).toContain("That request is not waiting any more.");
	});

	it("shows the error, and shows nothing on a hub without a digest", async () => {
		hub(() => json({ error: "The digest is busy." }, 500));
		const h = mount();
		await h.render(<PendingDigests active />);
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"Could not load the digest requests",
		);
		await unmount();
		hub(() => undefined);
		const g = mount();
		await g.render(<PendingDigests active />);
		await settle();
		expect(text(g.container)).toBe("");
	});
});

describe("Settings › People: Slack member ID (owner)", () => {
	const PERSON_ROW = {
		id: "p1",
		name: "Sam Taylor",
		login: "sam@example.com",
		status: "active",
		createdAt: 1_796_000_000,
		devices: [],
		paired: false,
		slackMemberId: null,
		grants: [],
	};
	const peopleHub = (extra: (call: HubCall) => Response | unknown, row: Record<string, unknown> = PERSON_ROW) =>
		hub(call =>
			call.method === "GET" && call.url === "/api/hub/people"
				? { people: [row], acl: null, peopleHub: true }
				: extra(call),
		);

	it("shows 'Not set', then saves the ID the owner typed", async () => {
		const calls = peopleHub(call =>
			call.url === "/api/hub/people/p1" ? { person: { ...PERSON_ROW, slackMemberId: "U012ABCDEF" } } : undefined,
		);
		const h = mount();
		await h.render(<PeopleTab active />);
		await settle();
		expect(text(h.container)).toContain("Not set");
		await click(h.container.querySelector('button[aria-label="Slack member ID for Sam Taylor"]'));
		await type(h.body.querySelector('.modal [id="f-slack-member-id"]'), "u012abcdef");
		await click(h.body.querySelector(".modal-footer .btn[data-variant='primary']"));
		await settle();
		expect(posts(calls, "/api/hub/people/p1")[0]?.body).toEqual({ slackMemberId: "U012ABCDEF" });
		expect(text(h.container)).toContain("Saved the Slack member ID for Sam Taylor.");
	});

	it("shows the hub's field error in the dialog and keeps it open", async () => {
		peopleHub(call =>
			call.url === "/api/hub/people/p1"
				? json({ error: "Enter a Slack member ID like U012ABCDEF.", field: "slackMemberId" }, 400)
				: undefined,
		);
		const h = mount();
		await h.render(<PeopleTab active />);
		await settle();
		await click(h.container.querySelector('button[aria-label="Slack member ID for Sam Taylor"]'));
		await type(h.body.querySelector('.modal [id="f-slack-member-id"]'), "nope");
		await click(h.body.querySelector(".modal-footer .btn[data-variant='primary']"));
		await settle();
		const field = h.body.querySelector('.modal [id="f-slack-member-id"]') as Element;
		expect(text(h.body.querySelector(".modal .access-error") as Element)).toBe(
			"Enter a Slack member ID like U012ABCDEF.",
		);
		expect(field.getAttribute("aria-invalid")).toBe("true");
	});

	it("clears the ID when the field is emptied, and shows the one already set", async () => {
		const calls = peopleHub(() => ({ person: PERSON_ROW }), { ...PERSON_ROW, slackMemberId: "U012ABCDEF" });
		const h = mount();
		await h.render(<PeopleTab active />);
		await settle();
		expect(text(h.container)).toContain("U012ABCDEF");
		await click(h.container.querySelector('button[aria-label="Slack member ID for Sam Taylor"]'));
		await type(h.body.querySelector('.modal [id="f-slack-member-id"]'), "");
		await click(h.body.querySelector(".modal-footer .btn[data-variant='primary']"));
		await settle();
		expect(posts(calls, "/api/hub/people/p1")[0]?.body).toEqual({ slackMemberId: null });
		expect(text(h.container)).toContain("Cleared the Slack member ID for Sam Taylor.");
	});
});

describe("Settings › Escalation and Assignment", () => {
	const setting = (name: string, kind: string, value: unknown, label: string) => ({
		name,
		label,
		page: "Inbox",
		kind,
		value,
		default: value,
		version: 1,
		low: null,
		high: null,
		unit: "",
		choices: [],
		ownerOnly: false,
		permission: "edit_settings",
		nodeScoped: false,
		secret: false,
	});
	const SETTINGS = {
		peopleHub: true,
		settings: [
			setting(
				"escalation_rules",
				"escalation_rules",
				[{ scope: "all", minutes: 15, people: ["owner"] }],
				"Escalation rules",
			),
			setting("assignment_rule", "assignment_rule", { mode: "default", named: [] }, "Assignment rule"),
		],
	};
	const settingsHub = (extra: (call: HubCall) => Response | unknown = () => undefined) =>
		hub(call => {
			if (call.method === "GET" && call.url === "/api/hub/settings") return SETTINGS;
			if (call.method === "GET" && call.url === "/api/hub/settings/people-choices")
				return { people: [{ id: "p1", name: "Sam Taylor" }] };
			return extra(call);
		});

	it("edits escalation rules as rows, and saves them as the hub's list", async () => {
		const calls = settingsHub(call =>
			call.url === "/api/hub/settings" ? { setting: {}, saved: "Saved." } : undefined,
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		expect(text(h.container)).toContain("Escalation rules");
		await type(h.container.querySelector('input[aria-label="Minutes before rule 1 fires"]'), "30");
		await click(byText(h.container, "label", "Sam Taylor")?.querySelector("input"));
		await click(h.container.querySelector('[data-name="escalation_rules"] button[data-variant="primary"]'));
		await settle();
		expect(posts(calls, "/api/hub/settings")[0]?.body).toEqual({
			name: "escalation_rules",
			value: [{ scope: "all", minutes: 30, people: ["owner", "p1"] }],
			version: 1,
		});
	});

	it("adds and removes a rule, and says when there are none", async () => {
		settingsHub();
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		// Untouched: nothing to save yet.
		expect(
			isDisabled(h.container.querySelector('[data-name="escalation_rules"] button[data-variant="primary"]')),
		).toBe(true);
		await click(h.container.querySelector('button[aria-label="Remove rule 1"]'));
		expect(text(h.container)).toContain("No escalation: nobody else is told when an item waits.");
		await click(byText(h.container, "button", "Add a rule"));
		expect(h.container.querySelector('input[aria-label="Scope of rule 1"]')).not.toBeNull();
	});

	it("switches assignment to a named person per scope and saves it", async () => {
		const calls = settingsHub(call =>
			call.url === "/api/hub/settings" ? { setting: {}, saved: "Saved." } : undefined,
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		await click(all(h.container, '[data-name="assignment_rule"] input[type="radio"]')[1]);
		await click(byText(h.container, "button", "Add an assignment"));
		await type(h.container.querySelector('input[aria-label="Scope of assignment 1"]'), "project:sms");
		await type(h.container.querySelector('select[aria-label="Person for assignment 1"]'), "p1");
		await click(h.container.querySelector('[data-name="assignment_rule"] button[data-variant="primary"]'));
		await settle();
		expect(posts(calls, "/api/hub/settings")[0]?.body).toEqual({
			name: "assignment_rule",
			value: { mode: "named", named: [{ scope: "project:sms", person: "p1" }] },
			version: 1,
		});
	});
});

describe("navigation", () => {
	async function labels(me: unknown): Promise<string[]> {
		const h = mount();
		const values = new Map<string, string>();
		installGlobal("localStorage", {
			getItem: (k: string) => values.get(k) ?? null,
			setItem: (k: string, v: string) => values.set(k, v),
		});
		Object.defineProperty(window, "scrollTo", { configurable: true, value: () => {} });
		hub(() => undefined, me);
		await h.render(
			<Shell section="sessions" onSectionChange={() => {}} range="24h" onRangeChange={() => {}}>
				Content
			</Shell>,
		);
		await settle(60);
		return all(h.container, ".nav-row-label").map(l => text(l));
	}

	it("lists Inbox and My alerts for a person whose grant answers plans", async () => {
		const listed = await labels(PERSON);
		expect(listed).toContain("Inbox");
		expect(listed).toContain("My alerts");
	});

	it("lists My alerts but not Inbox for a person whose grants answer nothing", async () => {
		const listed = await labels({ ...PERSON, grants: [{ ...PERSON.grants[0], permissions: ["watch"] }] });
		expect(listed).not.toContain("Inbox");
		expect(listed).toContain("My alerts");
	});

	it("lists Inbox but not My alerts for the owner", async () => {
		const listed = await labels({ owner: true });
		expect(listed).toContain("Inbox");
		expect(listed).not.toContain("My alerts");
	});
});

describe("review fixes", () => {
	it("two rows with the same project and kind are told apart by session, in the text and the names", async () => {
		hub(call =>
			call.url === "/api/hub/inbox"
				? inbox([
						item({ canReassign: true, sessionName: "Fix login", session: "s1" }),
						item({ id: "i2", canReassign: true, sessionName: null, session: "s2abcdef" }),
					])
				: undefined,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		const cards = all(h.container, "article.held-item");
		expect(text(cards[0])).toContain("Fix login");
		expect(text(cards[1])).toContain("s2abcdef");
		expect(cards[0].getAttribute("aria-label")).toBe("Plan to approve in sms, Fix login");
		expect(cards[1].getAttribute("aria-label")).toBe("Plan to approve in sms, s2abcdef");
		const selects = all(h.container, "select").map(e => e.getAttribute("aria-label"));
		expect(selects).toEqual([
			"Reassign Plan to approve in sms, Fix login",
			"Reassign Plan to approve in sms, s2abcdef",
		]);
	});

	it("lists Inbox for message-only and refine-only grants", async () => {
		for (const permission of ["send_messages", "plan_refine_notes"]) {
			const h = mount();
			const values = new Map<string, string>();
			installGlobal("localStorage", {
				getItem: (k: string) => values.get(k) ?? null,
				setItem: (k: string, v: string) => values.set(k, v),
			});
			Object.defineProperty(window, "scrollTo", { configurable: true, value: () => {} });
			hub(() => undefined, { ...PERSON, grants: [{ ...PERSON.grants[0], permissions: [permission] }] });
			await h.render(
				<Shell section="sessions" onSectionChange={() => {}} range="24h" onRangeChange={() => {}}>
					Content
				</Shell>,
			);
			await settle(60);
			expect(all(h.container, ".nav-row-label").map(l => text(l))).toContain("Inbox");
			await unmount();
		}
	});

	it("tells a person to ask the owner by name, from /me, when the Slack ID is missing", async () => {
		hub(
			call =>
				call.url === "/api/hub/me/alerts"
					? { ...ALERTS, owner: false, route: { channel: "slack", types: ["approval"] }, slackReady: false }
					: undefined,
			{ ...PERSON, ownerName: "Jo" },
		);
		const h = mount();
		await h.render(<MyAlertsRoute active />);
		await settle();
		expect(text(h.container)).toContain("Ask Jo to check your Slack email in People.");
	});

	it("a non-owner with edit_settings gets the people choices, and an error when they can't load", async () => {
		const setting = {
			name: "escalation_rules",
			label: "Escalation rules",
			page: "Inbox",
			kind: "escalation_rules",
			value: [{ scope: "all", minutes: 15, people: ["owner"] }],
			default: [],
			version: 1,
			low: null,
			high: null,
			unit: "",
			choices: [],
			ownerOnly: false,
			permission: "edit_settings",
			nodeScoped: false,
			secret: false,
		};
		const asPerson = { ...PERSON, grants: [{ ...PERSON.grants[0], permissions: ["edit_settings"] }] };
		hub(call => {
			if (call.url === "/api/hub/settings") return { settings: [setting], peopleHub: true };
			if (call.url === "/api/hub/settings/people-choices") return { people: [{ id: "p1", name: "Sam Taylor" }] };
			return undefined;
		}, asPerson);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		expect(text(h.container)).toContain("Sam Taylor");
		expect(h.container.querySelector('[role="alert"]')).toBeNull();
		await unmount();
		clearQueryCache();

		hub(call => {
			if (call.url === "/api/hub/settings") return { settings: [setting], peopleHub: true };
			if (call.url === "/api/hub/settings/people-choices") return json({ error: "Not allowed." }, 403);
			return undefined;
		}, asPerson);
		const g = mount();
		await g.render(<HubSettingsTab active />);
		await settle();
		expect(text(g.container)).toContain("Could not load the people: Not allowed.");
	});
});

describe("digest follow-ups", () => {
	it("labels a request to stop a digest as a removal and keeps the hub's text", async () => {
		hub(call =>
			call.url === "/api/hub/digest/pending"
				? {
						pending: [
							{
								id: "d0123456789ab",
								person: SAM,
								requestedBy: { id: "p2", name: "Jo" },
								createdAt: NOW,
								subscription: {
									person: "p1",
									channel: "slack",
									time: "09:00",
									tz: "PKT",
									days: ["mon"],
									enabled: true,
									remove: true,
								},
								text: "Jo asked to stop the daily digest for Sam Taylor.",
							},
						],
					}
				: undefined,
		);
		const h = mount();
		await h.render(<PendingDigests active />);
		await settle();
		const card = text(h.container.querySelector("article") as Element);
		expect(card).toContain("Stop digest");
		expect(card).toContain("Jo asked to stop the daily digest for Sam Taylor.");
		expect(card).toContain("The digest keeps going until you approve.");
		expect(card).not.toContain("Slack message");
		expect(byText(h.container, "button", "Approve stopping it")).not.toBeNull();
	});

	it("tells a non-owner whose digest change got 202 that it waits for the owner, by name", async () => {
		const setting = {
			name: "digest_subscriptions",
			label: "Digest subscriptions",
			page: "Digest",
			kind: "digest_subscriptions",
			value: [
				{
					person: "p2",
					channel: "ntfy",
					slack_member_id: null,
					time: "09:00",
					tz: "PKT",
					days: ["mon"],
					sections: ["totals"],
					enabled: true,
				},
			],
			default: [],
			version: 3,
			low: null,
			high: null,
			unit: "",
			choices: [],
			ownerOnly: false,
			permission: "edit_settings",
			nodeScoped: false,
			secret: false,
		};
		const calls = hub(
			call => {
				if (call.url === "/api/hub/settings" && call.method === "GET")
					return { settings: [setting], peopleHub: true };
				if (call.url === "/api/hub/settings/people-choices") return { people: [] };
				if (call.url === "/api/hub/settings")
					return json(
						{
							setting,
							pending: [{ person: "p2", text: "Waiting for the owner to approve" }],
							saved: "Waiting for the owner to approve.",
						},
						202,
					);
				return undefined;
			},
			{ ...PERSON, ownerName: "Jo", grants: [{ ...PERSON.grants[0], permissions: ["edit_settings"] }] },
		);
		const h = mount();
		await h.render(<HubSettingsTab active />);
		await settle();
		const row = h.container.querySelector('[data-name="digest_subscriptions"]') as Element;
		await type(row.querySelector("textarea"), "[]");
		await click(row.querySelector('button[data-variant="primary"]'));
		await settle();
		expect(posts(calls, "/api/hub/settings")).toHaveLength(1);
		expect(text(row)).toContain("Waiting for Jo to approve. Nothing changes until they do.");
	});
});

describe("project repos and deferred alerts", () => {
	const REPOS = {
		name: "project_repos",
		label: "GitLab repos of projects",
		page: "Digest",
		kind: "project_repos",
		value: [{ project: "sms", machine: null, host: "gitlab.com", repo: "acme/sms" }],
		default: [],
		version: 4,
		low: null,
		high: null,
		unit: "",
		choices: [],
		ownerOnly: true,
		permission: "security_settings",
		nodeScoped: false,
		secret: false,
		help: "Each row maps a project (a key or a folder) to a GitLab host and namespace/repo whose merge requests its viewers may see",
	};
	const MACHINES = [
		{ id: "macbook", name: "MacBook", self: true, ok: true },
		{ id: "mini", name: "Mini", self: false, ok: true },
	] as unknown as Parameters<typeof setFleet>[0];
	const reposHub = (extra: (call: HubCall) => Response | unknown = () => undefined, value: unknown = REPOS.value) =>
		hub(call =>
			(setFleet(MACHINES), call.url === "/api/hub/settings" && call.method === "GET")
				? { settings: [{ ...REPOS, value }], peopleHub: true }
				: extra(call),
		);

	it("shows the rows with the hub's help text, and saves the edited list", async () => {
		const calls = reposHub(call =>
			call.url === "/api/hub/settings" ? { setting: {}, saved: "Saved. In effect now." } : undefined,
		);
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		expect(text(h.container)).toContain("whose merge requests its viewers may see");
		expect(text(h.container)).toContain("Map the project's exact root folder.");
		expect(
			(h.container.querySelector('input[aria-label="Host of repo 1"]') as unknown as { value: string }).value,
		).toBe("gitlab.com");
		expect(isDisabled(byText(h.container, "button", "Save"))).toBe(true);
		await click(byText(h.container, "button", "Add a repo"));
		await type(h.container.querySelector('input[aria-label="Project of repo 2"]'), "/work/oms");
		await type(h.container.querySelector('select[aria-label="Machine of repo 2"]'), "mini");
		await type(h.container.querySelector('input[aria-label="Repo name of repo 2"]'), "acme/oms");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls, "/api/hub/settings")[0]?.body).toEqual({
			name: "project_repos",
			value: [
				{ project: "sms", machine: null, host: "gitlab.com", repo: "acme/sms" },
				{ project: "/work/oms", machine: "mini", host: "gitlab.com", repo: "acme/oms" },
			],
			version: 4,
		});
		expect(text(h.container)).toContain("Saved. In effect now.");
	});

	it("shows the hub's refusal under the rows and keeps what was typed", async () => {
		reposHub(call =>
			call.url === "/api/hub/settings"
				? json(
						{
							error: "Each row needs a project (a key or a folder), the GitLab host, like gitlab.com, and a namespace/repo, like acme/sms.",
						},
						400,
					)
				: undefined,
		);
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		await type(h.container.querySelector('input[aria-label="Repo name of repo 1"]'), "acme/bad name");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"a namespace/repo, like acme/sms.",
		);
		expect(isDisabled(byText(h.container, "button", "Save"))).toBe(false);
	});

	it("says there are no repos, removes a row, and asks for a code when the hub wants one", async () => {
		const calls = reposHub(call => {
			if (call.url !== "/api/hub/settings") return undefined;
			return call.body.code ? { setting: {}, saved: "Saved." } : json(challengeBody("Change GitLab repos"), 428);
		});
		const h = mount();
		await h.render(
			<>
				<ProjectRepos active />
				<StepUpDialog />
			</>,
		);
		await settle();
		await click(h.container.querySelector('button[aria-label="Remove repo 1"]'));
		expect(text(h.container)).toContain("No project has a repo yet");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(text(h.body)).toContain("Change GitLab repos");
		await type(h.body.querySelector('input[autocomplete="one-time-code"]'), "123456");
		await click(byText(h.body, "button", "Confirm"));
		await settle();
		expect(posts(calls, "/api/hub/settings")[1]?.body).toMatchObject({
			value: [],
			stepUpId: "a1b2c3d4e5f60718",
			code: "123456",
		});
	});

	it("shows the error with Try again when the settings can't load", async () => {
		hub(() => json({ error: "Settings are busy." }, 500));
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain(
			"Could not load the repo list: Settings are busy.",
		);
	});

	it("says plainly that an item's alert is deferred, and nothing for a sent one", async () => {
		hub(call =>
			call.url === "/api/hub/inbox"
				? inbox([item({ alertState: "deferred" }), item({ id: "i2", session: "s2", alertState: "sent" })])
				: undefined,
		);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		const cards = all(h.container, "article.held-item");
		expect(text(cards[0])).toContain("The alert about this item is waiting to be sent.");
		expect(text(cards[1])).not.toContain("waiting to be sent");
	});
});

describe("repo machines and owner alert notes", () => {
	const MACHINES_LIST = [
		{ id: "macbook", name: "MacBook", self: true, ok: true },
		{ id: "mini", name: "Mini", self: false, ok: true },
	] as unknown as Parameters<typeof setFleet>[0];
	const REPOS_SETTING = {
		name: "project_repos",
		label: "GitLab repos of projects",
		page: "Digest",
		kind: "project_repos",
		value: [{ project: "sms", machine: null, host: "gitlab.com", repo: "acme/sms" }],
		default: [],
		version: 4,
		low: null,
		high: null,
		unit: "",
		choices: [],
		ownerOnly: true,
		permission: "security_settings",
		nodeScoped: false,
		secret: false,
		help: "",
	};
	it("enables the machine picker only for a folder, and asks for it before sending", async () => {
		const calls = hub(call => {
			if (call.url !== "/api/hub/settings") return undefined;
			return call.method === "GET"
				? { settings: [{ ...REPOS_SETTING }], peopleHub: true }
				: { setting: {}, saved: "Saved." };
		});
		setFleet(MACHINES_LIST);
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		const picker = () => h.container.querySelector('select[aria-label="Machine of repo 1"]') as Element;
		expect(isDisabled(picker())).toBe(true);
		await type(h.container.querySelector('input[aria-label="Project of repo 1"]'), "/work/sms");
		expect(isDisabled(picker())).toBe(false);
		await click(byText(h.container, "button", "Save"));
		expect(text(h.container)).toContain("A folder needs the machine it is on.");
		expect(picker().getAttribute("aria-invalid")).toBe("true");
		expect(posts(calls)).toHaveLength(0);
		await type(picker(), "mini");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls, "/api/hub/settings")[0]?.body).toMatchObject({
			value: [{ project: "/work/sms", machine: "mini", host: "gitlab.com", repo: "acme/sms" }],
		});
	});

	it("drops the machine again when the project goes back to a key", async () => {
		const calls = hub(call => {
			if (call.url !== "/api/hub/settings") return undefined;
			return call.method === "GET"
				? {
						settings: [
							{
								...REPOS_SETTING,
								value: [{ project: "/work/sms", machine: "mini", host: "gitlab.com", repo: "acme/sms" }],
							},
						],
						peopleHub: true,
					}
				: { setting: {}, saved: "Saved." };
		});
		setFleet(MACHINES_LIST);
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		await type(h.container.querySelector('input[aria-label="Project of repo 1"]'), "sms");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(posts(calls, "/api/hub/settings")[0]?.body).toMatchObject({
			value: [{ project: "sms", machine: null, host: "gitlab.com", repo: "acme/sms" }],
		});
	});

	it("shows the hub's own refusal for a row it rejects after the local checks", async () => {
		hub(call => {
			if (call.url !== "/api/hub/settings") return undefined;
			return call.method === "GET"
				? { settings: [{ ...REPOS_SETTING }], peopleHub: true }
				: json({ error: "That project and repo are already listed." }, 400);
		});
		setFleet(MACHINES_LIST);
		const h = mount();
		await h.render(<ProjectRepos active />);
		await settle();
		await type(h.container.querySelector('input[aria-label="Repo name of repo 1"]'), "acme/other");
		await click(byText(h.container, "button", "Save"));
		await settle();
		expect(text(h.container.querySelector('[role="alert"]') as Element)).toContain("already listed");
	});

	const states: [string | null, string | null][] = [
		["no-route", "No alert route: nobody was told about this."],
		["no-route:slack", "No alert route on slack: nobody was told about this."],
		["type-off", "Alerts for this kind of item are switched off."],
		["queued:ntfy", null],
		["queued:slack", null],
		["removed", null],
		["covered", null],
		[null, null],
	];
	for (const [state, note] of states) {
		it(`alert state ${state} shows ${note ? "a note to the owner" : "nothing"}`, async () => {
			hub(call => (call.url === "/api/hub/inbox" ? inbox([item({ alertState: state, heldBy: [] })]) : undefined));
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await openItems(h);
			const card = text(h.container.querySelector("article.held-item") as Element);
			if (note) expect(card).toContain(note);
			else expect(card).not.toMatch(/alert route|switched off|waiting to be sent/);
		});
	}

	it("shows a person none of the route notes", async () => {
		hub(call => (call.url === "/api/hub/inbox" ? inbox([item({ alertState: "no-route" })]) : undefined), PERSON);
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		expect(text(h.container)).toContain("Plan to approve");
		expect(text(h.container)).not.toContain("No alert route");
	});
});

describe("Inbox › review queue", () => {
	const FIELD = {
		name: "choice",
		type: "radio",
		label: "Pick one",
		required: true,
		options: [
			{ value: "a", label: "Option A" },
			{ value: "b", label: "Option B" },
		],
		default: null,
		multiple: false,
		allowOther: false,
	};
	const LIVE = (over: Record<string, unknown> = {}) => ({
		instanceId: "inst-1",
		sessionId: "s1",
		cwd: "/x",
		busy: false,
		control: true,
		planControl: "supported",
		inputRequired: true,
		waitingSince: NOW - 60_000,
		waitingObserved: true,
		...over,
	});
	const BRIEF = {
		available: true,
		v: 1,
		updatedAt: NOW,
		turn: "working",
		now: null,
		recent: [],
		lastMessage: null,
		todo: null,
		openAsk: {
			askId: "ask-1",
			intent: "Which option?",
			lead: { text: "I weighed both options.", at: 1, truncated: false },
		},
		partial: false,
	};
	const CAPS = { askAnswer: true, planNotes: true, sessionBrief: true };

	/** One handler for the inbox, the live list and every per-session route. `list` is read on each request. */
	function reviewHub(list: () => unknown[], kind: string, me: unknown = { owner: true }) {
		return hub(call => {
			const url = call.url;
			if (url === "/api/hub/inbox")
				return inbox([item({ kind, kindLabel: kind === "plan" ? "Plan to approve" : "Question" })]);
			if (url === "/api/hub/sessions") return { sessions: list(), now: NOW };
			if (url.endsWith("/api/hub/version"))
				return { hub: { commit: "a", dirty: false, startedAt: 0 }, ui: null, capabilities: CAPS };
			if (url.endsWith("/session-info")) return { interruptMode: "immediate" };
			if (url.endsWith("/brief")) return BRIEF;
			if (url.endsWith("/ask"))
				return {
					open: true,
					askId: "ask-1",
					fields: [FIELD],
					layout: [
						{ kind: "text", text: "Why this matters" },
						{ kind: "list", ordered: false, items: ["alpha", "beta"] },
						{ kind: "field", name: "choice" },
					],
				};
			if (url.endsWith("/ask-answer")) return { state: "admitted" };
			if (url.endsWith("/plan-review"))
				return {
					open: true,
					reviewId: "rev-1",
					title: "Add retry",
					planFilePath: "/tmp/p.md",
					options: [
						{ id: "execute", label: "Approve and execute", disabled: false },
						{ id: "refine", label: "Refine plan", disabled: false },
					],
					tiers: null,
					planContent: "# The plan body",
					truncated: false,
				};
			return undefined;
		}, me);
	}

	async function openReview(h: { container: Element; render: (n: React.ReactElement) => Promise<void> }) {
		await h.render(<InboxRoute active />);
		await settle();
		await openItems(h);
		await settle();
	}

	it("answers a question from its card, with the context and the agent's lead", async () => {
		const calls = reviewHub(() => [LIVE()], "question");
		const h = mount();
		await openReview(h);
		const card = text(h.container.querySelector("article.held-item") as Element);
		expect(card).toContain("Why this matters");
		expect(card).toContain("alpha");
		expect(card).toContain("Which option?");
		expect(card).toContain("I weighed both options.");
		const form = h.container.querySelector(".sd-ask") as Element;
		await click(all(form, 'input[type="radio"]')[0]);
		await act(async () => {
			form.dispatchEvent(
				new (globalThis.window as unknown as { Event: typeof Event }).Event("submit", {
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		const sent = posts(calls, "/api/hub/sessions/s1/ask-answer");
		expect(sent).toHaveLength(1);
		expect(sent[0].body).toMatchObject({ askId: "ask-1", answers: { choice: { value: "a" } } });
	});

	it("shows the plan and an approve control on a plan card", async () => {
		reviewHub(
			() => [
				LIVE({
					inputRequired: false,
					planReview: { reviewId: "rev-1", title: "Add retry", openedAt: "2026-11-16T08:00:00Z" },
				}),
			],
			"plan",
		);
		const h = mount();
		await openReview(h);
		const card = h.container.querySelector("article.held-item") as Element;
		expect(h.container.querySelector(".plan-scroll")).not.toBeNull();
		expect(text(card)).toContain("The plan body");
		expect(byText(card, "button", "Approve and execute")).not.toBeNull();
	});

	it("says so when the session is not live, and renders the form once a poll brings it back", async () => {
		let live: unknown[] = [];
		reviewHub(() => live, "question");
		setFleet(parseMachines([{ id: "macbook", name: "MacBook", self: true, ok: true }]));
		const h = mount();
		await openReview(h);
		expect(text(h.container)).toContain("This session is not in the live list right now");
		expect(h.container.querySelector(".sd-ask")).toBeNull();
		live = [LIVE({ machine: "macbook" })];
		await settle(5400);
		expect(h.container.querySelector(".sd-ask")).not.toBeNull();
		expect(text(h.container)).not.toContain("This session is not in the live list right now");
	}, 20_000);

	it("matches a session without a machine when there is no fleet", async () => {
		reviewHub(() => [LIVE()], "question");
		const h = mount();
		await openReview(h);
		expect(h.container.querySelector(".sd-ask")).not.toBeNull();
		expect(byText(h.container, "a", "Open session")?.getAttribute("href")).toBe("#/sessions/s1");
	});

	const DELEGATE = {
		...PERSON,
		grants: [
			{
				id: "g1",
				role: "Manager",
				scope: "project:sms",
				permissions: ["approve_plans", "answer_choices"],
				expiresAt: null,
			},
		],
	};
	/** A person row as the hub sends it: PERSON_ROW_FIELDS plus the flags and the grant. */
	const PERSON_ROW = (over: Record<string, unknown> = {}) => ({
		sessionId: "s1",
		instanceId: "inst-1",
		title: "Fix login",
		status: "idle",
		agentsRunning: 0,
		workspace: "sms",
		lastActivityAt: NOW,
		waitingSince: NOW - 60_000,
		waitingObserved: true,
		machine: "macbook",
		needsInput: false,
		hasPlanReview: false,
		grant: {
			role: "Manager",
			scope: "project:sms",
			expiresAt: null,
			permissions: ["approve_plans", "answer_choices"],
		},
		...over,
	});

	it("a delegate's plan card shows the plan and Approve from the redacted row", async () => {
		reviewHub(
			() => [
				PERSON_ROW({
					hasPlanReview: true,
					planReview: { reviewId: "rev-1", title: "Add retry", openedAt: "2026-11-16T08:00:00Z" },
					planControl: "supported",
				}),
			],
			"plan",
			DELEGATE,
		);
		setFleet(parseMachines([{ id: "macbook", name: "MacBook", self: true, ok: true }]));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		const card = h.container.querySelector("article.held-item") as Element;
		expect(text(card)).toContain("The plan body");
		expect(byText(card, "button", "Approve and execute")).not.toBeNull();
		expect(text(card)).not.toContain("Restart this session");
	});

	it("a delegate's question card shows the form from inputRequired", async () => {
		reviewHub(() => [PERSON_ROW({ needsInput: true, inputRequired: true })], "question", DELEGATE);
		setFleet(parseMachines([{ id: "macbook", name: "MacBook", self: true, ok: true }]));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		expect(h.container.querySelector(".sd-ask")).not.toBeNull();
	});

	it("does not claim a restart is needed when an older hub sends no planControl", async () => {
		reviewHub(() => [PERSON_ROW({ hasPlanReview: true })], "plan", DELEGATE);
		setFleet(parseMachines([{ id: "macbook", name: "MacBook", self: true, ok: true }]));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		const card = text(h.container.querySelector("article.held-item") as Element);
		expect(card).toContain("Open the session to review this plan.");
		expect(card).not.toContain("Restart this session");
	});
});

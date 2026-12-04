import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { audienceAllows, NAV } from "../src/client/app/nav";
import { resetFleetForTests } from "../src/client/app/machine";
import { deliveryText, readDelivery } from "../src/client/data/session-ask";
import { type HubSession } from "../src/client/data/hub";
import { planAnswerNotice } from "../src/client/data/plan-review";
import { ANSWER_WARNING, HELD_WARNING, permissionWarnings, READ_SENSITIVE_WARNING } from "../src/client/data/people";
import { clearQueryCache } from "../src/client/data/query-store";
import { ActivityRoute } from "../src/client/routes/ActivityRoute";
import { InboxRoute } from "../src/client/routes/InboxRoute";
import { PlanReviewPanel } from "../src/client/routes/PlanReviewPanel";
import { RootsTab } from "../src/client/routes/settings/RootsTab";
import { SessionMessagePanel } from "../src/client/routes/SessionMessagePanel";
import { all, byText, click, isDisabled, mount, settle, text, type, unmount } from "./helpers/memory-dom";
import { json, mockHub, posts } from "./helpers/hub-mock";
import { installPlanWorker } from "./helpers/plan-worker";

beforeEach(() => {
	clearQueryCache();
	installPlanWorker();
});
afterEach(async () => {
	clearQueryCache();
	await unmount();
	resetFleetForTests();
});

const HELD_MESSAGE = "The owner will read this before it goes to the session. Nothing has been sent yet.";

const ITEM = {
	id: "h1",
	kind: "message",
	person: { id: "p1", name: "Sam Taylor" },
	machine: "macbook",
	session: "s1",
	project: "sms",
	role: "Manager",
	scope: "project:sms",
	text: "Please also run the migration.\nThen stop.",
	action: {
		v: 1,
		kind: "message",
		session: "s1",
		person: "Sam Taylor",
		ref: null,
		text: "Please also run the migration.\nThen stop.",
	},
	length: 40,
	sha256: "ab".repeat(32),
	createdAt: 1_796_000_000_000,
	expiresAt: 1_796_600_000_000,
};
const HELD = { held: [ITEM], count: 1, now: 1_796_000_100_000, days: 7 };

describe("Inbox › Held (owner)", () => {
	it("shows the held text exactly, who wrote it and where, with Release and Discard", async () => {
		mockHub(call => (call.url === "/api/hub/held" ? HELD : undefined));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		const card = h.container.querySelector("article.held-item") as Element;
		expect(text(card)).toContain("Sam Taylor");
		expect(text(card)).toContain("Message");
		expect(text(card)).toContain("sms on macbook");
		expect(card.querySelector('pre[aria-label="Held text"]')?.textContent).toBe(ITEM.text);
		expect(text(card.querySelector("dl") as Element)).toContain("Sends a message to the session.");
		expect(byText(card, "button", "Release")).not.toBeNull();
		expect(byText(card, "button", "Discard")).not.toBeNull();
		expect(text(h.container)).toContain("Held (1)");
		expect(text(h.container)).toContain("Held text is deleted after 7 days");
	});

	it("Release sends the hash of the text it showed, then reloads the list", async () => {
		let waiting = true;
		const calls = mockHub(call => {
			if (call.url === "/api/hub/held") return waiting ? HELD : { held: [], count: 0, now: 1, days: 7 };
			if (call.url === "/api/hub/held/h1/release") {
				waiting = false;
				return { outcome: "released", state: "admitted" };
			}
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, "button", "Release"));
		await settle();
		expect(posts(calls, "/api/hub/held/h1/release").map(c => c.body)).toEqual([{ sha256: ITEM.sha256 }]);
		expect(h.container.querySelector("article.held-item")).toBeNull();
		expect(text(h.container)).toContain("Nothing is waiting for you");
	});

	it("Discard posts to discard and sends nothing to a session", async () => {
		let waiting = true;
		const calls = mockHub(call => {
			if (call.url === "/api/hub/held") return waiting ? HELD : { held: [], count: 0, now: 1, days: 7 };
			if (call.url === "/api/hub/held/h1/discard") {
				waiting = false;
				return { outcome: "discarded" };
			}
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, "button", "Discard"));
		await settle();
		expect(posts(calls).map(c => c.url)).toEqual(["/api/hub/held/h1/discard"]);
		expect(h.container.querySelector("article.held-item")).toBeNull();
	});

	it("says so, and keeps the text, when the question changed; a changed text is refused and reloaded", async () => {
		let reads = 0;
		mockHub(call => {
			if (call.url === "/api/hub/held") {
				reads++;
				return HELD;
			}
			if (call.url === "/api/hub/held/h1/release")
				return json({ error: "The question changed; nothing was sent.", code: "changed" }, 409);
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, "button", "Release"));
		await settle();
		expect(text(h.container)).toContain("The question changed; nothing was sent.");
		expect(h.container.querySelector("article.held-item")).not.toBeNull();
		expect(reads).toBeGreaterThan(1);
	});

	it("shows the hub's refusal when the text is not the one that was read", async () => {
		mockHub(call => {
			if (call.url === "/api/hub/held") return HELD;
			if (call.url === "/api/hub/held/h1/release")
				return json(
					{
						error: "The text is not the one you read. Nothing was sent. Reload it and read it again.",
						code: "text_changed",
					},
					409,
				);
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, "button", "Release"));
		await settle();
		expect(text(h.container)).toContain("This is not what you read, so nothing was sent.");
	});

	it("shows the action's text, not the separate column, and will not release without an action", async () => {
		const forged = { ...ITEM, text: "A different text in the other column" };
		const bare = { ...ITEM, id: "h5", action: undefined };
		mockHub(call => (call.url === "/api/hub/held" ? { held: [forged, bare], count: 2, now: 1, days: 7 } : undefined));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		const [shown, noAction] = all(h.container, "article.held-item");
		expect(shown.querySelector('pre[aria-label="Held text"]')?.textContent).toBe(ITEM.action.text);
		expect(text(h.container)).not.toContain("A different text in the other column");
		expect(text(noAction)).toContain("The hub did not send everything this would do");
		expect(isDisabled(byText(noAction, "button", "Release"))).toBe(true);
		expect(isDisabled(byText(noAction, "button", "Discard"))).toBe(false);
	});

	it("says the session is gone when the hub cannot find it, and keeps the text", async () => {
		mockHub(call => {
			if (call.url === "/api/hub/held") return HELD;
			if (call.url === "/api/hub/held/h1/release")
				return json({ error: "that session is not running any more; refresh the list", code: "gone" }, 404);
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		await click(byText(h.container, "button", "Release"));
		await settle();
		expect(text(h.container)).toContain("That session is not open any more, so nothing was sent.");
		expect(h.container.querySelector("article.held-item")).not.toBeNull();
	});

	it("shows the whole action, so the same words with a different action are told apart", async () => {
		const same = "Yes, go ahead.";
		const plan = {
			...ITEM,
			id: "h2",
			kind: "plan-feedback",
			text: same,
			sha256: "cd".repeat(32),
			action: {
				v: 1,
				kind: "plan-feedback",
				session: "s9",
				person: "Sam Taylor",
				ref: "rev-7",
				reviewId: "rev-7",
				choice: "execute",
				role: "smol",
				text: same,
			},
		};
		const ask = {
			...ITEM,
			id: "h3",
			kind: "ask-answer",
			text: same,
			sha256: "ef".repeat(32),
			action: {
				v: 1,
				kind: "ask-answer",
				session: "s2",
				person: "Sam Taylor",
				ref: "q-4",
				askId: "q-4",
				answers: { deploy: { other: same } },
				text: same,
			},
		};
		const calls = mockHub(call => {
			if (call.url === "/api/hub/held") return { held: [plan, ask], count: 2, now: 1, days: 7 };
			if (call.url.endsWith("/release")) return { outcome: "released" };
			return undefined;
		});
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		const [first, second] = all(h.container, "article.held-item");
		expect(first.querySelector('pre[aria-label="Held text"]')?.textContent).toBe(same);
		expect(second.querySelector('pre[aria-label="Held text"]')?.textContent).toBe(same);
		const rows = (card: Element) =>
			Object.fromEntries(
				all(card, "dl > div").map(row => [
					text(row.querySelector("dt") as Element),
					text(row.querySelector("dd") as Element),
				]),
			);
		expect(rows(first)).toEqual({
			Does: "Answers the plan under review: approve and execute.",
			Session: "s9",
			"Plan review": "rev-7",
			Choice: "Approve and execute",
			"Model role": "smol",
		});
		const two = rows(second);
		expect(two.Does).toBe("Answers the question the session has open.");
		expect(two.Session).toBe("s2");
		expect(two.Question).toBe("q-4");
		expect(two.Answers).toContain('"other": "Yes, go ahead."');
		await click(byText(second, "button", "Release"));
		await settle();
		expect(posts(calls).map(c => [c.url, c.body])).toEqual([
			["/api/hub/held/h3/release", { sha256: "ef".repeat(32) }],
		]);
	});

	for (const [name, status, body, shown] of [
		[
			"busy",
			409,
			{ error: "That message is being dealt with.", code: "busy" },
			"That message is being dealt with. Wait a moment",
		],
		[
			"decided",
			409,
			{ error: "That message was already released.", code: "decided" },
			"That message was already released. The list has been reloaded.",
		],
		[
			"not_accepted",
			502,
			{
				error: "The session did not take it. It is still held; try again.",
				code: "not_accepted",
				reason: "the session is busy",
			},
			"The session did not take it. It is still held, so you can try again. (the session is busy)",
		],
		[
			"expired",
			404,
			{ error: "That held message is gone (it may have been kept past its retention)." },
			"That held message has expired or is gone. Nothing was sent.",
		],
	] as const)
		it(`explains a ${name} release in plain words`, async () => {
			mockHub(call => {
				if (call.url === "/api/hub/held") return HELD;
				if (call.url === "/api/hub/held/h1/release") return json(body, status);
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Release"));
			await settle();
			expect(text(h.container)).toContain(shown);
		});

	describe("an uncertain release", () => {
		const UNCERTAIN = {
			...ITEM,
			uncertain: true,
			notice: "This may already have been sent. Mark it as sent, or send it again.",
		};
		const hub = (extra: (url: string) => Response | unknown) =>
			mockHub(call =>
				call.url === "/api/hub/held" ? { held: [UNCERTAIN], count: 1, now: 1, days: 7 } : extra(call.url),
			);

		it("shows the notice, hides the plain Release and offers the three choices", async () => {
			hub(() => undefined);
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			const card = h.container.querySelector("article.held-item") as Element;
			expect(text(card)).toContain("This may already have been sent. Mark it as sent, or send it again.");
			expect(all(card, "button").map(b => text(b))).toEqual(["Mark as sent", "Send again", "Discard"]);
		});

		it("Mark as sent posts mark-sent and nothing else", async () => {
			let waiting = true;
			const calls = mockHub(call => {
				if (call.url === "/api/hub/held")
					return waiting
						? { held: [UNCERTAIN], count: 1, now: 1, days: 7 }
						: { held: [], count: 0, now: 1, days: 7 };
				if (call.url === "/api/hub/held/h1/mark-sent") {
					waiting = false;
					return { outcome: "marked-sent" };
				}
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Mark as sent"));
			await settle();
			expect(posts(calls).map(c => [c.url, c.body])).toEqual([["/api/hub/held/h1/mark-sent", {}]]);
			expect(h.container.querySelector("article.held-item")).toBeNull();
		});

		it("Send again asks first, Cancel sends nothing, and the confirmed send names the hash with again", async () => {
			const calls = hub(url => (url === "/api/hub/held/h1/release" ? { outcome: "released" } : undefined));
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Send again"));
			const confirm = h.container.querySelector('[aria-label="Confirm send again"]') as Element;
			expect(text(confirm)).toContain("The session may receive this twice.");
			await click(byText(confirm, "button", "Cancel"));
			expect(h.container.querySelector('[aria-label="Confirm send again"]')).toBeNull();
			expect(posts(calls)).toEqual([]);
			await click(byText(h.container, "button", "Send again"));
			await click(byText(h.container, "button", "Yes, send it again"));
			await settle();
			expect(posts(calls).map(c => [c.url, c.body])).toEqual([
				["/api/hub/held/h1/release", { sha256: ITEM.sha256, again: true }],
			]);
		});

		it("a release whose outcome is unknown says so and reloads into the uncertain choices", async () => {
			let uncertain = false;
			let reads = 0;
			mockHub(call => {
				if (call.url === "/api/hub/held") {
					reads++;
					return { held: [uncertain ? UNCERTAIN : ITEM], count: 1, now: 1, days: 7 };
				}
				if (call.url === "/api/hub/held/h1/release") {
					uncertain = true;
					return json({ error: "Delivery uncertain.", code: "uncertain" }, 502);
				}
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Release"));
			await settle();
			const card = h.container.querySelector("article.held-item") as Element;
			expect(text(card)).toContain("We can't tell if it was sent; choose below.");
			expect(text(card)).not.toContain("Delivery uncertain.");
			expect(reads).toBeGreaterThan(1);
			expect(all(card, "button").map(b => text(b))).toEqual(["Mark as sent", "Send again", "Discard"]);
		});

		it("explains the uncertain and not_uncertain refusals", async () => {
			hub(url =>
				url === "/api/hub/held/h1/mark-sent"
					? json(
							{
								error: "Only a message that may already have been sent can be marked as sent.",
								code: "not_uncertain",
							},
							409,
						)
					: url === "/api/hub/held/h1/release"
						? json(
								{
									error: "This may already have been sent. Mark it as sent, or send it again.",
									code: "uncertain",
								},
								409,
							)
						: undefined,
			);
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Mark as sent"));
			await settle();
			expect(text(h.container)).toContain("That message is not waiting on a decision about a send.");
		});
	});

	describe("a released plan approval", () => {
		const approval = {
			...ITEM,
			kind: "plan-notes",
			action: {
				...ITEM.action,
				kind: "plan-notes",
				choice: "execute",
				reviewId: "rev-1",
				text: "Use the staging database.",
			},
		};
		const release = async (reply: Record<string, unknown>) => {
			let waiting = true;
			mockHub(call => {
				if (call.url === "/api/hub/held")
					return { held: waiting ? [approval] : [], count: waiting ? 1 : 0, now: 1, days: 7 };
				if (call.url === "/api/hub/held/h1/release") {
					waiting = false;
					return { outcome: "released", approved: true, requestId: "plan-1", ...reply };
				}
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Release"));
			await settle();
			return h;
		};

		it("says the note was delivered when it went at once, and the row is gone", async () => {
			const h = await release({ notes: "sent" });
			expect(text(h.container)).toContain("Sam Taylor: Approved and note delivered.");
			expect(h.container.querySelector("article.held-item")).toBeNull();
		});

		for (const later of ["failed", "sent"] as const)
			it(`release, pending, then ${later}: no local pending notice, the hub's row decides`, async () => {
				const timers = new Map<number, { fn: () => void; ms: number }>();
				let seq = 0;
				const set = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
					timers.set(++seq, { fn, ms });
					return seq;
				}) as never);
				const clear = spyOn(globalThis, "clearInterval").mockImplementation(((id: number) => {
					timers.delete(id);
				}) as never);
				try {
					const NOTICE = "The plan was approved, but the note may not have reached the session.";
					let stage: "held" | "pending" | "failed" | "sent" = "held";
					mockHub(call => {
						if (call.url === "/api/hub/held") {
							const rows = {
								held: [approval],
								pending: [
									{ ...approval, approved: true, notePending: true, notice: "Approved; note on its way" },
								],
								failed: [{ ...approval, approved: true, uncertain: true, notice: NOTICE }],
								sent: [],
							}[stage];
							return { held: rows, count: rows.length, now: 1, days: 7 };
						}
						if (call.url === "/api/hub/held/h1/release") {
							stage = "pending";
							return { outcome: "released", approved: true, notes: "pending", requestId: "plan-1" };
						}
						return undefined;
					});
					const h = mount();
					await h.render(<InboxRoute active />);
					await settle();
					await click(byText(h.container, "button", "Release"));
					await settle();
					expect(h.container.querySelector(".held-result")).toBeNull();
					expect(text(h.container)).toContain("Approved; note on its way");
					const fast = [...timers.values()].find(t => t.ms === 10_000);
					expect(fast).toBeDefined();
					stage = later;
					await act(async () => fast?.fn());
					await settle();
					expect(h.container.querySelector(".held-result")).toBeNull();
					expect(text(h.container)).not.toContain("on its way");
					if (later === "failed") expect(text(h.container)).toContain(NOTICE);
					else expect(h.container.querySelector("article.held-item")).toBeNull();
					expect([...timers.values()].some(t => t.ms === 10_000)).toBe(false);
				} finally {
					set.mockRestore();
					clear.mockRestore();
				}
			});

		it("shows the hub's warning, reloads, and offers the held text with Copy but no Send again", async () => {
			let kept = false;
			const NOTICE = "The plan was approved, but the note may not have reached the session.";
			mockHub(call => {
				if (call.url === "/api/hub/held")
					return {
						held: [kept ? { ...approval, uncertain: true, approved: true, notice: NOTICE } : approval],
						count: 1,
						now: 1,
						days: 7,
					};
				if (call.url === "/api/hub/held/h1/release") {
					kept = true;
					return {
						outcome: "approved",
						code: "note_uncertain",
						error: NOTICE,
						approved: true,
						notes: "failed",
						requestId: "p",
					};
				}
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Release"));
			await settle();
			const card = h.container.querySelector("article.held-item") as Element;
			expect(text(card)).toContain(NOTICE);
			expect(card.querySelector('[aria-label="Held text"]')?.textContent).toBe("Use the staging database.");
			expect(all(card, "button").map(b => text(b))).toEqual(["Copy", "Mark as sent", "Discard"]);
			expect(h.container.querySelector(".held-result")).toBeNull();
		});

		it("explains approval_sent and reloads", async () => {
			let reads = 0;
			mockHub(call => {
				if (call.url === "/api/hub/held") {
					reads++;
					return { held: [approval], count: 1, now: 1, days: 7 };
				}
				if (call.url === "/api/hub/held/h1/release")
					return json(
						{ error: "The plan was approved already; send the note by hand.", code: "approval_sent" },
						409,
					);
				return undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			await click(byText(h.container, "button", "Release"));
			await settle();
			expect(text(h.container)).toContain("The plan was approved already; send the note by hand.");
			expect(reads).toBeGreaterThan(1);
		});

		it("shows a row whose note is on its way with its text, Mark as sent and Discard only, and polls every 10 s meanwhile", async () => {
			const intervals: unknown[] = [];
			const spy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
				intervals.push(ms);
				return 0 as never;
			}) as never);
			try {
				mockHub(call =>
					call.url === "/api/hub/held"
						? {
								held: [{ ...approval, approved: true, notePending: true, notice: "Approved; note on its way" }],
								count: 1,
								now: 1,
								days: 7,
							}
						: undefined,
				);
				const h = mount();
				await h.render(<InboxRoute active />);
				await settle();
				const card = h.container.querySelector("article.held-item") as Element;
				expect(text(card)).toContain("Approved; note on its way");
				expect(card.querySelector('[aria-label="Held text"]')?.textContent).toBe("Use the staging database.");
				expect(all(card, "button").map(b => text(b))).toEqual(["Mark as sent", "Discard"]);
				expect(intervals).toContain(10_000);
			} finally {
				spy.mockRestore();
			}
		});

		for (const [label, url] of [
			["Mark as sent", "/api/hub/held/h1/mark-sent"],
			["Discard", "/api/hub/held/h1/discard"],
		] as const)
			it(`${label} on a row whose note is on its way acts at once, without a confirm, and reloads`, async () => {
				let reads = 0;
				const calls = mockHub(call => {
					if (call.url === "/api/hub/held") {
						reads++;
						return {
							held: [{ ...approval, approved: true, notePending: true, notice: "Approved; note on its way" }],
							count: 1,
							now: 1,
							days: 7,
						};
					}
					return call.url === url ? { outcome: "ok" } : undefined;
				});
				const h = mount();
				await h.render(<InboxRoute active />);
				await settle();
				const before = reads;
				await click(byText(h.container, "button", label));
				await settle();
				expect(posts(calls, url)).toHaveLength(1);
				expect(h.container.querySelector('[aria-label="Confirm send again"]')).toBeNull();
				expect(reads).toBeGreaterThan(before);
			});

		it("reloads on any 409 from a pending row, even an unknown code", async () => {
			let reads = 0;
			mockHub(call => {
				if (call.url === "/api/hub/held") {
					reads++;
					return {
						held: [{ ...approval, approved: true, notePending: true, notice: "Approved; note on its way" }],
						count: 1,
						now: 1,
						days: 7,
					};
				}
				return call.url === "/api/hub/held/h1/mark-sent"
					? json({ error: "That moved on.", code: "something_new" }, 409)
					: undefined;
			});
			const h = mount();
			await h.render(<InboxRoute active />);
			await settle();
			const before = reads;
			await click(byText(h.container, "button", "Mark as sent"));
			await settle();
			expect(text(h.container)).toContain("That moved on.");
			expect(reads).toBeGreaterThan(before);
		});

		it("reloads on a 409 not_accepted, but not on a 502", async () => {
			for (const status of [409, 502]) {
				clearQueryCache();
				let reads = 0;
				mockHub(call => {
					if (call.url === "/api/hub/held") {
						reads++;
						return {
							held: [{ ...approval, approved: true, notePending: true, notice: "Approved; note on its way" }],
							count: 1,
							now: 1,
							days: 7,
						};
					}
					return call.url === "/api/hub/held/h1/mark-sent"
						? json({ error: "No.", code: "not_accepted" }, status)
						: undefined;
				});
				const h = mount();
				await h.render(<InboxRoute active />);
				await settle();
				const before = reads;
				await click(byText(h.container, "button", "Mark as sent"));
				await settle();
				if (status === 409) expect(reads).toBeGreaterThan(before);
				else expect(reads).toBe(before);
				await unmount();
			}
		});

		it("polls at the slower pace when nothing is on its way", async () => {
			const intervals: unknown[] = [];
			const spy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
				intervals.push(ms);
				return 0 as never;
			}) as never);
			try {
				mockHub(call =>
					call.url === "/api/hub/held" ? { held: [approval], count: 1, now: 1, days: 7 } : undefined,
				);
				const h = mount();
				await h.render(<InboxRoute active />);
				await settle();
				expect(intervals).not.toContain(10_000);
				expect(intervals).toContain(15_000);
			} finally {
				spy.mockRestore();
			}
		});

		it("shows nothing extra for a release with no note receipt", async () => {
			const h = await release({});
			expect(h.container.querySelector(".held-result")).toBeNull();
		});
	});

	it("has an empty state and a load error with Try again", async () => {
		mockHub(call => (call.url === "/api/hub/held" ? { held: [], count: 0, now: 1, days: 7 } : undefined));
		const h = mount();
		await h.render(<InboxRoute active />);
		await settle();
		expect(text(h.container)).toContain("Nothing is waiting for you");
		await unmount();

		clearQueryCache();
		mockHub(call => (call.url === "/api/hub/held" ? json({ error: "hub down" }, 500) : undefined));
		const again = mount();
		await again.render(<InboxRoute active />);
		await settle(60);
		expect(text(again.container)).toContain("Could not load the held messages");
		expect(byText(again.container, "button", "Try again")).not.toBeNull();
	});

	it("is listed for the owner, and for a person only when a grant lets them answer something", () => {
		const item = NAV.flatMap(g => g.items).find(i => i.id === "inbox");
		if (!item) throw new Error("no Inbox in the nav");
		expect(audienceAllows(item, { reports: new Set() })).toBe(true);
		expect(audienceAllows(item, { reports: new Set(), person: true })).toBe(true);
		expect(item.visible?.({ reports: new Set() })).toBe(true);
		expect(item.visible?.({ reports: new Set(), person: true, screens: { audit: false, settings: false } })).toBe(
			false,
		);
		expect(
			item.visible?.({ reports: new Set(), person: true, screens: { audit: false, settings: false, inbox: true } }),
		).toBe(true);
	});
});

describe("a person's held notice", () => {
	it("reads a held answer as held, in the hub's words", () => {
		const raw = { outcome: "held" as const, message: HELD_MESSAGE };
		expect(readDelivery(raw)).toEqual({ state: "held", message: HELD_MESSAGE });
		expect(deliveryText({ state: "held", message: HELD_MESSAGE }, "message")).toBe(HELD_MESSAGE);
		expect(deliveryText({ state: "held", message: HELD_MESSAGE }, "answer")).toBe(HELD_MESSAGE);
	});

	it("the message panel says it is held, clears the box and offers no resend", async () => {
		const calls = mockHub(call =>
			call.url.endsWith("/message") ? json({ outcome: "held", message: HELD_MESSAGE }, 202) : undefined,
		);
		const h = mount();
		const session: HubSession = { instanceId: "i1", sessionId: "s1", cwd: "/x", busy: false } as HubSession;
		await h.render(
			<SessionMessagePanel
				session={session}
				machineName="Mac"
				capability="on"
				interruptMode="immediate"
				locked={null}
			/>,
		);
		const box = h.container.querySelector("textarea") as HTMLTextAreaElement;
		await type(box, "please also run the migration");
		await act(async () => {
			const win = globalThis.window as unknown as { Event: typeof Event };
			h.container.querySelector("form")?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
		});
		await settle();
		expect(posts(calls)).toHaveLength(1);
		expect(text(h.container.querySelector(".sd-result") as Element)).toBe(HELD_MESSAGE);
		expect(box.value).toBe("");
		expect(byText(h.container, "button", "Check again")).toBeNull();
		expect(all(h.container, ".sd-result")).toHaveLength(1);
	});

	it("a person's approval answered 202 pending says the plan is approved and the note is on its way", async () => {
		const calls = mockHub(call => {
			if (call.url.endsWith("/plan-review"))
				return {
					open: true,
					reviewId: "rev-1",
					title: "Add retry",
					planFilePath: "/tmp/p.md",
					options: [{ id: "execute", label: "Approve and execute", disabled: false }],
					tiers: [],
					planContent: "# Plan",
					truncated: false,
				};
			if (call.url.endsWith("/plan-answer"))
				return json({ approved: true, requestId: "plan-abc", notes: "pending" }, 202);
			return undefined;
		});
		const h = mount();
		const session = {
			instanceId: "inst-1",
			sessionId: "sess-1",
			cwd: "/x",
			planControl: "supported",
			planReview: { reviewId: "rev-1", title: "Add retry", openedAt: "2026-11-16T08:00:00Z" },
		} as HubSession;
		await h.render(<PlanReviewPanel session={session} onChanged={() => {}} />);
		await settle();
		await click(byText(h.container, ".plan-actions button", "Approve and execute"));
		const dialog = h.body.querySelector("[role=dialog]") as Element;
		await click(dialog.querySelector("button[data-variant=primary]"));
		await settle();
		expect(posts(calls, "/api/hub/sessions/sess-1/plan-answer")).toHaveLength(1);
		expect(text(h.container)).toContain(
			"Plan approved; the note naming who approved it goes out once the plan has started.",
		);
		expect(text(h.container)).not.toContain("Answer accepted by the session.");
	});

	it("words each state of the sender note, warning when it may not have arrived", () => {
		expect(planAnswerNotice({ approved: true, notes: "sent" })).toEqual({ tone: "ok", text: "Plan approved." });
		expect(planAnswerNotice({ outcome: "accepted" }).tone).toBe("ok");
		const failed = planAnswerNotice({ approved: true, notes: "failed", reason: "the session is busy" });
		expect(failed.tone).toBe("warn");
		expect(failed.text).toContain(
			"Plan approved; the note naming who approved it may not have reached the session (the session is busy).",
		);
	});

	it("refining a plan says it is held and does not call it accepted", async () => {
		const calls = mockHub(call => {
			if (call.url.endsWith("/plan-review"))
				return {
					open: true,
					reviewId: "rev-1",
					title: "Add retry",
					planFilePath: "/tmp/p.md",
					options: [
						{ id: "execute", label: "Approve and execute", disabled: false },
						{ id: "refine", label: "Refine plan", disabled: false },
					],
					tiers: [],
					planContent: "# Plan",
					truncated: false,
				};
			if (call.url.endsWith("/plan-answer")) return json({ outcome: "held", message: HELD_MESSAGE }, 202);
			return undefined;
		});
		const h = mount();
		const session = {
			instanceId: "inst-1",
			sessionId: "sess-1",
			cwd: "/x",
			planControl: "supported",
			planReview: { reviewId: "rev-1", title: "Add retry", openedAt: "2026-11-16T08:00:00Z" },
		} as HubSession;
		await h.render(<PlanReviewPanel session={session} onChanged={() => {}} />);
		await settle();
		await type(h.container.querySelector("textarea"), "tighten step 2");
		await click(byText(h.container, ".plan-actions button", "Refine plan"));
		const dialog = h.body.querySelector("[role=dialog]") as Element;
		await click(dialog.querySelector("button[data-variant=primary]"));
		await settle();
		expect(posts(calls, "/api/hub/sessions/sess-1/plan-answer")).toHaveLength(1);
		expect(text(h.container)).toContain(HELD_MESSAGE);
		expect(text(h.container)).not.toContain("Answer accepted by the session.");
	});

	for (const [named, owner] of [
		[undefined, "the hub owner"],
		["Alex Morgan", "Alex Morgan"],
	] as const)
		it(`My activity lists their own requests by state, never the text (owner: ${owner})`, async () => {
			mockHub(call => {
				if (call.url === "/api/hub/me")
					return {
						id: "p1",
						name: "Sam",
						login: "w@example.com",
						grants: [],
						warnMinutes: 15,
						ending: [],
						...(named ? { ownerName: named } : {}),
					};
				if (call.url === "/api/hub/me/held")
					return {
						held: [
							{
								id: "h1",
								kind: "message",
								state: "waiting",
								length: 40,
								createdAt: 1_796_000_000_000,
								decidedAt: null,
							},
							{
								id: "h2",
								kind: "plan-feedback",
								state: "sent",
								length: 12,
								createdAt: 1_795_000_000_000,
								decidedAt: 1,
							},
							{
								id: "h3",
								kind: "rename",
								state: "not sent",
								length: 5,
								createdAt: 1_794_000_000_000,
								decidedAt: 1,
							},
							{
								id: "h4",
								kind: "plan-feedback",
								state: "handled by the owner",
								length: 9,
								createdAt: 1_793_000_000_000,
								decidedAt: 1,
							},
							{
								id: "h5",
								kind: "plan-feedback",
								state: "approved; note on its way",
								length: 7,
								createdAt: 1_792_000_000_000,
								decidedAt: 1,
							},
						],
					};
				if (call.url === "/api/hub/me/activity") return { lines: [], events: [] };
				return undefined;
			});
			const h = mount();
			await h.render(<ActivityRoute active />);
			await settle(60);
			const section = h.container.querySelector(`[aria-label="Waiting for ${owner}"]`) as Element;
			const body = text(section);
			expect(body).toContain(`Waiting for ${owner}`);
			expect(body).toContain(`${owner.charAt(0).toUpperCase()}${owner.slice(1)} reads these`);
			expect(body).not.toContain("Casey");
			expect(body).toContain("40 characters");
			expect(body).toContain("Sent");
			expect(body).toContain("Not sent");
			expect(body).toContain(`Handled by ${owner}`);
			expect(body).toContain("Approved; note on its way");
		});
});

describe("role and grant form warnings", () => {
	const instruct = ["send_messages", "answer_free_text"];
	const lead = "This lets the person instruct the agent.";

	it("warns that choosing actions includes approving the plan", () => {
		expect(ANSWER_WARNING).toBe(
			"This lets the person choose actions the agent offers, including approving its plan.",
		);
		expect(permissionWarnings(["answer_choices"], instruct, lead)).toContain(ANSWER_WARNING);
	});

	it("warns about every permission that reads what a session shows", () => {
		for (const permission of ["watch", "search", "session_info", "approve_plans", "hand_over"])
			expect(permissionWarnings([permission], instruct, lead)).toContain(READ_SENSITIVE_WARNING);
		expect(permissionWarnings(["see_session", "stop"], instruct, lead)).toEqual([]);
	});

	it("warns the whole instruct class, and that written text is held", () => {
		expect(permissionWarnings(["send_messages"], instruct, lead)).toEqual([lead, HELD_WARNING]);
		expect(permissionWarnings(["answer_free_text"], instruct, lead)).toContain(HELD_WARNING);
		expect(permissionWarnings(["stop"], instruct, lead)).toEqual([]);
	});
});

describe("Settings › Projects: no delegate input", () => {
	const ROOTS = {
		roots: [
			{ id: "r1", key: "sms", machine: "macbook", path: "/Users/me/projects/sms" },
			{ id: "r2", key: "oms", machine: "macbook", path: "/Users/me/projects/oms" },
		],
	};
	const setting = (value: string[]) => ({
		settings: [
			{
				name: "no_delegate_input_projects",
				label: "Projects people may not send input to",
				page: "Access",
				kind: "str_list",
				value,
				default: [],
				version: 3,
				low: null,
				high: null,
				unit: "",
				choices: [],
				ownerOnly: true,
				permission: "security_settings",
				nodeScoped: true,
				secret: false,
			},
		],
		peopleHub: true,
	});

	it("lists each project with a box and saves the whole list with the version it read", async () => {
		const calls = mockHub(call => {
			if (call.url === "/api/hub/projects/roots") return ROOTS;
			if (call.url === "/api/hub/settings" && call.method === "GET") return setting(["/old/folder"]);
			if (call.url === "/api/hub/settings") return { setting: {}, saved: "Saved." };
			return undefined;
		});
		const h = mount();
		await h.render(<RootsTab active />);
		await settle(60);
		const boxes = all(h.container, '[aria-label="No delegate input"] input[type="checkbox"]') as HTMLInputElement[];
		expect(boxes).toHaveLength(3);
		expect(text(h.container.querySelector('[aria-label="No delegate input"]') as Element)).toContain("/old/folder");
		const sms = boxes.find(b => /for sms/.test(text(b.closest("label") as Element))) as HTMLInputElement;
		await click(sms);
		await settle();
		expect(posts(calls, "/api/hub/settings").map(c => c.body)).toEqual([
			{ name: "no_delegate_input_projects", value: ["/old/folder", "sms"], version: 3 },
		]);
		expect(text(h.container)).toContain(
			"sms now refuses free text and other instructions from people; choices and plan approvals still go through.",
		);
	});

	it("says exactly what the hub refuses and what still goes through", async () => {
		mockHub(call => {
			if (call.url === "/api/hub/projects/roots") return ROOTS;
			if (call.url === "/api/hub/settings") return setting([]);
			return undefined;
		});
		const h = mount();
		await h.render(<RootsTab active />);
		await settle(60);
		const note = text(h.container.querySelector('[aria-label="No delegate input"]') as Element);
		expect(note).toContain("refuses what a person writes");
		expect(note).toContain("Choice-only answers and plan approvals as proposed still go through");
		expect(note).not.toContain("every instruction");
	});

	it("says when the hub does not keep the list", async () => {
		mockHub(call => {
			if (call.url === "/api/hub/projects/roots") return ROOTS;
			if (call.url === "/api/hub/settings") return { settings: [], peopleHub: true };
			return undefined;
		});
		const h = mount();
		await h.render(<RootsTab active />);
		await settle(60);
		expect(text(h.container)).toContain("This hub does not keep this list");
	});
});

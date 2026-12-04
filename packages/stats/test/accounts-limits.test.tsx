import { afterEach, describe, expect, it, vi } from "bun:test";
import { AccountsRoute } from "../src/client/routes/AccountsRoute";
import { parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import { resetHubForTests } from "../src/client/data/hub-presence";
import { clearQueryCache } from "../src/client/data/query-store";
import { resetFleetQueryForTests } from "../src/client/data/fleet-query";
import { click, mount, settle, type, unmount, valueOf } from "./helpers/memory-dom";

afterEach(async () => {
	await unmount();
	resetHubForTests();
	resetFleetForTests();
	clearQueryCache();
	resetFleetQueryForTests();
	vi.restoreAllMocks();
});

const fixture = async (name: string) =>
	await Bun.file(new URL(`./fixtures/accounts-fleet/${name}.json`, import.meta.url)).json();

type Post = { url: string; body: any };
type Options = {
	fleet?: boolean;
	capabilities?: string[] | null;
	/** Edit the connections answer of the machine before it is served. */
	edit?: (connections: any, machine: string) => void;
	/** Edit the stats answer of the machine before it is served. */
	editStats?: (stats: any) => void;
	reply?: () => Response;
};

/** Account fields as a hub with the "limits" capability reports them. */
function withLimits(connections: any) {
	const find = (id: number) =>
		connections.providers.flatMap((p: any) => p.accounts).find((a: any) => a.credentialId === id);
	const claude = connections.providers
		.find((p: any) => p.provider === "anthropic")
		.accounts.filter((a: any) => !a.managed);
	const work = claude.find((a: any) => a.label === "Work account");
	const personal = claude.find((a: any) => a.label === "Personal");
	const codex = connections.providers.find((p: any) => p.provider === "openai-codex").accounts[0];
	Object.assign(work, {
		cutoffPct: 60,
		cutoffSource: "account",
		cutoffEffect: "routing",
		cutoffReason: null,
		cutoffDefaultPct: 90,
		enforce: true,
	});
	Object.assign(personal, {
		cutoffPct: 90,
		cutoffSource: "default",
		cutoffEffect: "alert-only",
		cutoffReason: "no-policy",
		cutoffDefaultPct: 90,
		enforce: false,
	});
	Object.assign(codex, {
		cutoffPct: null,
		cutoffSource: "none",
		cutoffEffect: "alert-only",
		cutoffReason: "single-account",
		cutoffDefaultPct: null,
		enforce: false,
	});
	return { find, work, personal, codex };
}

async function open(options: Options = {}) {
	resetFleetQueryForTests();
	const view = mount();
	const names = options.fleet ? ["server", "macbook"] : ["macbook"];
	if (options.fleet)
		setFleet(
			parseMachines([
				{ id: "server", name: "Server", self: true, ok: true },
				{ id: "macbook", name: "MacBook", ok: true },
			]),
		);
	const connections: Record<string, any> = {};
	const stats: Record<string, any> = {};
	for (const machine of names) {
		connections[machine] = await fixture(`connections-${machine}`);
		stats[machine] = await fixture(`stats-accounts-${machine}`);
		if (options.capabilities !== null) {
			withLimits(connections[machine]);
			connections[machine].capabilities = options.capabilities ?? ["limits"];
		}
		options.edit?.(connections[machine], machine);
		options.editStats?.(stats[machine]);
	}
	const posts: Post[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		const machine = /\/m\/(server|macbook)\//.exec(url)?.[1] ?? (options.fleet ? "server" : "macbook");
		if (init?.method === "POST") {
			posts.push({ url, body: JSON.parse(String(init.body)) });
			return options.reply ? options.reply() : Response.json({ ok: true, effect: "routing", reason: null });
		}
		if (url.includes("/hub/connections")) return Response.json(connections[machine]);
		if (url.includes("/stats/accounts/flow")) return Response.json({ series: [], points: [] });
		if (url.includes("/stats/provider-windows")) return Response.json({ windowInsights: [], usageSeries: [] });
		if (url.includes("/stats/accounts")) return Response.json(stats[machine]);
		return Response.json({});
	});
	await view.render(<AccountsRoute active range="24h" />);
	await settle(100);
	for (const row of [...view.container.querySelectorAll('.table--std tbody tr[tabindex="0"]')]) await click(row);
	const cards = () => [...view.container.querySelectorAll(".subscription")];
	const machineOf = (card: Element) => {
		let row = card.closest("tr")?.previousElementSibling;
		while (row && !row.classList.contains("std-group")) row = row.previousElementSibling;
		return row?.querySelector("b")?.textContent?.trim();
	};
	const card = (name: string, machine = "MacBook") =>
		cards().find(
			c => c.querySelector("header strong")?.textContent === name && (!options.fleet || machineOf(c) === machine),
		)!;
	return { view, posts, card, cards };
}

const prop = (el: Element, name: string) => {
	const key = Object.keys(el).find(k => k.startsWith("__reactProps$"))!;
	return (el as unknown as Record<string, Record<string, unknown>>)[key][name];
};
const row = (card: Element) => card.querySelector(".usage-cutoff")!;
const pctInput = (card: Element) => row(card).querySelector('input[type="number"]')!;
const enforceBox = (card: Element) => row(card).querySelector('input[type="checkbox"]')!;
/** The harness's click does not flip a checkbox itself, so flip it the way the browser does, then click. */
const toggle = async (box: Element) => {
	const node = box as unknown as { checked: boolean };
	node.checked = !node.checked;
	await click(box);
};
const save = (card: Element) =>
	[...row(card).querySelectorAll("button")].find(b => b.textContent === "Save" || b.textContent === "Saving…")!;
const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

describe("usage cutoff row", () => {
	it("is absent unless the machine's hub reports the limits capability", async () => {
		for (const capabilities of [null, []] as const) {
			const { view, cards } = await open({ capabilities });
			expect(cards().length).toBeGreaterThan(0);
			expect(view.container.querySelector(".usage-cutoff")).toBeNull();
			expect(view.container.textContent).not.toContain("Usage cutoff");
			await unmount();
			clearQueryCache();
			vi.restoreAllMocks();
		}
	});

	it("shows each cutoff state: set on the account, default, none, and why it only alerts", async () => {
		const { card } = await open({
			edit: connections => {
				const accounts = connections.providers.flatMap((p: any) => p.accounts);
				accounts.find((a: any) => a.credentialId === 3).cutoffReason = "no-usage-data";
			},
		});
		const work = card("Claude · Work account");
		expect(text(row(work))).toContain("Usage cutoff");
		expect(valueOf(pctInput(work))).toBe("60");
		expect(prop(enforceBox(work), "checked")).toBe(true);
		expect(text(row(work))).toContain("Routes traffic");
		expect(text(row(work))).toContain("This machine only");
		expect(text(row(work))).toContain("Enforce (hard cap)");
		expect(text(row(work))).toContain("Enforce needs the omp patch (phase 2); not enforced yet.");

		const personal = card("Claude · Personal");
		expect(valueOf(pctInput(personal))).toBe("");
		expect(pctInput(personal).getAttribute("placeholder")).toBe("Default (90%)");
		expect(prop(enforceBox(personal), "checked")).toBe(false);
		expect(text(row(personal))).toContain("Alert only: no usage data for this provider");

		const codex = card("Codex · Personal");
		expect(valueOf(pctInput(codex))).toBe("");
		expect(pctInput(codex).getAttribute("placeholder")).toBe("No cutoff");
		expect(text(row(codex))).toContain("Alert only: this provider has one account");
	});

	it("explains a cutoff that needs a priority, and uses the hub's own default in the placeholder", async () => {
		const { card } = await open({
			edit: connections => {
				for (const account of connections.providers.flatMap((p: any) => p.accounts))
					if (account.cutoffSource === "default") Object.assign(account, { cutoffPct: 85, cutoffDefaultPct: 85 });
			},
		});
		const personal = card("Claude · Personal");
		expect(pctInput(personal).getAttribute("placeholder")).toBe("Default (85%)");
		expect(text(row(personal))).toContain(
			"Alert only: give this account a priority to make the cutoff route traffic",
		);
	});

	it("shows the default that clearing restores, even when every account has its own cutoff", async () => {
		const { card } = await open({
			edit: connections => {
				for (const account of connections.providers.flatMap((p: any) => p.accounts))
					if (account.credentialId === 3 && account.type === "oauth" && account.cutoffSource === "default")
						Object.assign(account, { cutoffPct: 80, cutoffSource: "account", cutoffDefaultPct: 90 });
			},
		});
		const personal = card("Claude · Personal");
		expect(valueOf(pctInput(personal))).toBe("80");
		expect(pctInput(personal).getAttribute("placeholder")).toBe("Default (90%)");
	});

	it("says No cutoff for a single-account provider whose default is none, even with a cutoff set", async () => {
		const { card } = await open({
			edit: connections => {
				for (const account of connections.providers.find((p: any) => p.provider === "openai-codex").accounts)
					Object.assign(account, { cutoffPct: 80, cutoffSource: "account", cutoffDefaultPct: null });
			},
		});
		const codex = card("Codex · Personal");
		expect(valueOf(pctInput(codex))).toBe("80");
		expect(pctInput(codex).getAttribute("placeholder")).toBe("No cutoff");
	});

	it("falls back to Default (90%) or No cutoff when an older hub does not send cutoffDefaultPct", async () => {
		const { card } = await open({
			edit: connections => {
				for (const account of connections.providers.flatMap((p: any) => p.accounts))
					delete account.cutoffDefaultPct;
				// Work has its own cutoff (60) and Personal the default (80 reported): neither is used as the default.
				connections.providers.flatMap((p: any) => p.accounts).find((a: any) => a.credentialId === 3).cutoffPct = 80;
			},
		});
		expect(pctInput(card("Claude · Work account")).getAttribute("placeholder")).toBe("Default (90%)");
		expect(pctInput(card("Claude · Personal")).getAttribute("placeholder")).toBe("Default (90%)");
		expect(pctInput(card("Codex · Personal")).getAttribute("placeholder")).toBe("No cutoff");
	});

	it("saves on this machine's own route when there is no fleet", async () => {
		const { card, posts } = await open();
		const work = card("Claude · Work account");
		await type(pctInput(work), "75");
		await toggle(enforceBox(work));
		await click(save(work));
		await settle();
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toBe("/api/hub/connections/limits");
		expect(posts[0].body).toEqual({ credentialId: 1, cutoffPct: 75, enforce: false });
		expect(text(row(card("Claude · Work account")))).toContain("Saved.");
	});

	it("sends an empty field as null, meaning the default", async () => {
		const { card, posts } = await open();
		const work = card("Claude · Work account");
		await type(pctInput(work), "");
		await click(save(work));
		await settle();
		expect(posts[0].body).toEqual({ credentialId: 1, cutoffPct: null, enforce: true });
	});

	it("reports an alert-only result from a single machine", async () => {
		const { card } = await open({
			reply: () => Response.json({ ok: true, effect: "alert-only", reason: "single-account" }),
		});
		const codex = card("Codex · Personal");
		await type(pctInput(codex), "80");
		await click(save(codex));
		await settle();
		expect(text(row(card("Codex · Personal")))).toContain("Alert only: this provider has one account");
		expect(row(card("Codex · Personal")).querySelector('[role="status"]')?.textContent).toContain("Saved.");
	});

	it("refuses a value outside 50 to 100 without asking the hub", async () => {
		const { card, posts } = await open();
		for (const bad of ["49", "101", "75.5"]) {
			const work = card("Claude · Work account");
			await type(pctInput(work), bad);
			await click(save(work));
			expect(row(card("Claude · Work account")).querySelector('[role="alert"]')?.textContent).toBe(
				"Enter a whole number from 50 to 100, or leave it empty.",
			);
		}
		expect(posts).toHaveLength(0);
	});

	it("shows the hub's error sentence word for word", async () => {
		const sentence = "Cutoff must be at least 81% while this account takes traffic back at 20% left.";
		const { card } = await open({ reply: () => Response.json({ error: sentence }, { status: 400 }) });
		const work = card("Claude · Work account");
		await type(pctInput(work), "60");
		await click(save(work));
		await settle();
		expect(row(card("Claude · Work account")).querySelector('[role="alert"]')?.textContent).toBe(sentence);
		expect(row(card("Claude · Work account")).querySelector('[role="status"]')).toBeNull();
	});

	it("turns the controls off after the hub says changes are read-only", async () => {
		const { card } = await open({
			reply: () => Response.json({ error: "Account changes are turned off on this machine." }, { status: 403 }),
		});
		const work = card("Claude · Work account");
		await type(pctInput(work), "60");
		await click(save(work));
		await settle();
		const after = card("Claude · Work account");
		expect(text(row(after))).toContain("Account changes are turned off on this machine.");
		expect(pctInput(after).hasAttribute("disabled")).toBe(true);
		expect(enforceBox(after).hasAttribute("disabled")).toBe(true);
		expect(save(after).hasAttribute("disabled")).toBe(true);
	});

	it("is disabled for managed and api-key rows", async () => {
		const { card } = await open({
			edit: connections => {
				const accounts = connections.providers.flatMap((p: any) => p.accounts);
				accounts.find((a: any) => a.label === "Work account").managed = true;
				accounts.find((a: any) => a.credentialId === 3).type = "api_key";
			},
		});
		const managed = card("Claude · Work account");
		expect(save(managed).hasAttribute("disabled")).toBe(true);
		expect(pctInput(managed).hasAttribute("disabled")).toBe(true);
		expect(text(row(managed))).toContain("multi-auth plugin");
		const key = card("Claude · Personal");
		expect(save(key).hasAttribute("disabled")).toBe(true);
		expect(enforceBox(key).hasAttribute("disabled")).toBe(true);
		expect(text(row(key))).toContain("API keys have no usage cutoff");
	});

	it("asks the fleet route and shows every machine's result", async () => {
		const { card, posts } = await open({
			fleet: true,
			reply: () =>
				Response.json({
					ok: true,
					applied: { server: "ok", macbook: "alert-only", mini: "pending", old: "rejected" },
					rejectedReason: { old: "update this machine's hub" },
					warning: "One machine was skipped.",
				}),
		});
		const work = card("Claude · Work account", "MacBook");
		expect(text(row(work))).not.toContain("This machine only");
		await type(pctInput(work), "70");
		await click(save(work));
		await settle();
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toBe("/api/hub/connections/limits-fleet");
		expect(posts[0].body).toEqual({ machine: "macbook", credentialId: 1, cutoffPct: 70, enforce: true });
		const status = text(row(card("Claude · Work account", "MacBook")).querySelector('[role="status"]')!);
		expect(status).toContain("Saved.");
		expect(status).toContain("MacBook: alert only");
		expect(status).toContain("Will be applied when mini is back.");
		expect(status).toContain("old: rejected: update this machine's hub");
		expect(status).toContain("One machine was skipped.");
		expect(status).not.toContain("Server:");
	});
});

describe("quota bars follow the cutoff", () => {
	const level = (card: Element, label: string) => {
		const item = [...card.querySelectorAll(".subscription-quotas > div")].find(d =>
			d.querySelector(".subscription-quota-label span")?.textContent?.includes(label),
		)!;
		return {
			label: item.querySelector(".subscription-quota-label strong")!.getAttribute("data-level"),
			fill: item.querySelector(".subscription-track > div")!.getAttribute("data-level"),
			marker: item.querySelector(".subscription-cutoff"),
			text: text(item.querySelector(".subscription-quota-label strong")!),
		};
	};

	it("turns bad at the account's cutoff and marks it", async () => {
		// Work account: 7 day is 61% and the cutoff is 60%.
		const { card } = await open();
		const seven = level(card("Claude · Work account"), "7 Day");
		expect(seven.label).toBe("bad");
		expect(seven.fill).toBe("bad");
		expect(seven.text).toBe("61% · nearly full");
		expect(seven.marker?.getAttribute("aria-label")).toBe("Cutoff 60%");
		expect(seven.marker?.getAttribute("title")).toBe("Cutoff 60%");
		expect((seven.marker as HTMLElement).style.left).toBe("60%");
		// 5 hour is 10%: below warn, still normal.
		expect(level(card("Claude · Work account"), "5 Hour").fill).toBe("normal");
	});

	it("keeps warn at 70 and shows the default cutoff on accounts without one", async () => {
		const { card } = await open({
			editStats: stats => {
				for (const account of stats.accounts)
					for (const quota of account.quotas)
						if (
							account.provider === "anthropic" &&
							account.email === "ada@example.com" &&
							quota.limitId === "anthropic:7d"
						)
							quota.usedFraction = 0.75;
			},
		});
		const personal = level(card("Claude · Personal"), "7 Day");
		expect(personal.fill).toBe("warn");
		expect(personal.text).toBe("75% · high");
		expect(personal.marker?.getAttribute("aria-label")).toBe("Cutoff 90%");
	});

	it("uses 90 and no marker when the hub reports no cutoff", async () => {
		const { card } = await open({
			editStats: stats => {
				for (const account of stats.accounts)
					if (account.provider === "openai-codex") account.quotas[0].usedFraction = 0.93;
			},
		});
		const codex = level(card("Codex · Personal"), "");
		expect(codex.fill).toBe("bad");
		expect(codex.marker).toBeNull();
	});

	it("is unchanged on a hub without the capability: bad from 90, no marker", async () => {
		const { card } = await open({
			capabilities: null,
			editStats: stats => {
				for (const account of stats.accounts)
					for (const quota of account.quotas) if (quota.limitId === "anthropic:7d") quota.usedFraction = 0.89;
			},
		});
		const seven = level(card("Claude · Work account"), "7 Day");
		expect(seven.fill).toBe("warn");
		expect(seven.marker).toBeNull();
	});
});

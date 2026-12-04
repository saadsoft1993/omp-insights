import { afterEach, expect, it, vi } from "bun:test";
import { act } from "react";
import { clearQueryCache } from "../src/client/data/query-store";
import { parseMachines, resetFleetForTests, selection, selectMachine, setFleet } from "../src/client/app/machine";
import { getHubFleetBounded, MachinesRoute } from "../src/client/routes/MachinesRoute";
import { click, mount, settle, text, unmount } from "./helpers/memory-dom";

afterEach(async () => {
	await unmount();
	resetFleetForTests();
	clearQueryCache();
});

const JSON_HEADERS = { "Content-Type": "application/json" };

/** The hub's `/api/hub/fleet` answer for a hub that has no fleet endpoint (a plain hub): 404, not session data. */
function noFleetEndpoint(url: RequestInfo | URL): Response | null {
	return String(url).endsWith("/api/hub/fleet")
		? new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: JSON_HEADERS })
		: null;
}

const DNS: Record<string, string> = { hub: "server-one", spare: "box2", desk: "my-laptop", ghost: "ghost-box" };

const entry = (id: string, name: string, extras: string[] = []) => ({
	id,
	name,
	os: id === "hub" || id === "spare" ? "linux" : "macos",
	dns: DNS[id],
	extras,
});

/** Hub "hub", standby "spare", node "desk", and "ghost" listed in the manifest only (not yet live). */
const OK_MANIFEST = {
	state: "ok",
	generation: 3,
	parent: "hub",
	standby: "spare",
	machines: [
		entry("hub", "Hub Mac", ["herdr"]),
		entry("spare", "Spare"),
		entry("desk", "Desk"),
		entry("ghost", "Ghost"),
	],
};

const LIVE = [
	{ id: "hub", name: "Hub Mac", self: true, ok: true, latencyMs: 0, lastOkAt: 1794978455294 },
	{ id: "spare", name: "Spare", self: false, ok: true, latencyMs: 20, lastOkAt: 1794978455294 },
	{ id: "desk", name: "Desk", self: false, ok: true, latencyMs: 15, lastOkAt: 1794978455294 },
	{ id: "stray", name: "Stray", self: false, ok: true, latencyMs: 30, lastOkAt: 1794978455294 },
];

/** Serve machines, sessions and the fleet manifest as the hub does; `fleet` is a body, or a status for an error. */
function mockHub(fleet: unknown | number, machines: unknown[] = LIVE) {
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const path = String(url);
		if (path.endsWith("/api/hub/fleet"))
			return typeof fleet === "number"
				? new Response(JSON.stringify({ error: "fleet error" }), { status: fleet, headers: JSON_HEADERS })
				: new Response(JSON.stringify(fleet), { status: 200, headers: JSON_HEADERS });
		const body = path.endsWith("/api/hub/machines")
			? { machines }
			: {
					sessions: [],
					machines: (machines as { id: string }[]).map(m => ({ id: m.id, ok: true })),
					now: Date.now(),
				};
		return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS });
	}) as typeof fetch);
	setFleet(parseMachines({ machines }));
}

const okFleet = (applied: number | null = 3) => ({
	manifest: OK_MANIFEST,
	applied: { generation: applied },
	tailnet: { state: "ok", devices: [] },
});

async function renderRoute() {
	clearQueryCache();
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const row = (name: string) =>
		Array.from(h.container.querySelectorAll("tbody tr")).find(r => text(r).includes(name)) as Element;
	const roleCell = (name: string) => {
		const column = Array.from(h.container.querySelectorAll("thead th")).findIndex(th => text(th).trim() === "Role");
		return text(row(name).querySelectorAll("td")[column]!);
	};
	return { h, row, roleCell };
}

const standbyReason = "Can't remove Spare: it is the standby. Change the standby first.";

it("shows each machine's role from the manifest and a machine the manifest lacks as Not in manifest", async () => {
	mockHub(okFleet());
	const { h, roleCell } = await renderRoute();
	expect(roleCell("Hub Mac")).toBe("Hub · this hub");
	expect(roleCell("Spare")).toBe("Standby");
	expect(roleCell("Desk")).toBe("Node");
	expect(roleCell("Stray")).toBe("Not in manifest");
	expect(text(h.container)).not.toContain("Couldn't read the fleet manifest");
});

it("disables Remove for the standby with the reason shown, keeps Make hub usable, and lets a node be removed", async () => {
	mockHub(okFleet());
	const { h, row } = await renderRoute();
	const remove = row("Spare").querySelector('button[aria-label="Remove Spare"]')!;
	expect(remove.getAttribute("aria-disabled")).toBe("true");
	expect(remove.getAttribute("title")).toBe(standbyReason);
	expect(text(row("Spare"))).toContain(standbyReason);
	await click(remove);
	expect(h.body.querySelector('[role="dialog"]')).toBeNull();
	const makeHub = row("Spare").querySelector('button[aria-label="Make Spare the hub"]')!;
	expect(makeHub.getAttribute("aria-disabled")).toBe("false");
	const desk = row("Desk").querySelector('button[aria-label="Remove Desk"]')!;
	expect(desk.getAttribute("aria-disabled")).toBe("false");
	expect(row("Desk").querySelector('button[aria-label^="Make"]')).toBeNull();
});

it("never offers Remove or Make hub for the hub, and explains why in its role", async () => {
	mockHub(okFleet());
	const { row } = await renderRoute();
	expect(row("Hub Mac").querySelector('button[aria-label^="Remove"]')).toBeNull();
	expect(row("Hub Mac").querySelector('button[aria-label^="Make"]')).toBeNull();
	expect(
		row("Hub Mac").querySelector('[title="The hub can\'t be removed. Move it to the standby first."]'),
	).not.toBeNull();
	// A machine the manifest doesn't list has no actions either.
	expect(row("Stray").querySelector('button[aria-label^="Remove"]')).toBeNull();
});

it("lists a manifest machine the hub hasn't applied yet as Not applied yet, with the generation gap", async () => {
	mockHub(okFleet(2));
	const { h, row } = await renderRoute();
	expect(text(row("Ghost"))).toContain("Not applied yet");
	expect(text(row("Ghost"))).not.toContain("Restart the hub to list it");
	expect(row("Ghost").querySelector('button[aria-label="View Ghost"]')).toBeNull();
	expect(text(h.container)).toContain("The manifest is at generation 3; this hub has applied 2.");
});

it("says to restart the hub when the hub has applied the manifest but still doesn't list the machine", async () => {
	mockHub(okFleet(3));
	const { h, row } = await renderRoute();
	expect(text(row("Ghost"))).toContain("Restart the hub to list it");
	expect(text(row("Ghost"))).not.toContain("Not applied yet");
	expect(text(h.container)).not.toContain("this hub has applied");
});

it("shows no roles or machine actions, a notice and a disabled Add when the manifest is unreadable", async () => {
	mockHub({
		manifest: { state: "unreadable", reason: "unavailable" },
		applied: { generation: null },
		tailnet: { state: "ok", devices: [] },
	});
	const { h, row, roleCell } = await renderRoute();
	expect(text(h.container)).toContain(
		"Couldn't read the fleet manifest, so roles and the Add and Remove buttons are unavailable.",
	);
	expect(roleCell("Spare")).toBe("–");
	expect(row("Spare").querySelector('button[aria-label^="Remove"]')).toBeNull();
	expect(row("Spare").querySelector('button[aria-label^="Make"]')).toBeNull();
	const add = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	expect(add.getAttribute("aria-disabled")).toBe("true");
	expect(add.getAttribute("title")).toBe("The fleet manifest couldn't be read.");
	expect(text(h.container)).not.toContain("No fleet manifest yet");
});

const missingFleet = {
	manifest: { state: "missing" },
	applied: { generation: null },
	tailnet: { state: "ok", devices: [] },
};

it("shows the first-manifest card and a disabled Add machine when there is no manifest", async () => {
	mockHub(missingFleet);
	const { h, row } = await renderRoute();
	expect(text(h.container)).toContain("No fleet manifest yet");
	const add = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	expect(add.getAttribute("aria-disabled")).toBe("true");
	expect(add.getAttribute("title")).toBe("Create the first manifest before adding machines.");
	expect(row("Desk").querySelector('button[aria-label^="Remove"]')).toBeNull();
});

/** Call after `mount()`: the harness installs a fresh `navigator`. */
function setClipboard(h: { body: Element }, writeText: (value: string) => Promise<void>) {
	Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText } });
	// The light DOM's inputs may lack focus() and select(), which the copy fallback calls.
	const proto = Object.getPrototypeOf(h.body.ownerDocument!.createElement("input")) as Record<string, unknown>;
	for (const name of ["focus", "select"]) if (typeof proto[name] !== "function") proto[name] = () => {};
}

const MANIFEST_COMMAND = "fleetctl show";

it("copies the missing-manifest check command and confirms it", async () => {
	mockHub(missingFleet);
	const { h } = await renderRoute();
	let written = "";
	setClipboard(h, async value => {
		written = value;
	});
	const copy = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Copy command")!;
	await click(copy);
	await settle();
	expect(written).toBe(MANIFEST_COMMAND);
	expect(text(h.container)).toContain("Copied the command.");
	expect(h.container.querySelector('[role="alert"]')).toBeNull();
});

it("offers the command to copy by hand when the browser blocks the clipboard", async () => {
	mockHub(missingFleet);
	const { h } = await renderRoute();
	setClipboard(h, async () => {
		throw new Error("blocked");
	});
	const copy = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Copy command")!;
	await click(copy);
	await settle();
	const alert = h.container.querySelector('[role="alert"]')!;
	expect(text(alert)).toContain("Couldn't copy the command. Select it below and copy it by hand.");
	expect((alert.querySelector("input") as HTMLInputElement).value).toBe(MANIFEST_COMMAND);
	expect(text(h.container)).not.toContain("Copied the command.");
});

it("shows no fleet actions, banner or manifest card when the hub has no fleet endpoint (404)", async () => {
	mockHub(404);
	const { h, row, roleCell } = await renderRoute();
	expect(Array.from(h.container.querySelectorAll("button")).some(b => text(b) === "Add machine")).toBe(false);
	expect(h.container.querySelector('button[aria-label^="Remove"]')).toBeNull();
	expect(h.container.querySelector('button[aria-label^="Make"]')).toBeNull();
	expect(h.container.querySelector(".mc-stale-note")).toBeNull();
	expect(text(h.container)).not.toContain("No fleet manifest yet");
	expect(roleCell("Desk")).toBe("–");
	expect(text(row("Desk"))).toContain("Reachable");
});

it("tells the user to pair again, with Add disabled, when the fleet manifest read is forbidden", async () => {
	mockHub(403);
	const { h, row } = await renderRoute();
	expect(text(h.container)).toContain("This browser isn't allowed to read the fleet manifest; pair it again.");
	const add = Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	expect(add.getAttribute("title")).toBe("Pair this browser again to manage machines.");
	expect(row("Desk").querySelector('button[aria-label^="Remove"]')?.getAttribute("aria-disabled")).toBe("true");
});

it("shows machine health, scoped session counts, pairing links and the selected row", async () => {
	const machines = [
		{
			id: "server",
			name: "Server",
			self: true,
			ok: true,
			latencyMs: 0,
			lastOkAt: 1794978455294,
			dashboardUrl: "https://server.example/",
		},
		{
			id: "mini",
			name: "Mini",
			self: false,
			ok: true,
			latencyMs: 12,
			lastOkAt: 1794978455294,
			dashboardUrl: "https://mini.example/",
		},
	];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const noFleet = noFleetEndpoint(url);
		if (noFleet) return noFleet;
		const body = String(url).endsWith("/machines")
			? { machines }
			: {
					sessions: [{ machine: "server" }, { machine: "mini" }, { machine: "mini", stale: true }],
					machines: [
						{ id: "server", ok: true },
						{ id: "mini", ok: true },
					],
					now: Date.now(),
				};
		return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch);
	setFleet(parseMachines({ machines }));
	selectMachine("mini");
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const rows = Array.from(h.container.querySelectorAll("tbody tr"));
	expect(rows).toHaveLength(2);
	const mini = rows.find(row => text(row).includes("Mini"));
	expect(mini?.getAttribute("data-selected")).toBe("true");
	expect(text(mini!)).toContain("Reachable");
	expect(text(mini!)).toContain("12 ms");
	expect(text(mini!)).toContain("1");
	// Node dashboards are only a "Managed machine" stub now: no links to them, picking a machine selects it here.
	expect(h.container.querySelector("a[href]")).toBeNull();
	expect(text(mini!)).toContain("Selected");
	const server = rows.find(row => text(row).includes("Server"));
	await click(server!.querySelector('button[aria-label="View Server"]'));
	expect(selection()).toBe("server");
	expect(text(h.container)).not.toContain("Pair this browser");
});

it("shows the session count as unknown, with a warning, when the session list refresh fails", async () => {
	clearQueryCache();
	const timers: (() => void)[] = [];
	vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, ms: number) => {
		if (ms === 15_000) timers.push(callback);
		return 1;
	}) as unknown as typeof setInterval);
	const machines = [{ id: "a", name: "A", self: true, ok: true }];
	let fail = false;
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const noFleet = noFleetEndpoint(url);
		if (noFleet) return noFleet;
		const body = String(url).endsWith("/machines")
			? { machines }
			: fail
				? { error: "session list offline" }
				: { sessions: [{ machine: "a" }, { machine: "a" }], machines: [{ id: "a", ok: true }], now: Date.now() };
		return new Response(JSON.stringify(body), {
			status: fail && !String(url).endsWith("/machines") ? 400 : 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch);
	setFleet(parseMachines({ machines }));
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const count = () => text(h.container.querySelector('td[data-kind="number"]')!);
	expect(count()).toBe("2");
	fail = true;
	await act(async () => timers.forEach(fn => fn()));
	await settle();
	// One failed refresh behind data on screen is not news.
	expect(count()).toBe("2");
	await act(async () => timers.forEach(fn => fn()));
	await settle();
	expect(count()).toContain("unknown");
	expect(count()).not.toContain("2");
	expect(text(h.container)).toContain("session counts are unknown");
	// The session list really polls every 15 s, so the retry claim is true here.
	expect(timers.length).toBeGreaterThan(0);
	expect(text(h.container)).toContain("Retrying every 15 seconds.");
});

it("says it is checking, not 0 of 0 reachable, until the machine list answers (D18)", async () => {
	clearQueryCache();
	vi.spyOn(globalThis, "fetch").mockImplementation((() => new Promise<Response>(() => {})) as typeof fetch);
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	expect(text(h.container)).toMatch(/Loading…|Checking each machine…/);
	expect(text(h.container)).not.toContain("0 of 0 reachable");
});

it("shows a machine in the hub's grace period as Last known, not Reachable", async () => {
	clearQueryCache();
	const machines = [
		{ id: "a", name: "A", self: true, ok: true, latencyMs: 0, lastOkAt: 1794978455294 },
		{ id: "b", name: "B", ok: true, stale: true, staleSince: 1794978455294, latencyMs: 300, lastOkAt: 1794978455294 },
	];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const noFleet = noFleetEndpoint(url);
		if (noFleet) return noFleet;
		const body = String(url).endsWith("/machines")
			? { machines }
			: {
					sessions: [],
					machines: [
						{ id: "a", ok: true },
						{ id: "b", ok: true },
					],
					now: Date.now(),
				};
		return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch);
	setFleet(parseMachines({ machines }));
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const b = Array.from(h.container.querySelectorAll("tbody tr")).find(row => text(row).includes("B"));
	expect(text(b!)).toContain("Last known");
	expect(text(b!)).not.toContain("Reachable");
	expect(b?.querySelector('[title^="last known as of"]')).not.toBeNull();
	expect(b?.querySelector('.std-unreachable[data-state="last-known"]')).not.toBeNull();
	expect(text(b!)).not.toContain("Unreachable");
	expect(text(h.container)).toContain("2 of 2 reachable (1 last known)");
});

it.each([
	[
		403,
		"forbidden",
		"Couldn't check the machines. This browser isn't allowed to read the machine list; pair it again.",
	],
	[
		502,
		"machine identity check failed",
		"Couldn't check the machines. The hub's identity check failed; it may be a different version until it's updated.",
	],
	[502, "bad answer", "Couldn't check the machines. The hub sent an unexpected answer."],
	[502, "no answer in time", "Couldn't check the machines. This hub didn't answer in time; it may be restarting."],
	[502, "machine unreachable", "Couldn't check the machines. This hub didn't answer; it may be restarting."],
	[500, "something odd", "Couldn't check the machines."],
] as const)(
	"words a failed machine list by its cause (%i %s), raw reason in the tooltip",
	async (status, reason, shown) => {
		clearQueryCache();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(JSON.stringify({ error: reason }), {
					status,
					headers: { "Content-Type": "application/json" },
				})) as typeof fetch,
		);
		const h = mount();
		await h.render(<MachinesRoute active />);
		await settle();
		const message = Array.from(h.container.querySelectorAll("[title]")).find(el =>
			text(el).startsWith("Couldn't check the machines."),
		);
		expect(text(message!)).toBe(shown);
		expect(message?.getAttribute("title")).toBe(reason);
		if (status !== 403 && !reason.includes("unreachable") && !reason.includes("in time"))
			expect(text(message!)).not.toContain("didn't answer");
	},
);

/** Track which setInterval timers are still live, by period, so one query's polling can be told apart. */
function trackIntervals() {
	const realSet = globalThis.setInterval;
	const realClear = globalThis.clearInterval;
	const active = new Map<unknown, number>();
	const callbacks = new Map<unknown, () => void>();
	vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, ms: number) => {
		const id = realSet(callback, ms);
		active.set(id, ms);
		callbacks.set(id, callback);
		return id;
	}) as unknown as typeof setInterval);
	vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: unknown) => {
		active.delete(id);
		callbacks.delete(id);
		return realClear(id as ReturnType<typeof setInterval>);
	}) as unknown as typeof clearInterval);
	return {
		count: (ms: number) => Array.from(active.values()).filter(v => v === ms).length,
		/** Run every live interval of this period once, as its timer would. */
		fire: (ms: number) => {
			for (const [id, period] of active) if (period === ms) callbacks.get(id)?.();
		},
	};
}

it("shows a disabled, checking Add machine without an error while the manifest is pending, then enables it on ok", async () => {
	clearQueryCache();
	const live = trackIntervals();
	let fleetBody: unknown = {
		manifest: { state: "pending" },
		applied: { generation: null },
		tailnet: { state: "ok", devices: [] },
	};
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const path = String(url);
		const body = path.endsWith("/api/hub/fleet")
			? fleetBody
			: path.endsWith("/api/hub/machines")
				? { machines: LIVE }
				: { sessions: [], machines: LIVE.map(m => ({ id: m.id, ok: true })), now: Date.now() };
		return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS });
	}) as typeof fetch);
	setFleet(parseMachines({ machines: LIVE }));
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const add = () => Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	expect(add().getAttribute("aria-disabled")).toBe("true");
	expect(add().getAttribute("title")).toBe("Checking the fleet manifest");
	expect(text(h.container)).not.toContain("Couldn't");
	expect(h.container.querySelector(".mc-stale-note")).toBeNull();
	// Only the fleet query polls fast; the machines and sessions queries stay on 15 s.
	expect(live.count(2_000)).toBe(1);
	const slowBefore = live.count(15_000);
	fleetBody = okFleet();
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 2_100));
	});
	await settle();
	expect(add().getAttribute("aria-disabled")).toBe("false");
	// The 2 s fleet poll is cleaned up and the fleet query is back on 15 s.
	expect(live.count(2_000)).toBe(0);
	expect(live.count(15_000)).toBe(slowBefore + 1);
});

it("treats a pending tailnet as loading: Add is disabled with no error, polls every 2 s, then enables", async () => {
	clearQueryCache();
	const live = trackIntervals();
	let fleetBody: unknown = {
		manifest: OK_MANIFEST,
		applied: { generation: 3 },
		tailnet: { state: "pending", devices: [] },
	};
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const path = String(url);
		const body = path.endsWith("/api/hub/fleet")
			? fleetBody
			: path.endsWith("/api/hub/machines")
				? { machines: LIVE }
				: { sessions: [], machines: LIVE.map(m => ({ id: m.id, ok: true })), now: Date.now() };
		return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS });
	}) as typeof fetch);
	setFleet(parseMachines({ machines: LIVE }));
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const add = () => Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	expect(add().getAttribute("aria-disabled")).toBe("true");
	expect(add().getAttribute("title")).toBe("Checking the tailnet");
	expect(text(h.container)).not.toContain("Couldn't read the tailnet");
	expect(h.container.querySelector(".mc-stale-note")).toBeNull();
	// Only the fleet query polls fast; the machines and sessions queries stay on 15 s.
	expect(live.count(2_000)).toBe(1);
	const slowBefore = live.count(15_000);
	fleetBody = okFleet();
	// Let the 2 s poll fire inside act so React state updates don't warn.
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 2_100));
	});
	await settle();
	expect(add().getAttribute("aria-disabled")).toBe("false");
	// The 2 s fleet poll is cleaned up and the fleet query is back on 15 s.
	expect(live.count(2_000)).toBe(0);
	expect(live.count(15_000)).toBe(slowBefore + 1);
});

async function mountPendingFleet(getBody: () => unknown) {
	clearQueryCache();
	vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
		const path = String(url);
		const body = path.endsWith("/api/hub/fleet")
			? await getBody()
			: path.endsWith("/api/hub/machines")
				? { machines: LIVE }
				: { sessions: [], machines: LIVE.map(m => ({ id: m.id, ok: true })), now: Date.now() };
		return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS });
	}) as typeof fetch);
	setFleet(parseMachines({ machines: LIVE }));
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	const add = () => Array.from(h.container.querySelectorAll("button")).find(b => text(b) === "Add machine")!;
	return { h, add };
}

const PENDING_FLEET = {
	manifest: { state: "pending" },
	applied: { generation: null },
	tailnet: { state: "ok", devices: [] },
};
const STILL_CHECKING = "Still checking the fleet… this is taking longer than usual.";

it("stops fast polling after 30 s of a never-resolving pending, falls back to 15 s with a visible note and a disabled Add", async () => {
	const live = trackIntervals();
	const realNow = Date.now.bind(Date);
	let skew = 0;
	const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
	const { h, add } = await mountPendingFleet(() => PENDING_FLEET);
	expect(live.count(2_000)).toBe(1);
	expect(text(h.container)).not.toContain(STILL_CHECKING);
	// 31 s pass since the first pending answer; the next fast poll still says pending.
	skew = 31_000;
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 2_100));
	});
	await settle();
	expect(text(h.container)).toContain(STILL_CHECKING);
	expect(live.count(2_000)).toBe(0);
	expect(add().getAttribute("aria-disabled")).toBe("true");
	expect(add().getAttribute("title")).toBe("Checking the fleet manifest");
	expect(text(h.container)).not.toContain("Couldn't");
	nowSpy.mockRestore();
});

it("ends fast polling and shows the unreadable notice when a pending manifest turns unreadable", async () => {
	const live = trackIntervals();
	let fleetBody: unknown = PENDING_FLEET;
	const { h, add } = await mountPendingFleet(() => fleetBody);
	expect(live.count(2_000)).toBe(1);
	fleetBody = {
		manifest: { state: "unreadable" },
		applied: { generation: null },
		tailnet: { state: "ok", devices: [] },
	};
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 2_100));
	});
	await settle();
	expect(text(h.container)).toContain("Couldn't read the fleet manifest");
	expect(text(h.container)).not.toContain(STILL_CHECKING);
	expect(live.count(2_000)).toBe(0);
	expect(add().getAttribute("aria-disabled")).toBe("true");
	expect(add().getAttribute("title")).toBe("The fleet manifest couldn't be read.");
});

it("ends fast polling when the 30 s deadline timer fires, even though the next fleet fetch never returns", async () => {
	const live = trackIntervals();
	const realSetTimeout = globalThis.setTimeout;
	const deadlines: (() => void)[] = [];
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
		if (typeof ms === "number" && ms > 29_000 && ms <= 30_000) {
			deadlines.push(callback);
			return 0 as unknown as ReturnType<typeof setTimeout>;
		}
		return realSetTimeout(callback, ms, ...rest);
	}) as unknown as typeof setTimeout);
	let fleetCalls = 0;
	const { h, add } = await mountPendingFleet(() => {
		fleetCalls++;
		// The first answer is pending; every later fleet fetch stalls forever.
		return fleetCalls === 1 ? PENDING_FLEET : new Promise(() => {});
	});
	expect(live.count(2_000)).toBe(1);
	expect(deadlines.length).toBe(1);
	expect(text(h.container)).not.toContain(STILL_CHECKING);
	// The next fast poll starts the stalled request, and it is still in flight when the deadline fires.
	await act(async () => {
		await new Promise(resolve => realSetTimeout(resolve, 2_100));
	});
	expect(fleetCalls).toBe(2);
	await act(async () => {
		deadlines[0]!();
	});
	await settle();
	expect(text(h.container)).toContain(STILL_CHECKING);
	expect(live.count(2_000)).toBe(0);
	expect(add().getAttribute("aria-disabled")).toBe("true");
	expect(text(h.container)).not.toContain("Couldn't");
});

it("abandons a stalled fleet request after its lifetime, ends fast polling, recovers on the next poll and ignores the stale completion", async () => {
	const live = trackIntervals();
	const realSetTimeout = globalThis.setTimeout;
	const lifetimes: (() => void)[] = [];
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
		if (ms === 10_000) {
			lifetimes.push(callback);
			return realSetTimeout(() => {}, 0, ...rest);
		}
		return realSetTimeout(callback, ms, ...rest);
	}) as unknown as typeof setTimeout);
	const stalled = Promise.withResolvers<unknown>();
	let fleetCalls = 0;
	const { h, add } = await mountPendingFleet(() => {
		fleetCalls++;
		if (fleetCalls === 1) return PENDING_FLEET;
		if (fleetCalls === 2) return stalled.promise;
		return okFleet();
	});
	expect(live.count(2_000)).toBe(1);
	// The fast poll starts a request that never answers.
	await act(async () => {
		await new Promise(resolve => realSetTimeout(resolve, 2_100));
	});
	expect(fleetCalls).toBe(2);
	// Its lifetime ends: the query reports a timeout, and fast polling stops.
	await act(async () => {
		lifetimes[lifetimes.length - 1]!();
	});
	await settle();
	expect(text(h.container)).toContain("Couldn't check the fleet manifest");
	expect(live.count(2_000)).toBe(0);
	expect(add().getAttribute("aria-disabled")).toBe("true");
	// The next regular poll is not blocked by the abandoned request and recovers.
	await act(async () => {
		live.fire(15_000);
	});
	await settle();
	expect(fleetCalls).toBe(3);
	expect(text(h.container)).not.toContain("Couldn't check the fleet manifest");
	expect(add().getAttribute("aria-disabled")).toBe("false");
	// The abandoned request finally answers (pending): it must change nothing.
	await act(async () => {
		stalled.resolve(PENDING_FLEET);
	});
	await settle();
	expect(add().getAttribute("aria-disabled")).toBe("false");
	expect(text(h.container)).not.toContain(STILL_CHECKING);
	expect(live.count(2_000)).toBe(0);
});

/** A fleet fetch that never answers; it records the signal the wrapper hands to the request. */
function stallFleetFetch() {
	const seen: AbortSignal[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(((_url: RequestInfo | URL, init?: RequestInit) => {
		if (init?.signal) seen.push(init.signal);
		return new Promise(() => {});
	}) as typeof fetch);
	return seen;
}

it("releases the lifetime timer and abort listener, and aborts the request, when the query aborts a stalled fleet request", async () => {
	const seen = stallFleetFetch();
	const clearSpy = vi.spyOn(globalThis, "clearTimeout");
	const outer = new AbortController();
	const removeSpy = vi.spyOn(outer.signal, "removeEventListener");
	const result = getHubFleetBounded(outer.signal);
	const rejected = result.then(
		() => "resolved",
		() => "rejected",
	);
	await Promise.resolve();
	expect(seen.length).toBe(1);
	expect(seen[0]!.aborted).toBe(false);
	const clearsBefore = clearSpy.mock.calls.length;
	outer.abort();
	expect(await rejected).toBe("rejected");
	expect(seen[0]!.aborted).toBe(true);
	expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBefore);
	expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("aborts the request and releases the abort listener when the lifetime timer fires, without waiting for the fetch", async () => {
	const seen = stallFleetFetch();
	const realSetTimeout = globalThis.setTimeout;
	const lifetimes: (() => void)[] = [];
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
		if (ms === 10_000) {
			lifetimes.push(callback);
			return 0 as unknown as ReturnType<typeof setTimeout>;
		}
		return realSetTimeout(callback, ms, ...rest);
	}) as unknown as typeof setTimeout);
	const outer = new AbortController();
	const removeSpy = vi.spyOn(outer.signal, "removeEventListener");
	const rejected = getHubFleetBounded(outer.signal).then(
		() => "resolved",
		(error: Error) => error.message,
	);
	await Promise.resolve();
	expect(lifetimes.length).toBe(1);
	lifetimes[0]!();
	expect(await rejected).toBe("The fleet request timed out");
	expect(seen[0]!.aborted).toBe(true);
	expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("aborts the in-flight fleet request when the page is unmounted", async () => {
	const seen = stallFleetFetch();
	clearQueryCache();
	const h = mount();
	await h.render(<MachinesRoute active />);
	await settle();
	expect(seen.length).toBeGreaterThan(0);
	const fleetSignals = seen.filter(s => !s.aborted);
	expect(fleetSignals.length).toBeGreaterThan(0);
	await unmount();
	expect(seen.every(s => s.aborted)).toBe(true);
});

it("ends fast polling after 15 pending answers even though 30 s haven't passed", async () => {
	const live = trackIntervals();
	let fleetCalls = 0;
	const { h } = await mountPendingFleet(() => {
		fleetCalls++;
		return { ...PENDING_FLEET, n: fleetCalls };
	});
	expect(live.count(2_000)).toBe(1);
	for (let i = 0; i < 20 && live.count(2_000) > 0; i++) {
		await act(async () => {
			live.fire(2_000);
		});
		await settle();
	}
	expect(fleetCalls).toBeLessThanOrEqual(16);
	expect(live.count(2_000)).toBe(0);
	expect(text(h.container)).toContain(STILL_CHECKING);
});

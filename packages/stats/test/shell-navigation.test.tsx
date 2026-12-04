import { afterEach, expect, test, vi } from "bun:test";
import { act } from "react";
import { Shell } from "../src/client/app/Shell";
import { parseMachines, resetFleetForTests, setFleet } from "../src/client/app/machine";
import { detectHub, resetHubForTests } from "../src/client/data/hub-presence";
import { clearQueryCache } from "../src/client/data/query-store";
import { NAV, type DashboardSection } from "../src/client/app/nav";
import { click, installGlobal, mount, settle, unmount } from "./helpers/memory-dom";

afterEach(async () => {
	await unmount();
	resetFleetForTests();
	resetHubForTests();
	clearQueryCache();
});

function setup(fleet: boolean) {
	const h = mount();
	const values = new Map<string, string>();
	installGlobal("localStorage", {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
	});
	Object.defineProperty(window, "scrollTo", { configurable: true, value: () => {} });
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) =>
		String(input) === "/api/hub/me"
			? Response.json({ owner: true })
			: new Response("error", { status: 500 })) as typeof fetch);
	setFleet(fleet ? parseMachines([{ id: "server", name: "Server", self: true }]) : null);
	return { h, values };
}

function shell(section: DashboardSection, onSectionChange: (section: DashboardSection) => void) {
	return (
		<Shell section={section} onSectionChange={onSectionChange} range="24h" onRangeChange={() => {}}>
			Content
		</Shell>
	);
}

async function press(key: string) {
	await act(async () => {
		const event = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "key", { value: key });
		window.dispatchEvent(event);
	});
}

for (const fleet of [false, true]) {
	test(`G shortcuts navigate every available page (fleet=${fleet})`, async () => {
		const { h } = setup(fleet);
		const navigate = vi.fn();
		await h.render(shell("overview", navigate));
		for (const item of NAV.flatMap(group => group.items)) {
			if (!item.hotkey) continue;
			navigate.mockClear();
			await press("g");
			await press(item.hotkey);
			if (item.fleetOnly && !fleet) expect(navigate).not.toHaveBeenCalled();
			else expect(navigate).toHaveBeenCalledWith(item.id);
		}
	});
}

test("the header supports narrow screens without hiding the machine label from readers", async () => {
	const { h } = setup(true);
	await h.render(shell("overview", () => {}));
	expect(h.container.querySelector("header.topbar")?.classList.contains("topbar-wrap-narrow")).toBe(true);
	expect(h.container.querySelector('button[aria-label="Machine"]')).not.toBeNull();
	expect(h.container.querySelector(".topbar-actions")?.classList.contains("topbar-actions-narrow")).toBe(true);
});

test("navigation labels keep their full title and may wrap instead of truncating (D23)", async () => {
	const { h } = setup(false);
	await h.render(shell("accounts", () => {}));
	const label = Array.from(h.container.querySelectorAll(".nav-row-label")).find(
		node => node.textContent === "Accounts & quota",
	) as HTMLElement;
	expect(label.getAttribute("title")).toBe("Accounts & quota");
	expect(label.getAttribute("style")).toBeNull();
});

test("Settings persists its disclosure state and expands for the current section", async () => {
	const { h, values } = setup(false);
	await h.render(shell("overview", () => {}));
	const button = h.container.querySelector(".nav-settings-toggle");
	expect(button?.getAttribute("aria-expanded")).toBe("false");
	await click(button);
	expect(values.get("omp.nav.settings")).toBe("open");
	await h.render(shell("overview", () => {}));
	expect(button?.getAttribute("aria-expanded")).toBe("true");
	await h.render(null);
	await h.render(shell("overview", () => {}));
	const restored = h.container.querySelector(".nav-settings-toggle");
	expect(restored?.getAttribute("aria-expanded")).toBe("true");
	await click(restored);
	expect(values.get("omp.nav.settings")).toBe("closed");
	await h.render(shell("relay", () => {}));
	expect(restored?.getAttribute("aria-expanded")).toBe("true");
});

test("machine selector opens on every page and Escape closes it", async () => {
	const { h } = setup(true);
	for (const section of ["overview", "machines"] as const) {
		await h.render(shell(section, () => {}));
		const button = h.container.querySelector('button[aria-label="Machine"]');
		expect(button).not.toBeNull();
		await click(button);
		expect(button?.getAttribute("aria-expanded")).toBe("true");
		const list = h.container.querySelector('[role="listbox"]');
		await act(async () => {
			const event = new Event("keydown", { bubbles: true });
			Object.defineProperty(event, "key", { value: "Escape" });
			list?.dispatchEvent(event);
		});
		expect(button?.getAttribute("aria-expanded")).toBe("false");
	}
});

test("hub-only groups and shortcuts follow hub presence", async () => {
	const { h } = setup(false);
	const navigate = vi.fn();
	await h.render(shell("overview", navigate));
	expect(h.container.textContent).toContain("Control");
	expect(h.container.textContent).toContain("Settings");
	vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
	await act(async () => {
		await detectHub();
	});
	expect(h.container.textContent).not.toContain("Control");
	expect(h.container.textContent).not.toContain("Settings");
	for (const heading of ["Usage", "Activity", "Insights"]) expect(h.container.textContent).toContain(heading);
	await press("g");
	await press("n");
	expect(navigate).not.toHaveBeenCalled();
});

test("control center availability follows hub reports", async () => {
	const { h } = setup(false);
	vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
		if (String(input).includes("/api/hub/reports")) return Response.json({ reports: [{ id: "delivery" }] });
		return new Response(null, { status: 404 });
	});
	await h.render(shell("overview", () => {}));
	await settle();
	expect(h.container.querySelector(".sidebar")?.textContent).toContain("Delivery analytics");
	expect(h.container.querySelector(".sidebar")?.textContent).not.toContain("AWS costs");
});

function mockPrefs(opts: { get: () => Response; post: (body: { pinned: string[] }) => Response }) {
	const posts: { body: { pinned: string[] }; headers: unknown }[] = [];
	const state = { ...opts };
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === "/api/hub/me") return Response.json({ owner: true });
		if (url === "/api/hub/me/prefs") {
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body));
				posts.push({ body, headers: init.headers });
				return state.post(body);
			}
			return state.get();
		}
		return new Response("error", { status: 500 });
	}) as typeof fetch);
	return { posts, state };
}

const okPost = (body: { pinned: string[] }) => Response.json({ pinned: body.pinned });
const livePins = () => Response.json({ pinned: ["live", "sessions"] });

function groupLabels(container: Element, heading: string): string[] {
	const group = Array.from(container.querySelectorAll(".nav-group")).find(node =>
		node.querySelector(".nav-heading")?.textContent?.startsWith(heading),
	);
	return Array.from(group?.querySelectorAll(".nav-row-label") ?? []).map(node => node.textContent ?? "");
}

test("pinned pages lead the sidebar in pin order", async () => {
	const { h } = setup(false);
	mockPrefs({ get: livePins, post: okPost });
	await h.render(shell("overview", () => {}));
	await settle();
	expect(h.container.querySelector(".nav-group .nav-heading")?.textContent).toBe("Pinned");
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions"]);
	expect(groupLabels(h.container, "Usage")).not.toContain("Live");
});

test("pinning and unpinning moves a page and saves to the hub", async () => {
	const { h } = setup(false);
	const { posts } = mockPrefs({ get: livePins, post: okPost });
	const navigate = vi.fn();
	await h.render(shell("accounts", navigate));
	await settle();
	await click(h.container.querySelector('button[aria-label="Pin Overview to top"]') as Element);
	await settle();
	expect(posts[0].body).toEqual({ pinned: ["live", "sessions", "overview"] });
	expect(JSON.stringify(posts[0].headers)).toContain("X-Omp-Hub");
	expect(groupLabels(h.container, "Pinned")).toContain("Overview");
	await click(h.container.querySelector('button[aria-label="Unpin Live"]') as Element);
	await settle();
	expect(posts[1].body).toEqual({ pinned: ["sessions", "overview"] });
	expect(groupLabels(h.container, "Usage")).toContain("Live");
	expect(navigate).not.toHaveBeenCalled();
});

test("a failed save puts the pins back and says so", async () => {
	const { h } = setup(false);
	mockPrefs({ get: livePins, post: () => Response.json({ error: "x" }, { status: 400 }) });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(h.container.querySelector('button[aria-label="Pin Overview to top"]') as Element);
	await settle();
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions"]);
	expect(h.container.querySelector(".sidebar")?.textContent).toContain("Couldn't save your pins. Try again.");
});

test("no pin buttons when the hub keeps no preferences", async () => {
	const { h } = setup(false);
	mockPrefs({ get: () => new Response(null, { status: 404 }), post: okPost });
	await h.render(shell("overview", () => {}));
	await settle();
	expect(h.container.querySelectorAll(".nav-pin").length).toBe(0);
	expect(h.container.querySelector(".sidebar")?.textContent).not.toContain("Pinned");
});

test("a failed save keeps earlier acknowledged pins", async () => {
	const { h } = setup(false);
	const { state } = mockPrefs({ get: livePins, post: okPost });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(h.container.querySelector('button[aria-label="Pin Overview to top"]') as Element);
	await settle();
	state.post = () => Response.json({ error: "x" }, { status: 400 });
	state.get = () => new Response("no", { status: 500 });
	await click(h.container.querySelector('button[aria-label="Unpin Live"]') as Element);
	await settle();
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions", "Overview"]);
	expect(h.container.querySelector(".sidebar")?.textContent).toContain("Couldn't save your pins. Try again.");
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => {
		resolve = r;
	});
	return { promise, resolve };
}

function pinButton(container: Element, label: string): HTMLElement {
	return container.querySelector(`button[aria-label="${label}"]`) as HTMLElement;
}

/** Keyboard activation: the pin button has focus when it is pressed. */
async function press_pin(container: Element, label: string) {
	const button = pinButton(container, label);
	button.focus();
	await click(button);
}

test("keyboard focus follows the pin button after pin, unpin and a failed save", async () => {
	const { h } = setup(false);
	const { state } = mockPrefs({ get: livePins, post: okPost });
	await h.render(shell("accounts", () => {}));
	await settle();
	await press_pin(h.container, "Pin Overview to top");
	await settle();
	expect(document.activeElement).toBe(pinButton(h.container, "Unpin Overview"));
	await press_pin(h.container, "Unpin Overview");
	await settle();
	expect(document.activeElement).toBe(pinButton(h.container, "Pin Overview to top"));
	state.post = () => Response.json({ error: "x" }, { status: 400 });
	await press_pin(h.container, "Pin Overview to top");
	await settle();
	expect(h.container.querySelector(".sidebar")?.textContent).toContain("Couldn't save your pins. Try again.");
	expect(document.activeElement).toBe(pinButton(h.container, "Pin Overview to top"));
});

test("focus is not pulled back to an old pin by a later revalidation", async () => {
	const { h } = setup(false);
	const { state } = mockPrefs({ get: livePins, post: bad });
	await h.render(shell("accounts", () => {}));
	await settle();
	const refetch = deferred<Response>();
	state.get = () => refetch.promise as unknown as Response;
	await press_pin(h.container, "Pin Overview to top");
	await settle();
	expect(document.activeElement).toBe(pinButton(h.container, "Pin Overview to top"));
	(document.activeElement as HTMLElement).blur();
	refetch.resolve(Response.json({ pinned: ["live", "sessions", "costs"] }));
	await settle();
	expect(groupLabels(h.container, "Pinned")).toContain("Costs");
	expect(document.activeElement).not.toBe(pinButton(h.container, "Unpin Costs"));
	expect(document.activeElement).not.toBe(pinButton(h.container, "Pin Overview to top"));
});

test("focus the user moved while a save is pending stays where they put it", async () => {
	const { h } = setup(false);
	const g = gatedPosts();
	mockPrefs({ get: livePins, post: g.post });
	await h.render(shell("accounts", () => {}));
	await settle();
	await press_pin(h.container, "Pin Overview to top");
	await settle();
	const row = Array.from(h.container.querySelectorAll(".nav-row")).find(
		node => node.querySelector(".nav-row-label")?.textContent === "Models",
	) as HTMLElement;
	row.focus();
	g.gates[0].resolve(okPost({ pinned: g.bodies[0] }));
	await settle();
	expect(document.activeElement).toBe(row);
});

test("unpinning a Settings page into a collapsed Settings group focuses the Settings toggle", async () => {
	const { h, values } = setup(false);
	values.set("omp.nav.settings", "closed");
	mockPrefs({ get: () => Response.json({ pinned: ["relay"] }), post: okPost });
	await h.render(shell("overview", () => {}));
	await settle();
	await press_pin(h.container, "Unpin Relay");
	await settle();
	expect(h.container.querySelector(".nav-settings-toggle")?.getAttribute("aria-expanded")).toBe("false");
	expect(document.activeElement).toBe(h.container.querySelector(".nav-settings-toggle"));
});

test("focus does not jump to Settings when the moved row is hidden for another reason", async () => {
	const { h, values } = setup(true);
	values.set("omp.nav.settings", "closed");
	const g = gatedPosts();
	mockPrefs({ get: () => Response.json({ pinned: ["machines"] }), post: g.post });
	await h.render(shell("overview", () => {}));
	await settle();
	await press_pin(h.container, "Unpin Machines");
	// The row moved into the collapsed Settings group and focus rightly went to its toggle; then focus is lost
	// and the page stops being visible (fleet gone) before the save settles.
	expect(document.activeElement).toBe(h.container.querySelector(".nav-settings-toggle"));
	(document.activeElement as HTMLElement).blur();
	await act(async () => {
		setFleet(null);
	});
	g.gates[0].resolve(okPost({ pinned: g.bodies[0] }));
	await settle();
	expect(document.activeElement).not.toBe(h.container.querySelector(".nav-settings-toggle"));
});

test("a pinned Settings page does not open Settings before the pins arrive", async () => {
	const { h, values } = setup(false);
	values.set("omp.nav.settings", "closed");
	const gate = deferred<Response>();
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url === "/api/hub/me") return Response.json({ owner: true });
		if (url === "/api/hub/me/prefs") return gate.promise;
		return new Response("error", { status: 500 });
	}) as typeof fetch);
	await h.render(shell("settings", () => {}));
	await settle();
	gate.resolve(Response.json({ pinned: ["settings"] }));
	await settle();
	expect(groupLabels(h.container, "Pinned")).toContain("People & settings");
	expect(h.container.querySelector(".nav-settings-toggle")?.getAttribute("aria-expanded")).toBe("false");
});

test("opening an unpinned Settings page opens the Settings group", async () => {
	const { h, values } = setup(false);
	values.set("omp.nav.settings", "closed");
	mockPrefs({ get: () => Response.json({ pinned: [] }), post: okPost });
	await h.render(shell("settings", () => {}));
	await settle();
	expect(h.container.querySelector(".nav-settings-toggle")?.getAttribute("aria-expanded")).toBe("true");
});

function gatedPosts() {
	const gates: ReturnType<typeof deferred<Response>>[] = [];
	const bodies: string[][] = [];
	const post = (body: { pinned: string[] }) => {
		bodies.push(body.pinned);
		const gate = deferred<Response>();
		gates.push(gate);
		return gate.promise as unknown as Response;
	};
	return { gates, bodies, post };
}
const bad = () => Response.json({ error: "x" }, { status: 400 });

test("a second click shows at once but is saved only after the first save settles", async () => {
	const { h } = setup(false);
	const g = gatedPosts();
	mockPrefs({ get: livePins, post: g.post });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(pinButton(h.container, "Pin Overview to top"));
	await click(pinButton(h.container, "Pin Costs to top"));
	await settle();
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions", "Overview", "Costs"]);
	expect(g.bodies).toEqual([["live", "sessions", "overview"]]);
	g.gates[0].resolve(okPost({ pinned: g.bodies[0] }));
	await settle();
	expect(g.bodies[1]).toEqual(["live", "sessions", "overview", "costs"]);
});

test("a failed first save does not roll back a newer pending list", async () => {
	const { h } = setup(false);
	const g = gatedPosts();
	mockPrefs({ get: livePins, post: g.post });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(pinButton(h.container, "Pin Overview to top"));
	await click(pinButton(h.container, "Pin Costs to top"));
	g.gates[0].resolve(bad());
	await settle();
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions", "Overview", "Costs"]);
	expect(h.container.querySelector(".sidebar")?.textContent).not.toContain("Couldn't save your pins");
});

test("an earlier save succeeds and the latest fails: the acknowledged list returns", async () => {
	const { h } = setup(false);
	const g = gatedPosts();
	mockPrefs({ get: livePins, post: g.post });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(pinButton(h.container, "Pin Overview to top"));
	await click(pinButton(h.container, "Pin Costs to top"));
	g.gates[0].resolve(okPost({ pinned: g.bodies[0] }));
	await settle();
	g.gates[1].resolve(bad());
	await settle();
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions", "Overview"]);
	expect(h.container.querySelector(".sidebar")?.textContent).toContain("Couldn't save your pins. Try again.");
});

test("after a rejected save the next click still saves", async () => {
	const { h } = setup(false);
	const { state, posts } = mockPrefs({ get: livePins, post: bad });
	await h.render(shell("accounts", () => {}));
	await settle();
	await click(pinButton(h.container, "Pin Overview to top"));
	await settle();
	state.post = okPost;
	await click(pinButton(h.container, "Pin Costs to top"));
	await settle();
	expect(posts.at(-1)?.body).toEqual({ pinned: ["live", "sessions", "costs"] });
	expect(groupLabels(h.container, "Pinned")).toEqual(["Live", "Sessions", "Costs"]);
});

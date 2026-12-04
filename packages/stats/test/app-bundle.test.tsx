import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { act } from "react";
import App from "../src/client/App";
import { RouteBoundary } from "../src/client/app/RouteBoundary";
import { resetFleetForTests } from "../src/client/app/machine";
import { resetHubForTests } from "../src/client/data/hub-presence";
import { resetPairingForTests } from "../src/client/data/pairing";
import { clearQueryCache } from "../src/client/data/query-store";
import { installGlobal, mount, settle, text, unmount } from "./helpers/memory-dom";

// Module state other tests leave behind (a 401 marks the browser unpaired for good) must not decide what App shows.
beforeEach(() => {
	resetPairingForTests();
	resetFleetForTests();
	resetHubForTests();
	clearQueryCache();
});

afterEach(async () => {
	await unmount();
	resetPairingForTests();
	resetFleetForTests();
	resetHubForTests();
	clearQueryCache();
});

/** A browser at `hash`, with the hub's answers a single-machine owner hub gives. `machines` and `version` hold those answers back. */
function openApp(hash: string, gates: { machines?: Promise<void>; version?: Promise<void> } = {}): { urls: string[] } {
	const location = { hash, pathname: "/", search: "" };
	installGlobal("location", location);
	Object.defineProperty(window, "location", { configurable: true, value: location });
	installGlobal("history", { replaceState: () => {}, pushState: () => {} });
	installGlobal(
		"EventSource",
		class {
			set onmessage(_listener: unknown) {}
			close() {}
		},
	);
	const urls: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
		const url = new URL(String(input), "http://hub.test").pathname;
		urls.push(url);
		if (url === "/api/hub/machines") {
			await gates.machines;
			return new Response("not found", { status: 404 });
		}
		if (url === "/api/hub/me") return Response.json({ owner: true });
		if (url === "/api/hub/version") {
			await gates.version;
			return Response.json({ hub: { commit: null, dirty: false, startedAt: 0 }, ui: null });
		}
		if (url === "/api/hub/sessions") return Response.json({ sessions: [] });
		if (url === "/api/hub/devices")
			return Response.json({ devices: [], scope: "tailnet", autoPair: false, canLink: false });
		return Response.json({});
	});
	return { urls };
}

describe("dashboard start-up requests", () => {
	it("asks who this is with the machine list, and for sessions as soon as the list answers", async () => {
		const machines = Promise.withResolvers<void>();
		const version = Promise.withResolvers<void>();
		const view = mount();
		const { urls } = openApp("#/sessions?range=24h", { machines: machines.promise, version: version.promise });
		await view.render(<App />);
		await settle();
		// Held machine list: who-you-are is already on its way; the sessions list waits for the machine answer.
		expect(urls).toContain("/api/hub/machines");
		expect(urls).toContain("/api/hub/me");
		expect(urls).not.toContain("/api/hub/sessions");

		// The machine list answers while the hub-presence check is still out: sessions must not wait for it.
		await act(async () => machines.resolve());
		await settle();
		expect(urls).toContain("/api/hub/sessions");
		await act(async () => version.resolve());
		await settle();
		const first = (path: string) => urls.indexOf(path);
		expect(first("/api/hub/machines")).toBeLessThan(first("/api/hub/sessions"));
		expect(first("/api/hub/me")).toBeLessThan(first("/api/hub/sessions"));
		// The page's own queries joined those requests instead of repeating them.
		expect(urls.filter(url => url === "/api/hub/me")).toHaveLength(1);
		expect(urls.filter(url => url === "/api/hub/sessions")).toHaveLength(1);
	});
});

describe("lazy pages", () => {
	it("renders a page that is loaded on first visit", async () => {
		const view = mount();
		openApp("#/devices?range=24h");
		await view.render(<App />);
		// The page's code downloads first, then it renders its own header.
		for (let i = 0; i < 20 && !text(view.container).includes("Browsers paired"); i++) await settle(25);
		expect(text(view.container)).toContain("Browsers paired");
		expect(text(view.container)).not.toContain("Loading…");
	});

	it("tells a tab that cannot load a page to reload instead of going blank", async () => {
		const reload = vi.fn();
		installGlobal("location", { reload });
		vi.spyOn(console, "error").mockImplementation(() => {});
		function Broken(): never {
			throw new Error("Failed to fetch dynamically imported module: /chunk-gone1234.js");
		}
		const view = mount();
		await view.render(
			<RouteBoundary>
				<Broken />
			</RouteBoundary>,
		);
		const content = text(view.container);
		expect(content).toContain("This page could not be loaded");
		expect(content).toContain("Reload");
	});
});

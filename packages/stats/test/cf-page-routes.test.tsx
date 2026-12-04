import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import App from "../src/client/App";
import { resetFleetForTests } from "../src/client/app/machine";
import { resetHubForTests } from "../src/client/data/hub-presence";
import { resetPairingForTests } from "../src/client/data/pairing";
import { clearQueryCache } from "../src/client/data/query-store";
import { installCfHub, INBOX_ITEM } from "./helpers/cf-hub";
import { byText, click, installGlobal, mount, settle, unmount } from "./helpers/memory-dom";

/**
 * Plan B6 step 2b. What the app shell, the Sessions page with a drawer open on Summary, and the Inbox page request when
 * they load, as "METHOD path" with every `/m/<machine>` prefix kept. The hub's own test (`omp_hub/test_cf_route_map.py`)
 * maps each path to a route name with `authz.find_route` and checks it against `CF_ROUTES`; keep PAGE_LOAD_REQUESTS
 * here and `PAGE_LOAD_REQUESTS` there identical (this test fails when the pages start asking for something else).
 */
const PAGE_LOAD_REQUESTS: string[] = [
	"GET /api/close",
	"GET /api/hub/crew-attention",
	"GET /api/hub/held",
	"GET /api/hub/inbox",
	"GET /api/hub/machines",
	"GET /api/hub/me",
	"GET /api/hub/me/prefs",
	"GET /api/hub/reports",
	"GET /api/hub/sessions",
	"GET /api/hub/stats-versions",
	"GET /api/hub/version",
	"GET /m/macbook/api/hub/sessions/sess-mac/ask",
	"GET /m/macbook/api/hub/sessions/sess-mac/brief",
	"GET /m/macbook/api/hub/sessions/sess-mac/session-info",
	"GET /m/macbook/api/hub/version",
	"GET /m/server/api/hub/sessions/sess-ask/ask",
	"GET /m/server/api/hub/sessions/sess-ask/brief",
	"GET /m/server/api/hub/sessions/sess-ask/session-info",
	"GET /m/server/api/hub/sessions/sess-plan/ask",
	"GET /m/server/api/hub/sessions/sess-plan/brief",
	"GET /m/server/api/hub/sessions/sess-plan/plan-review",
	"GET /m/server/api/hub/sessions/sess-plan/session-info",
	"GET /m/server/api/hub/version",
];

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
	vi.restoreAllMocks();
});

function at(hash: string) {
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
	(globalThis.window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	});
}

async function load(hash: string, inbox: unknown[] = [], tabs: string[] = []): Promise<string[]> {
	const view = mount();
	const { requests } = installCfHub({ inbox });
	at(hash);
	await view.render(<App />);
	await settle(80);
	for (const tab of tabs) {
		await click(byText(hash.startsWith("#/inbox") ? view.container : view.body, '[role="tab"]', tab));
		await settle(40);
	}
	return [...new Set(requests)].sort();
}

describe("page-load requests", () => {
	it("records what the pages ask the hub for", async () => {
		const seen = new Set<string>();
		const questionItem = INBOX_ITEM();
		const planItem = INBOX_ITEM({ id: "i2", kind: "plan", kindLabel: "Plan to approve", session: "sess-plan" });
		const macItem = INBOX_ITEM({ id: "i3", machine: "macbook", machineName: "Ada MacBook", session: "sess-mac" });
		for (const [hash, inbox, tabs] of [
			["#/sessions", [], []],
			["#/sessions/sess-ask", [], ["Controls"]],
			["#/sessions/sess-plan", [], ["Plan to approve", "Controls"]],
			["#/sessions/sess-mac?m=macbook", [], []],
			["#/inbox", [questionItem, planItem, macItem], ["Inbox items"]],
		] as const) {
			for (const request of await load(hash, [...inbox], [...tabs])) seen.add(request);
			await unmount();
			resetFleetForTests();
			resetHubForTests();
			clearQueryCache();
		}
		if (process.env.CF_RECORD)
			await Bun.write(process.env.CF_RECORD, `${JSON.stringify([...seen].sort(), null, "\t")}\n`);
		expect([...seen].sort()).toEqual(PAGE_LOAD_REQUESTS);
	});
});

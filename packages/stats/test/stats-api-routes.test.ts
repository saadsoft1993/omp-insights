import { describe, expect, it } from "bun:test";

/**
 * Plan B6 (security finding F4). The hub's Cloudflare list allows `stats-get`: every GET under `/api/` that is not
 * `/api/hub/`, which the hub forwards to this server. So a new route here becomes reachable through Cloudflare without
 * anyone choosing it. This test names the routes that exist; adding one fails it until the list below is updated, and
 * whoever updates it decides whether it may be served through Cloudflare (`omp_hub/authz.py` `CF_ROUTES["stats-get"]`).
 */
const KNOWN = [
	"/api/close",
	"/api/events",
	"/api/frustration/cancel",
	"/api/frustration/estimate",
	"/api/frustration/judge",
	"/api/ingest",
	"/api/request/",
	"/api/session/brief",
	"/api/session/entry",
	"/api/session/subagents",
	"/api/session/trace",
	"/api/session/trace-track",
	"/api/sessions",
	"/api/stats",
	"/api/stats/accounts",
	"/api/stats/accounts/flow",
	"/api/stats/costs",
	"/api/stats/errors",
	"/api/stats/folders",
	"/api/stats/frustration",
	"/api/stats/gain",
	"/api/stats/live",
	"/api/stats/model-dashboard",
	"/api/stats/models",
	"/api/stats/overview",
	"/api/stats/provider-windows",
	"/api/stats/providers",
	"/api/stats/recent",
	"/api/stats/spotlight",
	"/api/stats/spotlight/session",
	"/api/stats/timeseries",
	"/api/stats/tools",
	"/api/status",
	"/api/sync",
];

describe("the stats server's API routes", () => {
	it("are the ones the hub's stats-get entry was reviewed against", async () => {
		const source = await Bun.file(new URL("../src/server.ts", import.meta.url)).text();
		const found = new Set<string>();
		for (const m of source.matchAll(/(?:path ===|path\.startsWith\() ?"(\/api\/[^"]*)"/g))
			if (m[1] !== "/api/") found.add(m[1]); // "/api/" alone is the dispatcher's catch-all
		expect([...found].sort()).toEqual([...KNOWN].sort());
	});
});

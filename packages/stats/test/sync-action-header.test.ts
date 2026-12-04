import { afterEach, describe, expect, it } from "bun:test";
import { type StatsServerHandle, startServer } from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-sync-action-");

let server: StatsServerHandle | undefined;
afterEach(() => {
	server?.stop();
	server = undefined;
});

async function postSync(headers: Record<string, string>): Promise<number> {
	if (!server) throw new Error("server not started");
	const response = await fetch(`http://127.0.0.1:${server.port}/api/sync`, { method: "POST", headers });
	await response.body?.cancel();
	return response.status;
}

describe("POST /api/sync action header", () => {
	it("refuses a sync without X-Omp-Stats-Action and accepts one with it", async () => {
		server = await startServer(0);
		expect(await postSync({})).toBe(403);
		expect(await postSync({ "X-Omp-Stats-Action": "0" })).toBe(403);
		expect(await postSync({ "X-Omp-Stats-Action": "1" })).toBe(202);
	});
});

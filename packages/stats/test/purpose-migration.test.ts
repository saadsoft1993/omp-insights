import { describe, expect, it } from "bun:test";
import { closeDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getUsageAttribution, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { Database } from "bun:sqlite";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-purpose-migration-");

const HOUR = 60 * 60 * 1000;
const BASE = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;

function housekeeping(entryId: string, purpose: string | null): MessageStats {
	return {
		sessionFile: `/gone/${entryId}.jsonl`, // transcript no longer on disk: a re-parse cannot repair it
		entryId,
		folder: "/work/a",
		model: "model-x",
		provider: "prov",
		api: "openai-responses",
		timestamp: BASE + 60_000,
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 60,
			cacheWrite: 0,
			totalTokens: 200,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
		agentType: "main",
		usagePurpose: purpose,
		purpose,
	};
}

describe("purpose column migration from the fork schema", () => {
	it("copies usage_purpose into purpose once, so housekeeping rows with no transcript stay side-channel", async () => {
		await initDb();
		insertMessageStats([housekeeping("h", "title"), housekeeping("t", null)]);
		await refreshRollups();
		closeDb();

		// The fork's schema: `usage_purpose` only, no `purpose`; rollup stamped with the fork's version.
		const fork = new Database(getStatsDbPath());
		fork.run("ALTER TABLE messages DROP COLUMN purpose");
		fork.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('rollup_version', '3')").run();
		fork.close();

		await initDb();
		await refreshRollups();
		const rows = (await initDb())
			.query("SELECT entry_id AS entry, purpose, usage_purpose AS usage FROM messages ORDER BY entry_id")
			.all();
		expect(rows).toEqual([
			{ entry: "h", purpose: "title", usage: "title" },
			{ entry: "t", purpose: null, usage: null },
		]);
		const attribution = getUsageAttribution(null);
		expect(attribution.bySideChannel.map(x => ({ category: x.category, requests: x.totalRequests }))).toEqual([
			{ category: "title", requests: 1 },
		]);
		expect(attribution.byAgentType.reduce((sum, x) => sum + x.totalRequests, 0)).toBe(1);
	});

	it("does not overwrite a purpose on a later start", async () => {
		await initDb();
		insertMessageStats([housekeeping("h", "title")]);
		(await initDb()).run("UPDATE messages SET purpose = 'edited' WHERE entry_id = 'h'");
		closeDb();
		await initDb();
		const row = (await initDb()).query("SELECT purpose FROM messages WHERE entry_id = 'h'").get();
		expect(row).toEqual({ purpose: "edited" });
	});
});

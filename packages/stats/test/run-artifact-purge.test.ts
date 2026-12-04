/** Startup cleanup of rows an older build ingested from `changes.jsonl`. */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { closeDb, initDb, insertMessageStats, setFileOffset } from "@oh-my-pi/omp-stats/db";
import { refreshRollupBatch } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-artifact-purge-");

function msg(sessionFile: string, entryId: string, total: number): MessageStats {
	return {
		sessionFile,
		entryId,
		folder: "/tmp/p",
		model: "m",
		provider: "p",
		api: "a",
		timestamp: 1_700_000_000_000,
		duration: 1,
		ttft: 1,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: total,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: total,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		agentType: "subagent",
	};
}

describe("purgeRunArtifactRows", () => {
	it("removes only run-artifact rows at startup, recomputes rollups, and is idempotent", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--p--", "1700000000000_x");
		const phantom = path.join(dir, "changes.jsonl");
		const real = path.join(dir, "Scout1.jsonl");
		const db = await initDb();
		insertMessageStats([msg(phantom, "e1", 1000), msg(real, "e2", 7)]);
		setFileOffset(phantom, 10, 1);
		setFileOffset(real, 10, 1);
		while (refreshRollupBatch(1000) > 0) {}
		const rollupTotal = () =>
			(db.query("SELECT COALESCE(SUM(total_tokens),0) AS t FROM message_rollup").get() as { t: number }).t;
		expect(rollupTotal()).toBe(1007);
		closeDb();

		for (let pass = 0; pass < 2; pass++) {
			const again = await initDb();
			while (refreshRollupBatch(1000) > 0) {}
			const files = (table: string) =>
				again
					.query(`SELECT DISTINCT session_file AS f FROM ${table}`)
					.all()
					.map(r => (r as { f: string }).f);
			expect(files("messages")).toEqual([real]);
			expect(files("file_offsets")).toEqual([real]);
			expect(files("session_rollup")).toEqual([real]);
			expect((again.query("SELECT SUM(total_tokens) AS t FROM message_rollup").get() as { t: number }).t).toBe(7);
			closeDb();
		}
	});
});

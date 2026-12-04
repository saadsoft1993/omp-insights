import { describe, expect, it } from "bun:test";
import { closeDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getStatsByCredential, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { Database } from "bun:sqlite";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-rollup-fork-v4-");

const HOUR = 60 * 60 * 1000;
const BASE = Math.floor(Date.now() / HOUR) * HOUR - 5 * HOUR;

// message_rollup exactly as the published fork built it at rollup version "4": credential-aware, no aiu_nano.
const FORK_V4_MESSAGE_ROLLUP = `
	CREATE TABLE message_rollup (
		bucket INTEGER NOT NULL,
		model TEXT NOT NULL,
		provider TEXT NOT NULL,
		folder TEXT NOT NULL,
		agent_type TEXT NOT NULL,
		credential_id INTEGER,
		purpose TEXT,
		api TEXT NOT NULL,
		requests INTEGER NOT NULL,
		failed INTEGER NOT NULL,
		input_tokens INTEGER NOT NULL,
		output_tokens INTEGER NOT NULL,
		cache_read_tokens INTEGER NOT NULL,
		cache_write_tokens INTEGER NOT NULL,
		total_tokens INTEGER NOT NULL,
		premium_requests REAL NOT NULL,
		cost_total REAL NOT NULL,
		cost_input REAL NOT NULL,
		cost_output REAL NOT NULL,
		cost_cache_read REAL NOT NULL,
		cost_cache_write REAL NOT NULL,
		unpriced INTEGER NOT NULL,
		cached_prompt_cost REAL NOT NULL,
		no_cache_input_cost REAL NOT NULL,
		duration_sum REAL NOT NULL,
		duration_n INTEGER NOT NULL,
		ttft_sum REAL NOT NULL,
		ttft_n INTEGER NOT NULL,
		tps_sum REAL NOT NULL,
		tps_n INTEGER NOT NULL,
		first_ts INTEGER NOT NULL,
		last_ts INTEGER NOT NULL
	);
	CREATE INDEX idx_message_rollup_bucket ON message_rollup(bucket);`;

function message(entryId: string, timestamp: number, credentialId: number): MessageStats {
	return {
		sessionFile: `/tmp/${entryId}.jsonl`,
		entryId,
		folder: "/work/a",
		model: "model-x",
		provider: "prov",
		api: "openai-responses",
		timestamp,
		duration: 2000,
		ttft: 300,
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
		credentialId,
	};
}

// Every lineage that existed before the namespaced version must rebuild: this fork's own "3" (MacBook dashboard),
// the bare "4" (published fork, before upstream's own "4" with aiu_nano) and the publisher's "4+insights.1".
describe("rollup upgrade from a fork rollup version", () => {
	for (const stamp of ["3", "4", "4+insights.1"]) {
		it(`rebuilds message_rollup stamped "${stamp}" with aiu_nano and keeps totals and account attribution`, async () => {
			await initDb();
			insertMessageStats([
				message("a", BASE + 10 * 60_000, 1),
				message("b", BASE + 20 * 60_000, 1),
				message("c", BASE + HOUR + 5 * 60_000, 2),
			]);
			await refreshRollups();
			closeDb();

			// Put the database back into the fork's pre-merge state: its v4 table without aiu_nano, stamped with the old version.
			const database = new Database(getStatsDbPath());
			database.run("DROP TABLE message_rollup");
			database.run(FORK_V4_MESSAGE_ROLLUP);
			database
				.query(
					`INSERT INTO message_rollup (bucket, model, provider, folder, agent_type, credential_id, api, requests, failed,
				 input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests, cost_total,
				 cost_input, cost_output, cost_cache_read, cost_cache_write, unpriced, cached_prompt_cost, no_cache_input_cost,
				 duration_sum, duration_n, ttft_sum, ttft_n, tps_sum, tps_n, first_ts, last_ts)
				 VALUES (?, 'model-x', 'prov', '/work/a', 'main', 1, 'openai-responses', 1, 0, 100, 40, 60, 0, 200, 0, 0.031,
				 0.01, 0.02, 0.001, 0, 0, 0, 0, 2000, 1, 300, 1, 0, 0, ?, ?)`,
				)
				.run(BASE, BASE + 10 * 60_000, BASE + 10 * 60_000);
			database.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('rollup_version', ?)").run(stamp);
			database.close();

			await initDb();
			await refreshRollups();

			const columns = (await initDb()).query("PRAGMA table_info(message_rollup)").all() as { name: string }[];
			expect(columns.map(c => c.name)).toContain("aiu_nano");
			expect(getOverallStats(null).totalRequests).toBe(3);
			expect(getOverallStats(null).totalInputTokens).toBe(300);
			expect(getOverallStats(null).totalAiuNano).toBeNull();
			const byCredential = getStatsByCredential(null)
				.map(c => ({ id: c.credentialId, requests: c.requests, tokens: c.totalTokens }))
				.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
			expect(byCredential).toEqual([
				{ id: 1, requests: 2, tokens: 400 },
				{ id: 2, requests: 1, tokens: 200 },
			]);
		});
	}
});

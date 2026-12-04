import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getTotalMessageCount, syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { initDb } from "@oh-my-pi/omp-stats/db";
import { StatsLive, statsLive } from "@oh-my-pi/omp-stats/live";
import { startServer } from "@oh-my-pi/omp-stats/server";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";
import { writeTranscript } from "./helpers/transcripts";

installStatsTestIsolation("@pi-stats-ingest-bg-");

// Never read a real hub's settings file.
const savedStateDir = process.env.OMP_HUB_STATE_DIR;
beforeEach(() => {
	process.env.OMP_HUB_STATE_DIR = path.join(os.tmpdir(), "stats-ingest-no-hub-state");
});
afterEach(() => {
	if (savedStateDir === undefined) delete process.env.OMP_HUB_STATE_DIR;
	else process.env.OMP_HUB_STATE_DIR = savedStateDir;
});

const ID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

async function waitFor(check: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(50);
	}
	throw new Error("condition not met in time");
}

describe("background ingest", () => {
	it("ingest starts with no event-stream client", async () => {
		const file = path.join(getSessionsDir(), "--runs--", `2026-11-26T10-00-00-000Z_${ID_A}.jsonl`);
		await writeTranscript(file, { id: ID_A, requests: 2 });
		// Never opens /api/events: nothing but the server bind may start ingest.
		const server = await startServer(0, "127.0.0.1");
		try {
			expect(statsLive().ingestStatus().running).toBe(true);
			await waitFor(async () => (await getTotalMessageCount()) === 2);
		} finally {
			server.stop();
		}
		expect(statsLive().ingestStatus().running).toBe(false);
	});

	it("background scan picks up files the watcher missed", async () => {
		const first = path.join(getSessionsDir(), "--runs--", `2026-11-26T10-00-00-000Z_${ID_A}.jsonl`);
		await writeTranscript(first, { id: ID_A });
		await syncAllSessions();
		await initDb();
		expect(await getTotalMessageCount()).toBe(1);

		// A live that was never started has no watcher at all, the same as a watcher that delivers no events.
		const live = new StatsLive();
		const second = path.join(getSessionsDir(), "--runs--", `2026-11-26T10-05-00-000Z_${ID_B}.jsonl`);
		await writeTranscript(second, { id: ID_B, requests: 3 });
		expect(live.ingestStatus().lastScanAt).toBeNull();

		await live.scanRecent();

		expect(await getTotalMessageCount()).toBe(4);
		expect(live.ingestStatus().lastScanAt).not.toBeNull();
	});

	it("a changed scan interval re-arms the waiting timer, and the timer alone ingests", async () => {
		const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "stats-ingest-rearm-"));
		process.env.OMP_HUB_STATE_DIR = stateDir;
		const settings = path.join(stateDir, "ingest-settings.json");
		fs.writeFileSync(settings, '{"scanIntervalS":3600}');
		const first = path.join(getSessionsDir(), "--runs--", `2026-11-26T10-00-00-000Z_${ID_A}.jsonl`);
		await writeTranscript(first, { id: ID_A });
		await initDb();
		// No sessions watcher: only the scan timer can pick up what is written after the first sync.
		// One setting second is 10 ms here, so the 10 s minimum fires after 100 ms.
		const live = new StatsLive({ watcher: false, intervalUnitMs: 10, settingsPollMs: 20 });
		live.start();
		try {
			await waitFor(async () => (await getTotalMessageCount()) === 1);
			await waitFor(() => live.status().sync.lastSyncedAt !== null);

			const second = path.join(getSessionsDir(), "--runs--", `2026-11-26T10-05-00-000Z_${ID_B}.jsonl`);
			await writeTranscript(second, { id: ID_B, requests: 3 });
			// 3600 s is 36 s of timer: nothing may ingest it yet.
			await Bun.sleep(400);
			expect(await getTotalMessageCount()).toBe(1);
			expect(live.ingestStatus().lastScanAt).toBeNull();
			expect(live.ingestStatus().scanIntervalS).toBe(3600);

			fs.writeFileSync(settings, '{"scanIntervalS":10}');
			await waitFor(async () => (await getTotalMessageCount()) === 4);
			expect(live.ingestStatus().lastScanAt).not.toBeNull();
			expect(live.ingestStatus().scanIntervalS).toBe(10);
		} finally {
			live.stop();
			fs.rmSync(stateDir, { recursive: true, force: true });
		}
	});
});

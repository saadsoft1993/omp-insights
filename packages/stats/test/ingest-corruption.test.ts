import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getTotalMessageCount, syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, initDb } from "@oh-my-pi/omp-stats/db";
import { getParseFailures, recordParseFailure, resetParseFailures } from "@oh-my-pi/omp-stats/ingest-coverage";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";
import { writeTranscript } from "./helpers/transcripts";

installStatsTestIsolation("@pi-stats-corruption-");

afterEach(() => resetParseFailures());

const ID = "cccccccc-3333-4333-8333-cccccccccccc";

function transcript(name = `2026-11-26T10-00-00-000Z_${ID}.jsonl`): string {
	return path.join(getSessionsDir(), "--runs--", name);
}

/** A complete assistant message line, written by the real transcript helper so it is exactly what ingest reads. */
async function messageLine(id: string): Promise<string> {
	const scratch = transcript(`scratch-${id}.jsonl`);
	await writeTranscript(scratch, { id, requests: 1 });
	const line = fs.readFileSync(scratch, "utf8").split("\n")[1];
	fs.rmSync(scratch);
	return line;
}

describe("malformed transcript lines", () => {
	it("a complete line that is not JSON is listed in Coverage and the rest of the file still ingests", async () => {
		const file = transcript();
		await writeTranscript(file, { id: ID, requests: 2 });
		fs.appendFileSync(file, "{this is not json\n");
		fs.appendFileSync(file, `${await messageLine("late")}\n`);

		await syncAllSessions();
		await initDb();

		expect(await getTotalMessageCount()).toBe(3);
		const failures = getParseFailures();
		expect(failures.count).toBe(1);
		expect(failures.files).toEqual([path.basename(file)]);
		expect(failures.details[0]).toMatchObject({ malformedLines: 1, incompleteTrailing: false, error: null });
	});

	it("parseSessionFile tells corruption from an unfinished final write", async () => {
		const corrupt = transcript("corrupt.jsonl");
		await writeTranscript(corrupt, { id: ID });
		fs.appendFileSync(corrupt, "not json\n\n   \n");
		expect((await parseSessionFile(corrupt)).corruption).toEqual({ malformedLines: 1, incompleteTrailing: false });

		const partial = transcript("partial.jsonl");
		await writeTranscript(partial, { id: ID });
		const complete = fs.statSync(partial).size;
		fs.appendFileSync(partial, '{"type":"message","id":"cut');
		const result = await parseSessionFile(partial);
		expect(result.corruption).toEqual({ malformedLines: 0, incompleteTrailing: true });
		// The unfinished line is left unread so the next pass re-reads it once complete.
		expect(result.newOffset).toBe(complete);
	});

	it("an unfinished trailing write is not corruption and is ingested once it completes", async () => {
		const file = transcript();
		await writeTranscript(file, { id: ID });
		const line = await messageLine("tail");
		fs.appendFileSync(file, line.slice(0, 40));

		await syncAllSessions();
		await initDb();
		expect(await getTotalMessageCount()).toBe(1);
		expect(getParseFailures()).toEqual({ count: 0, files: [], details: [] });

		fs.appendFileSync(file, `${line.slice(40)}\n`);
		await syncAllSessions();
		expect(await getTotalMessageCount()).toBe(2);
		expect(getParseFailures().count).toBe(0);
	});

	it("keeps the listing across tail reads and clears it when the file is rewritten clean", async () => {
		const file = transcript();
		await writeTranscript(file, { id: ID });
		fs.appendFileSync(file, "garbage\n");
		await syncAllSessions();
		expect(getParseFailures().count).toBe(1);

		// Only new bytes are parsed next time; the earlier bad line must stay recorded.
		fs.appendFileSync(file, `${await messageLine("more")}\n`);
		await syncAllSessions();
		expect(getParseFailures().details[0]?.malformedLines).toBe(1);

		fs.appendFileSync(file, "more garbage\n");
		await syncAllSessions();
		expect(getParseFailures().details[0]?.malformedLines).toBe(2);

		await writeTranscript(file, { id: ID });
		await syncAllSessions();
		expect(getParseFailures().count).toBe(0);
	});
});

describe("coverage across restarts", () => {
	it("an unchanged malformed file stays listed once after memory is cleared and the database reopened", async () => {
		const file = transcript();
		await writeTranscript(file, { id: ID, requests: 1 });
		fs.appendFileSync(file, "{this is not json\n");
		await syncAllSessions();
		expect(getParseFailures().count).toBe(1);

		// Simulate a restart: nothing in memory, database closed and opened again; the file is not touched.
		resetParseFailures();
		closeDb();
		await initDb();
		expect(getParseFailures().count).toBe(0);

		await syncAllSessions();
		const restored = getParseFailures();
		expect(restored.count).toBe(1);
		expect(restored.files).toEqual([path.basename(file)]);
		expect(restored.details[0]).toMatchObject({ malformedLines: 1, error: null });

		// A further resync of the still-unchanged file neither duplicates nor inflates the entry.
		await syncAllSessions();
		expect(getParseFailures().count).toBe(1);
		expect(getParseFailures().details[0]?.malformedLines).toBe(1);
	});

	it("a tail read after a restart adds to the stored count", async () => {
		const file = transcript();
		await writeTranscript(file, { id: ID, requests: 1 });
		fs.appendFileSync(file, "garbage\n");
		await syncAllSessions();

		resetParseFailures();
		closeDb();
		await initDb();
		fs.appendFileSync(file, "more garbage\n");
		await syncAllSessions();
		expect(getParseFailures().details[0]?.malformedLines).toBe(2);
	});
});

describe("GET /api/ingest", () => {
	it("reports a read failure as a bounded label without the exception text, paths or data", async () => {
		const secret = "sk-live-SECRET-token-12345";
		const privateDir = "/Users/me/confidential-project";
		const file = `${privateDir}/${ID}.jsonl`;
		recordParseFailure(file, new Error(`EACCES: cannot open ${file}: contents ${secret}`));
		recordParseFailure(
			`${privateDir}/b.jsonl`,
			Object.assign(new Error(`no such file ${privateDir}/b.jsonl`), { code: "ENOENT" }),
		);

		const response = await handleApi(new Request("http://localhost/api/ingest"));
		const text = await response.text();
		expect(text).not.toContain(secret);
		expect(text).not.toContain("/Users/me");
		expect(text).not.toContain("confidential-project");
		expect(text).not.toContain("EACCES");
		const body = JSON.parse(text) as { parseFailures: { details: { error: string | null }[] } };
		expect(body.parseFailures.details.map(d => d.error).sort()).toEqual(["missing", "unreadable"]);
	});
});

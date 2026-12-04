import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import type { SessionSummary } from "@oh-my-pi/omp-stats/shared-types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";
import { writeTranscript } from "./helpers/transcripts";

installStatsTestIsolation("@pi-stats-runs-");

// Never read a real hub's settings file.
const savedStateDir = process.env.OMP_HUB_STATE_DIR;
beforeEach(() => {
	process.env.OMP_HUB_STATE_DIR = path.join(os.tmpdir(), "stats-runs-no-hub-state");
});
afterEach(() => {
	if (savedStateDir === undefined) delete process.env.OMP_HUB_STATE_DIR;
	else process.env.OMP_HUB_STATE_DIR = savedStateDir;
});

const INTERACTIVE = "11111111-1111-4111-8111-111111111111";
const PRINT = "22222222-2222-4222-8222-222222222222";
const RPC = "33333333-3333-4333-8333-333333333333";
const CHILD = "44444444-4444-4444-8444-444444444444";

async function runs(kind?: string): Promise<SessionSummary[]> {
	const response = await handleApi(new Request(`http://localhost/api/sessions${kind ? `?kind=${kind}` : ""}`));
	expect(response.status).toBe(200);
	return (await response.json()) as SessionSummary[];
}

async function fixture(): Promise<void> {
	const dir = path.join(getSessionsDir(), "--runs--");
	const interactive = path.join(dir, `2026-11-26T10-00-00-000Z_${INTERACTIVE}.jsonl`);
	await writeTranscript(interactive, { id: INTERACTIVE });
	await writeTranscript(path.join(dir, `2026-11-26T10-01-00-000Z_${PRINT}.jsonl`), { id: PRINT, runKind: "print" });
	await writeTranscript(path.join(dir, `2026-11-26T10-02-00-000Z_${RPC}.jsonl`), { id: RPC, runKind: "rpc" });
	await writeTranscript(path.join(interactive.slice(0, -6), "Reviewer.jsonl"), { id: CHILD, requests: 2 });
	await syncAllSessions();
}

describe("runs by kind", () => {
	it("print, rpc and subagent runs are listed with their kind and parent", async () => {
		await fixture();

		const all = await runs();
		const childRow = all.find(row => row.runKind === "subagent");
		expect(Object.fromEntries(all.map(row => [row.sessionId, row.runKind]))).toEqual({
			[INTERACTIVE]: "interactive",
			[PRINT]: "print",
			[RPC]: "rpc",
			[CHILD]: "subagent",
		});
		expect(childRow?.parentSession).toBe(INTERACTIVE);
		expect(childRow?.countedInParent).toBe(true);
		expect(all.filter(row => row.runKind !== "subagent").every(row => !row.countedInParent)).toBe(true);
		expect((await runs("print")).map(row => row.sessionId)).toEqual([PRINT]);
		expect((await runs("rpc")).map(row => row.sessionId)).toEqual([RPC]);
		expect((await runs("interactive")).map(row => row.sessionId)).toEqual([INTERACTIVE]);

		const subagents = await runs("subagent");
		expect(subagents).toHaveLength(1);
		expect(subagents[0].runKind).toBe("subagent");
		expect(subagents[0].parentSession).toBe(INTERACTIVE);
		expect(subagents[0].requests).toBe(2);
	});

	it("counts a subagent's cost in its parent as well as listing it", async () => {
		await fixture();
		const parent = (await runs("interactive"))[0];
		const [child] = await runs("subagent");
		expect(parent.requests).toBe(3);
		expect(parent.subagents).toBe(1);
		expect(parent.costTotal).toBeCloseTo(0.03);
		expect(child.costTotal).toBeCloseTo(0.02);
	});

	it("All runs lists subagents without double-counting the parent-inclusive totals", async () => {
		await fixture();
		const all = await runs();
		expect(all).toHaveLength(4);
		const parent = all.find(row => row.sessionId === INTERACTIVE)!;
		const child = all.find(row => row.sessionId === CHILD)!;
		// The parent row already holds its child's two requests; listing the child adds a row, not requests.
		expect(parent.requests).toBe(3);
		expect(child.requests).toBe(2);
		const counted = all.filter(row => !row.countedInParent);
		expect(counted.reduce((sum, row) => sum + row.requests, 0)).toBe(5);
		expect(counted.reduce((sum, row) => sum + row.costTotal, 0)).toBeCloseTo(0.05);
		// A naive sum over every listed row would count the child twice.
		expect(all.reduce((sum, row) => sum + row.requests, 0)).toBe(7);
	});

	it("rejects an unknown kind", async () => {
		const response = await handleApi(new Request("http://localhost/api/sessions?kind=bogus"));
		expect(response.status).toBe(400);
	});
});

describe("ingest status endpoint", () => {
	it("reports the interval in force and failed transcripts", async () => {
		const response = await handleApi(new Request("http://localhost/api/ingest"));
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.scanIntervalS).toBe(60);
		expect(body.parseFailures).toEqual({ count: 0, files: [], details: [] });
	});
});

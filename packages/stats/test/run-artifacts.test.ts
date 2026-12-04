/**
 * omp 19 writes `<project>/<ts>_<id>/changes.jsonl` beside the transcript.
 * It must never be treated as a subagent transcript.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRunArtifactName, listSessionFiles } from "@oh-my-pi/omp-stats/parser";
import { buildSessionTrace } from "@oh-my-pi/omp-stats/trace";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-run-artifacts-");

const T = 1_700_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const lines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n");

async function fixture(): Promise<{ projectDir: string; rootFile: string }> {
	const projectDir = path.join(getSessionsDir(), "--tmp--art--");
	const rootFile = path.join(projectDir, "1700000000000_art.jsonl");
	const dir = path.join(projectDir, "1700000000000_art");
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(
		rootFile,
		lines([
			{ type: "session", version: 3, id: "art", timestamp: iso(T), cwd: "/tmp/art" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: iso(T + 1000),
				message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: T + 1000 },
			},
		]),
	);
	await Bun.write(
		path.join(dir, "Scout1.jsonl"),
		lines([{ type: "session", version: 3, id: "s1", timestamp: iso(T + 2000), cwd: "/tmp/art" }]),
	);
	await Bun.write(
		path.join(dir, "changes.jsonl"),
		lines([{ type: "call", agent: "Main", tool: "bash", start: T + 3000, label: "ls" }]),
	);
	return { projectDir, rootFile };
}

describe("run-artifact journals", () => {
	it("recognises changes.jsonl by basename", () => {
		expect(isRunArtifactName("changes.jsonl")).toBe(true);
		expect(isRunArtifactName("changes.jsonl.gz")).toBe(true);
		expect(isRunArtifactName("Scout1.jsonl")).toBe(false);
	});

	it("listSessionFiles skips changes.jsonl", async () => {
		const { projectDir } = await fixture();
		const names = (await listSessionFiles(projectDir)).map(f => path.basename(f)).sort();
		expect(names).toEqual(["1700000000000_art.jsonl", "Scout1.jsonl"]);
	});

	it("buildSessionTrace has no phantom changes track", async () => {
		const { rootFile } = await fixture();
		const trace = await buildSessionTrace(rootFile);
		const labels = trace.tracks.map(t => `${t.id}:${t.label}`);
		expect(labels.some(l => l.includes("changes"))).toBe(false);
		expect(trace.tracks.length).toBe(2);
	});
});

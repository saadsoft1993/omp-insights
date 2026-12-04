import * as fs from "node:fs/promises";
import * as path from "node:path";

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};

/** One transcript: a session header (optionally with a launch kind) and `requests` assistant messages. */
export async function writeTranscript(
	file: string,
	options: { id: string; runKind?: "interactive" | "print" | "rpc"; requests?: number; at?: number },
): Promise<void> {
	const at = options.at ?? Date.now();
	const lines: unknown[] = [
		{
			type: "session",
			version: 3,
			id: options.id,
			timestamp: new Date(at).toISOString(),
			cwd: "/tmp/runs",
			...(options.runKind ? { runKind: options.runKind } : {}),
		},
	];
	for (let i = 0; i < (options.requests ?? 1); i++) {
		lines.push({
			type: "message",
			id: `${options.id}-a${i}`,
			parentId: null,
			timestamp: new Date(at + i).toISOString(),
			message: {
				role: "assistant",
				api: "openai-completions",
				provider: "test",
				model: "model",
				timestamp: at + i,
				usage: USAGE,
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
			},
		});
	}
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

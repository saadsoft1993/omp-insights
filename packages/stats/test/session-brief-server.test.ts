import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { buildSessionBrief, findSessionFile } from "@oh-my-pi/omp-stats/session-brief";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-brief-");

const T = Date.parse("2026-11-28T10:00:00Z");
const iso = (n: number) => new Date(T + n * 1000).toISOString();
type Part = Record<string, unknown>;

const assistant = (id: string, parent: string | null, n: number, content: Part[], stopReason = "toolUse") => ({
	type: "message",
	id,
	parentId: parent,
	timestamp: iso(n),
	message: { role: "assistant", content, stopReason },
});
const toolResult = (
	id: string,
	parent: string,
	n: number,
	toolCallId: string,
	toolName: string,
	details?: unknown,
) => ({
	type: "message",
	id,
	parentId: parent,
	timestamp: iso(n),
	message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details },
});
const text = (t: string): Part => ({ type: "text", text: t });
const call = (id: string, name: string, intent?: string): Part => ({
	type: "toolCall",
	id,
	name,
	arguments: { html: "<form>secret form</form>" },
	intent,
});

let counter = 0;
async function write(entries: unknown[]): Promise<{ id: string; file: string }> {
	counter += 1;
	const id = `brief-test-${counter}-0000`;
	const file = path.join(getSessionsDir(), "--tmp--brief", `2026-11-28T10-00-00-000Z_${id}.jsonl`);
	await Bun.write(file, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	return { id, file };
}

describe("buildSessionBrief", () => {
	it("finds the open ask, its lead, and follows model_usage activeLeafId", async () => {
		const { file } = await write([
			{ type: "session", version: 3, id: "s", timestamp: iso(0) },
			assistant("a1", null, 1, [text("Here is why I ask.")], "stop"),
			assistant("a2", "a1", 2, [{ type: "thinking", thinking: "private" }, call("c1", "ask", "Asking X")]),
			{ type: "model_usage", id: "m1", parentId: "a1", timestamp: iso(3), activeLeafId: "a2" },
		]);
		const brief = await buildSessionBrief(file);
		expect(brief.openAsk).toEqual({
			askId: "c1",
			intent: "Asking X",
			lead: { text: "Here is why I ask.", at: T + 1000, truncated: false },
		});
		expect(brief.now?.tool).toBe("ask");
		expect(brief.turn).toBe("working");
		expect(JSON.stringify(brief)).not.toContain("private");
		expect(JSON.stringify(brief)).not.toContain("secret form");
	});

	it("does not look past a toolResult for the lead", async () => {
		const { file } = await write([
			assistant("a1", null, 1, [text("Earlier text")], "stop"),
			assistant("a2", "a1", 2, [call("b1", "bash", "Run it")]),
			toolResult("r1", "a2", 3, "b1", "bash"),
			assistant("a3", "r1", 4, [call("c1", "ask")]),
		]);
		const brief = await buildSessionBrief(file);
		expect(brief.openAsk?.lead).toBeNull();
		expect(brief.openAsk?.intent).toBeNull();
		expect(brief.recent.map(s => [s.tool, s.done])).toEqual([
			["ask", false],
			["bash", true],
		]);
	});

	it("takes the lead from a text-only assistant entry before the ask, skipping custom entries", async () => {
		const { file } = await write([
			assistant("a1", null, 1, [text("Lead text")], "stop"),
			{ type: "custom", id: "x1", parentId: "a1", timestamp: iso(2) },
			assistant("a2", "x1", 3, [call("c1", "ask")]),
		]);
		expect((await buildSessionBrief(file)).openAsk?.lead?.text).toBe("Lead text");
	});

	it("treats a user custom_message after a stop as a new working turn", async () => {
		const { file } = await write([
			assistant("a1", null, 1, [text("done")], "stop"),
			{ type: "custom_message", id: "u1", parentId: "a1", timestamp: iso(2), attribution: "user" },
		]);
		expect((await buildSessionBrief(file)).turn).toBe("working");
	});

	it("keeps blocked and completed tasks with their status and blockers", async () => {
		const { file } = await write([
			assistant("a1", null, 1, [call("t1", "todo")]),
			toolResult("r1", "a1", 2, "t1", "todo", {
				phases: [
					{
						name: "Phase",
						tasks: [
							{ content: "Pick a database", status: "blocked", blocker: "needs a decision" },
							{ content: "Write docs", status: "completed", blocker: "left over" },
							{ content: "Odd", status: "weird" },
						],
					},
				],
			}),
		]);
		const todo = (await buildSessionBrief(file)).todo;
		expect(todo?.phases[0].tasks).toEqual([
			{ content: "Pick a database", status: "blocked", blocker: "needs a decision" },
			{ content: "Write docs", status: "completed", blocker: "left over" },
			{ content: "Odd", status: "pending", blocker: null },
		]);
	});

	it("marks the turn ended after an aborted text-only assistant entry", async () => {
		const { file } = await write([assistant("a1", null, 1, [text("partial")], "aborted")]);
		const brief = await buildSessionBrief(file);
		expect(brief.turn).toBe("ended");
		expect(brief.lastMessage?.text).toBe("partial");
	});

	it("is partial, without throwing, when the tail window is small", async () => {
		const entries: unknown[] = [];
		for (let i = 0; i < 40; i++) {
			entries.push(assistant(`a${i}`, i ? `a${i - 1}` : null, i + 1, [text(`message number ${i}`)], "stop"));
		}
		const { file } = await write(entries);
		const brief = await buildSessionBrief(file, { tailBytes: 200 });
		expect(brief.partial).toBe(true);
		expect(brief.lastMessage?.text).toBe("message number 39");
	});

	it("is partial when the tail window cuts every record", async () => {
		const { file } = await write([assistant("a1", null, 1, [text("y".repeat(5000))], "stop")]);
		const brief = await buildSessionBrief(file, { tailBytes: 300 });
		expect(brief.partial).toBe(true);
	});

	it("reads a gzip transcript through its tail", async () => {
		const entries: unknown[] = [];
		for (let i = 0; i < 40; i++) {
			entries.push(assistant(`a${i}`, i ? `a${i - 1}` : null, i + 1, [text(`message number ${i}`)], "stop"));
		}
		const body = `${entries.map(e => JSON.stringify(e)).join("\n")}\n`;
		const file = path.join(getSessionsDir(), "--tmp--brief", "2026-11-28T10-00-00-000Z_brief-gz-0000.jsonl.gz");
		await Bun.write(file, Bun.gzipSync(new TextEncoder().encode(body)));
		// The tail is streamed: decompressing the whole archive at once would hold every byte in memory.
		const gunzip = spyOn(Bun, "gunzipSync");
		const whole = await buildSessionBrief(file);
		expect(whole.partial).toBe(false);
		expect(whole.lastMessage?.text).toBe("message number 39");
		const small = await buildSessionBrief(file, { tailBytes: 400 });
		expect(small.partial).toBe(true);
		expect(small.lastMessage?.text).toBe("message number 39");
		expect(gunzip).not.toHaveBeenCalled();
		gunzip.mockRestore();
	});

	it("truncates long text", async () => {
		const { file } = await write([assistant("a1", null, 1, [text("x".repeat(7000))], "stop")]);
		const last = (await buildSessionBrief(file)).lastMessage;
		expect(last?.truncated).toBe(true);
		expect(last?.text.length).toBe(6000);
	});
});

describe("findSessionFile and the route", () => {
	it("returns null for an unknown id and for a path-shaped id", async () => {
		expect(await findSessionFile("brief-nothing-0000")).toBeNull();
		expect(await findSessionFile("../x")).toBeNull();
	});

	it("finds a written session by id", async () => {
		const { id, file } = await write([assistant("a1", null, 1, [text("hi")], "stop")]);
		expect(await findSessionFile(id)).toBe(file);
	});

	it("serves GET /api/session/brief", async () => {
		const { id } = await write([assistant("a1", null, 1, [text("hi")], "stop")]);
		const get = (query: string) => handleApi(new Request(`http://localhost/api/session/brief${query}`));
		expect((await get("")).status).toBe(400);
		expect((await get("?sessionId=..%2Fx")).status).toBe(400);
		expect((await get("?sessionId=brief-missing-0000")).status).toBe(404);
		const ok = await get(`?sessionId=${id}`);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({ v: 1, turn: "ended" });
	});
});

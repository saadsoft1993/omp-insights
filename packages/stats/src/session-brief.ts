/**
 * Transcript brief: what a session is doing, built from the tail of its transcript only.
 * Records only; no model call. Thinking parts and tool arguments are never copied.
 */
import * as path from "node:path";
import { getSessionsDir, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { ioPath, resolveSessionPath, type TranscriptHandle, withTranscript } from "./trace";

export const BRIEF_TAIL_BYTES = 4 * 1024 * 1024;
export const BRIEF_TEXT_MAX = 6000;
/** Same shape as the hub's control.SESSION_ID. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

const RECENT_MAX = 8;
const INTENT_MAX = 120;
const FIELD_MAX = 200;
const PHASES_MAX = 10;
const TASKS_MAX = 30;
const BRANCH_STEPS_MAX = 50_000;
const FILE_CACHE_MAX = 256;
const BRIEF_CACHE_MAX = 32;

export type BriefTaskStatus = "pending" | "in_progress" | "completed" | "abandoned" | "blocked";
export interface BriefText {
	text: string;
	at: number;
	truncated: boolean;
}
export interface BriefStep {
	tool: string;
	intent: string | null;
	at: number;
	done: boolean;
}
export interface SessionBrief {
	v: 1;
	updatedAt: number | null;
	turn: "working" | "ended" | "unknown";
	now: { tool: string; intent: string | null; since: number } | null;
	/** Newest first, at most 8. */
	recent: BriefStep[];
	lastMessage: BriefText | null;
	todo: {
		at: number;
		phases: { name: string; tasks: { content: string; status: BriefTaskStatus; blocker: string | null }[] }[];
	} | null;
	openAsk: { askId: string; intent: string | null; lead: BriefText | null } | null;
	/** The tail window did not reach the session start. */
	partial: boolean;
}

type Entry = Record<string, unknown>;
interface Call {
	id: string;
	tool: string;
	intent: string | null;
	at: number;
	done: boolean;
	entryIndex: number;
}

const STATUSES = new Set<string>(["pending", "in_progress", "completed", "abandoned", "blocked"]);

// ---------------------------------------------------------------------------
// Locating the transcript

const fileCache = new Map<string, string>();

async function statOrNull(file: string): Promise<{ size: number; mtimeMs: number } | null> {
	try {
		// Through the verifying open: a transcript that is now a link out of the tree is not "found".
		return await withTranscript(file, async h => ({ size: h.size, mtimeMs: h.mtimeMs }));
	} catch {
		return null;
	}
}

/** Find a root transcript by session id under the sessions root, or null. */
export async function findSessionFile(sessionId: string): Promise<string | null> {
	if (!SESSION_ID_RE.test(sessionId)) return null;
	const cached = fileCache.get(sessionId);
	if (cached) {
		if (await statOrNull(cached)) return cached;
		fileCache.delete(sessionId);
	}
	const root = getSessionsDir();
	let best: { file: string; mtimeMs: number } | null = null;
	for (const pattern of [`*/*_${sessionId}.jsonl`, `*/*_${sessionId}.jsonl.gz`]) {
		try {
			for await (const rel of new Bun.Glob(pattern).scan({ cwd: ioPath(root), onlyFiles: true })) {
				const file = path.join(root, rel);
				const st = await statOrNull(file);
				if (st && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
			}
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
	if (!best) return null;
	const resolved = resolveSessionPath(best.file);
	if (fileCache.size >= FILE_CACHE_MAX) {
		const oldest = fileCache.keys().next().value;
		if (oldest !== undefined) fileCache.delete(oldest);
	}
	fileCache.set(sessionId, resolved);
	return resolved;
}

// ---------------------------------------------------------------------------
// Reading the tail

async function gzTail(handle: TranscriptHandle, tailBytes: number): Promise<{ bytes: Uint8Array; total: number }> {
	const reader = new Blob([await handle.readAll()]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
	const chunks: Uint8Array[] = [];
	let kept = 0;
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		kept += value.length;
		total += value.length;
		while (chunks.length > 1 && kept - chunks[0].length >= tailBytes) kept -= chunks.shift()!.length;
	}
	const all = new Uint8Array(kept);
	let off = 0;
	for (const c of chunks) {
		all.set(c, off);
		off += c.length;
	}
	return { bytes: all.subarray(Math.max(0, kept - tailBytes)), total };
}

async function readTail(
	handle: TranscriptHandle,
	file: string,
	tailBytes: number,
): Promise<{ entries: Entry[]; truncated: boolean }> {
	let bytes: Uint8Array;
	let start = 0;
	if (file.endsWith(".gz")) {
		const tail = await gzTail(handle, tailBytes);
		start = Math.max(0, tail.total - tailBytes);
		bytes = tail.bytes;
	} else {
		const size = handle.size;
		start = Math.max(0, size - tailBytes);
		bytes = await handle.readRange(start, size);
	}
	let text = new TextDecoder().decode(bytes);
	if (start > 0) {
		const nl = text.indexOf("\n");
		text = nl === -1 ? "" : text.slice(nl + 1);
	}
	const entries: Entry[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) entries.push(parsed as Entry);
		} catch {
			// partial or corrupt line
		}
	}
	return { entries, truncated: start > 0 };
}

// ---------------------------------------------------------------------------
// Folding

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function cut(value: unknown, max: number): string | null {
	const s = str(value);
	return s === null ? null : s.slice(0, max);
}

function clip(text: string, at: number): BriefText {
	return text.length > BRIEF_TEXT_MAX
		? { text: text.slice(0, BRIEF_TEXT_MAX), at, truncated: true }
		: { text, at, truncated: false };
}

function messageOf(entry: Entry): Record<string, unknown> | null {
	return entry.type === "message" && isRecord(entry.message) ? entry.message : null;
}

function contentParts(message: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(message.content) ? message.content.filter(isRecord) : [];
}

function joinedText(message: Record<string, unknown>): string {
	return contentParts(message)
		.filter(p => p.type === "text" && typeof p.text === "string")
		.map(p => p.text as string)
		.join("\n\n")
		.trim();
}

function hasToolCall(message: Record<string, unknown>): boolean {
	return contentParts(message).some(p => p.type === "toolCall");
}

function sanitizeTodo(details: unknown, at: number): SessionBrief["todo"] {
	if (!isRecord(details) || !Array.isArray(details.phases)) return null;
	const phases = details.phases
		.filter(isRecord)
		.slice(0, PHASES_MAX)
		.map(phase => ({
			name: cut(phase.name, FIELD_MAX) ?? "",
			tasks: (Array.isArray(phase.tasks) ? phase.tasks : [])
				.filter(isRecord)
				.slice(0, TASKS_MAX)
				.map(task => ({
					content: cut(task.content, FIELD_MAX) ?? "",
					status: (typeof task.status === "string" && STATUSES.has(task.status)
						? task.status
						: "pending") as BriefTaskStatus,
					blocker: cut(task.blocker, FIELD_MAX),
				})),
		}));
	return { at, phases };
}

function branchOf(entries: Entry[]): { branch: Entry[]; partial: boolean } {
	const byId = new Map<string, Entry>();
	for (const e of entries) {
		const id = str(e.id);
		if (id) byId.set(id, e);
	}
	let leafId: string | null = null;
	for (const e of entries) {
		const id = str(e.id);
		if (typeof e.activeLeafId === "string") leafId = e.activeLeafId;
		else if (e.type === "message" && id) leafId = id;
		else if (id && leafId !== null && e.parentId === leafId) leafId = id;
	}
	if (leafId === null || !byId.has(leafId)) {
		leafId = null;
		for (let i = entries.length - 1; i >= 0; i--) {
			const id = str(entries[i].id);
			if (id) {
				leafId = id;
				break;
			}
		}
	}
	const branch: Entry[] = [];
	let partial = false;
	let cursor: string | null = leafId;
	for (let steps = 0; cursor !== null && steps < BRANCH_STEPS_MAX; steps++) {
		const entry = byId.get(cursor);
		if (!entry) break;
		branch.push(entry);
		const parent: unknown = entry.parentId;
		if (typeof parent !== "string") break;
		if (!byId.has(parent)) {
			partial = true;
			break;
		}
		cursor = parent;
	}
	branch.reverse();
	return { branch, partial };
}

export function foldBrief(entries: Entry[], windowTruncated = false): SessionBrief {
	const branchResult = branchOf(entries);
	const { branch } = branchResult;
	const partial = branchResult.partial || (windowTruncated && !entries.some(e => typeof e.id === "string"));
	const calls: Call[] = [];
	const byCall = new Map<string, Call>();
	const items: { entry: Entry; at: number }[] = [];
	let lastMessage: BriefText | null = null;
	let todo: SessionBrief["todo"] = null;
	let endedAt: number | null = null;
	let sawAssistant = false;
	let updatedAt: number | null = null;

	for (const entry of branch) {
		const at = Date.parse(String(entry.timestamp));
		if (!Number.isFinite(at)) continue;
		const index = items.length;
		items.push({ entry, at });
		if (updatedAt === null || at > updatedAt) updatedAt = at;
		const message = messageOf(entry);
		const role = message ? str(message.role) : null;
		if (message && role === "assistant") {
			sawAssistant = true;
			const text = joinedText(message);
			if (text) lastMessage = { text, at, truncated: false };
			let called = false;
			for (const part of contentParts(message)) {
				if (part.type !== "toolCall") continue;
				called = true;
				const call: Call = {
					id: str(part.id) ?? "",
					tool: str(part.name) ?? "",
					intent: cut(typeof part.intent === "string" ? part.intent.trim() : null, INTENT_MAX),
					at,
					done: false,
					entryIndex: index,
				};
				calls.push(call);
				if (call.id) byCall.set(call.id, call);
			}
			if (called) endedAt = null;
			else if (message.stopReason === "stop" || message.stopReason === "aborted" || message.stopReason === "error") {
				endedAt = at;
			}
		} else if (message && role === "toolResult") {
			const call = byCall.get(str(message.toolCallId) ?? "");
			if (call) call.done = true;
			if (message.toolName === "todo") {
				const next = sanitizeTodo(message.details, at);
				if (next) todo = next;
			}
		} else if ((message && role === "user") || (entry.type === "custom_message" && entry.attribution === "user")) {
			endedAt = null;
		}
	}

	let openAsk: SessionBrief["openAsk"] = null;
	const ask = [...calls].reverse().find(c => c.tool === "ask" && !c.done);
	if (ask) {
		let lead: BriefText | null = null;
		const holder = items[ask.entryIndex];
		const own = messageOf(holder.entry);
		const ownText = own ? joinedText(own) : "";
		if (ownText) lead = clip(ownText, holder.at);
		else {
			for (let i = ask.entryIndex - 1; i >= 0; i--) {
				const { entry, at } = items[i];
				const m = messageOf(entry);
				if (!m) {
					if (entry.type === "custom" || entry.type === "model_usage") continue;
					break;
				}
				if (m.role === "developer") continue;
				if (m.role === "assistant" && !hasToolCall(m)) {
					const t = joinedText(m);
					if (t) lead = clip(t, at);
				}
				break;
			}
		}
		openAsk = { askId: ask.id, intent: ask.intent, lead };
	}

	const running = [...calls].reverse().find(c => !c.done);
	return {
		v: 1,
		updatedAt,
		turn: endedAt !== null ? "ended" : sawAssistant ? "working" : "unknown",
		now: running ? { tool: running.tool, intent: running.intent, since: running.at } : null,
		recent: calls
			.slice(-RECENT_MAX)
			.reverse()
			.map(c => ({ tool: c.tool, intent: c.intent, at: c.at, done: c.done })),
		lastMessage: lastMessage ? clip(lastMessage.text, lastMessage.at) : null,
		todo,
		openAsk,
		partial,
	};
}

// ---------------------------------------------------------------------------
// Public entry point, memoized per (path, size, mtime)

const briefCache = new Map<string, { key: string; brief: SessionBrief }>();

export async function buildSessionBrief(file: string, opts?: { tailBytes?: number }): Promise<SessionBrief> {
	const tailBytes = opts?.tailBytes ?? BRIEF_TAIL_BYTES;
	const { key, tail } = await withTranscript(file, async handle => {
		const key = `${handle.size}:${handle.mtimeMs}:${tailBytes}`;
		const hit = briefCache.get(file);
		if (hit && hit.key === key) return { key, tail: hit.brief };
		return { key, tail: await readTail(handle, file, tailBytes) };
	});
	if ("v" in tail) return tail;
	const brief = foldBrief(tail.entries, tail.truncated);
	if (!briefCache.has(file) && briefCache.size >= BRIEF_CACHE_MAX) {
		const oldest = briefCache.keys().next().value;
		if (oldest !== undefined) briefCache.delete(oldest);
	}
	briefCache.set(file, { key, brief });
	return brief;
}

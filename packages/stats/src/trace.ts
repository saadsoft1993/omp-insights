/**
 * Session trace assembly for the Traces dashboard section.
 *
 * Builds a span tree (turns, model calls, tool calls, subagents, background
 * jobs) directly from raw session JSONL — the only source with tool start/end
 * times — while stats.db supplies the session-list rollups. Entry shapes are
 * mirrored structurally from the coding-agent journal (`tool_execution_start`,
 * `session_exit`, task results, async-result batches); stats never imports
 * coding-agent.
 */

import { createHash } from "node:crypto";
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fsSync from "node:fs";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pricingPeerFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { getBundledModel, type GeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import { getSessionsDir, isEnoent } from "@oh-my-pi/pi-utils";
import { initDb, isScheduledCatalogModel } from "./db";
import { extractFolderFromPath, isRunArtifactName, parseAllSessionEntries, resolveUsageTotal } from "./parser";
import { getSessionRollups } from "./rollup";
import type {
	RunKind,
	SessionEntry,
	SessionSummary,
	SessionTrace,
	TraceMarker,
	TraceSpan,
	TraceSummary,
	TraceToolStat,
	TraceTrack,
} from "./types";

/** Client-supplied path escaped the sessions root or is not a transcript. Maps to HTTP 400. */
/** `message` is safe to send to a client; `detail` (full paths) is for local logs only. */
export class TracePathError extends Error {
	constructor(
		message: string,
		readonly detail?: string,
	) {
		super(message);
	}
}
const OUTSIDE_ROOT_MESSAGE = "session file is outside the sessions directory";
/**
 * Trace payload schema/assembly revision, folded into the HTTP ETag. Bump when
 * span assembly changes so browsers don't revalidate stale cached bodies
 * against an unchanged transcript mtime.
 */
export const TRACE_ETAG_VERSION = 6;
export const CHILD_SPANS_INLINE_MAX = 5000;

export function traceEtagHash(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

export function compactSessionTrace(trace: SessionTrace): SessionTrace {
	const childSpans = trace.tracks.reduce((sum, track) => sum + (track.id === "main" ? 0 : track.spans.length), 0);
	if (childSpans <= CHILD_SPANS_INLINE_MAX) return trace;
	return {
		...trace,
		tracks: trace.tracks.map(track =>
			track.id === "main" || track.spans.length === 0
				? track
				: { ...track, spans: [], omittedSpans: track.spans.length },
		),
	};
}

const MAX_TRACK_DEPTH = 6;
const LABEL_MAX = 80;
const DETAIL_MAX = 160;
const TITLE_SCAN_BYTES = 16384;

/** Async job statuses after which no async-result delivery follows a `wait` or cancel handover. */
const SETTLED_JOB_STATUSES: Record<string, true> = { completed: true, failed: true, cancelled: true };

// ---------------------------------------------------------------------------
// Structural entry views (journal shapes mirrored without importing coding-agent)

/**
 * Loose structural view of one journal entry. Session JSONL is
 * outside-controlled data (old versions, crash-truncated turns), so every
 * field is optional and reads are re-checked with `typeof` before use.
 */
interface EntryView {
	type?: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	customType?: string;
	data?: Record<string, unknown>;
	// custom_message
	details?: Record<string, unknown>;
	message?: MessageView;
	// session header
	cwd?: string;
	title?: string;
	parentSession?: string;
	continuationOf?: string;
	runKind?: string;
	// session_init
	agent?: string;
	resolvedModel?: string;
	// compaction
	tokensBefore?: number;
	tokensAfter?: number;
	// model_change / mode_change
	model?: string;
	mode?: string;
}

/** Loose structural view of a persisted message payload. */
interface MessageView {
	role?: string;
	synthetic?: boolean;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	details?: Record<string, unknown>;
	timestamp?: number;
	completedAt?: number;
	duration?: number;
	ttft?: number;
	usage?: {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		totalTokens?: unknown;
		orchestration?: { input?: unknown; output?: unknown; cacheRead?: unknown };
		cost?: { total?: unknown };
	};
	model?: string;
	provider?: string;
	stopReason?: string;
	errorMessage?: string;
}

/** `tool_execution_start` marker facts joined to tool spans by call id. */
interface ToolStartFact {
	start: number;
	detail?: string;
}

/** Pending tool call recorded from an assistant turn's `toolCall` blocks. */
interface PendingToolCall {
	callId: string;
	name: string;
	argsPreview?: string;
	assistantEntryId: string;
	modelEnd: number;
}

/** Background job opened by an async-running tool result. */
interface PendingBackgroundJob {
	jobId: string;
	start: number;
	label: string;
	entryId?: string;
	end?: number;
}

/** Task tool result row, used to place subagent spans on the parent track. */
interface TaskResultFact {
	childId: string;
	agent?: string;
	task?: string;
	durationMs?: number;
	resultEntryId: string;
	toolSpanEnd: number;
}
/** Everything one transcript contributes before cross-track assembly. */
interface TrackScan {
	track: TraceTrack;
	taskResults: TaskResultFact[];
	requests: number;
	toolCalls: number;
	/** Model requests whose zero cost is unknown spend (mirrors db's unpriced predicate). */
	unpricedRequests: number;
	cwd: string | null;
	title: string | null;
	/** Session-header envelope timestamp (ms), for spanless traces. */
	headerTs: number | undefined;
	firstActivity: number | undefined;
	lastActivity: number | undefined;
}

// ---------------------------------------------------------------------------
// Path containment + transcript IO

function containedIn(p: string, root: string): boolean {
	const rel = path.relative(root, p);
	return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const canonicalRoots = new Map<string, string>();

/**
 * The sessions root with every link resolved, fixed on first use per configured spelling. All file I/O goes
 * through it, so re-pointing the configured root's link later cannot move reads outside the validated tree.
 */
function canonicalRoot(root: string): string {
	let real = canonicalRoots.get(root);
	if (real === undefined) {
		try {
			real = realpathSync(root);
		} catch {
			return root;
		}
		canonicalRoots.set(root, real);
	}
	return real;
}

/** Test hook: forget the canonical roots so the next use resolves the root again. */
export function resetCanonicalRootsForTests(): void {
	canonicalRoots.clear();
}

/**
 * The path to open for a transcript path spelled under the configured sessions root: the same file under the
 * canonical root. Keep the configured spelling for DB keys, display and `classifyAgentType`.
 */
export function ioPath(displayPath: string): string {
	const root = getSessionsDir();
	const real = canonicalRoot(root);
	if (real === root) return displayPath;
	const rel = path.relative(root, displayPath);
	if (!rel) return real;
	if (rel.startsWith("..") || path.isAbsolute(rel)) return displayPath;
	return path.join(real, rel);
}

/**
 * Resolve a client-supplied transcript path, enforcing sessions-root containment. Returns the verified target
 * spelled under the configured root (the display path); open it through {@link ioPath}.
 */
export function resolveSessionPath(fileParam: string): string {
	const contained = containedIn;
	const resolved = path.resolve(fileParam);
	const root = getSessionsDir();
	const realRoot = canonicalRoot(root);
	// Callers hand back real paths, so either spelling of the root counts.
	if (!contained(resolved, root) && !contained(resolved, realRoot)) {
		throw new TracePathError(OUTSIDE_ROOT_MESSAGE, `Path is outside the sessions directory: ${fileParam}`);
	}
	const base = path.basename(resolved);
	if (!base.endsWith(".jsonl") && !base.endsWith(".jsonl.gz")) {
		throw new TracePathError("not a session transcript", `Not a session transcript: ${fileParam}`);
	}
	// A symlink inside the root must not lead outside it. A missing file keeps the lexical result so callers
	// still map ENOENT to 404.
	const underReal = contained(resolved, root) ? path.join(realRoot, path.relative(root, resolved)) : resolved;
	let real: string;
	try {
		real = realpathSync(underReal);
	} catch {
		return resolved;
	}
	if (!contained(real, realRoot)) {
		throw new TracePathError(
			OUTSIDE_ROOT_MESSAGE,
			`Refusing ${fileParam}: it is a symlink to ${real}, outside the sessions directory. Symlinks that leave the sessions directory (for example to another disk) are not followed.`,
		);
	}
	return path.join(root, path.relative(realRoot, real));
}

/** A transcript opened and verified: every read goes through this one descriptor, never the pathname again. */
export interface TranscriptHandle {
	size: number;
	mtimeMs: number;
	ino: number;
	readAll(): Promise<Uint8Array<ArrayBuffer>>;
	readRange(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** `struct vnode_fdinfowithpath`: a 24-byte proc_fileinfo, a 152-byte vnode_info, then the 1024-byte path. */
const DARWIN_VNODE_FDINFO_SIZE = 1200;
const DARWIN_VNODE_FDINFO_PATH_OFFSET = 176;
const DARWIN_PROC_PIDFDVNODEPATHINFO = 2;

type FdPathResolver = (fd: number) => string | null;
let darwinProcPidFdInfo:
	| ((pid: number, fd: number, flavor: number, buffer: number, size: number) => number)
	| null
	| undefined;

/**
 * The path the kernel reports for an open descriptor, taken from the descriptor's own vnode rather than by
 * walking a pathname again. macOS: `proc_pidfdinfo(PROC_PIDFDVNODEPATHINFO)` (libproc, an ordinary non-variadic
 * call, where `fcntl(F_GETPATH)` would pass its pointer in the variadic slot, which Apple arm64 reads from the
 * stack). Linux: `/proc/self/fd/<fd>`. Anywhere else, or on any failure, null: callers fail closed.
 */
const kernelFdPath: FdPathResolver = fd => {
	try {
		if (process.platform === "linux") return fsSync.readlinkSync(`/proc/self/fd/${fd}`);
		if (process.platform !== "darwin") return null;
		if (darwinProcPidFdInfo === undefined) {
			try {
				const lib = dlopen("libSystem.B.dylib", {
					proc_pidfdinfo: {
						args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
						returns: FFIType.i32,
					},
				});
				darwinProcPidFdInfo = (pid, descriptor, flavor, buffer, size) =>
					lib.symbols.proc_pidfdinfo(pid, descriptor, flavor, buffer as never, size);
			} catch {
				darwinProcPidFdInfo = null;
			}
		}
		if (!darwinProcPidFdInfo) return null;
		const buffer = new Uint8Array(DARWIN_VNODE_FDINFO_SIZE);
		const written = darwinProcPidFdInfo(
			process.pid,
			fd,
			DARWIN_PROC_PIDFDVNODEPATHINFO,
			ptr(buffer) as never,
			buffer.length,
		);
		if (written !== DARWIN_VNODE_FDINFO_SIZE) return null;
		const pathBytes = buffer.subarray(DARWIN_VNODE_FDINFO_PATH_OFFSET);
		const end = pathBytes.indexOf(0);
		return end <= 0 ? null : new TextDecoder().decode(pathBytes.subarray(0, end));
	} catch {
		return null;
	}
};
let fdPathResolver: FdPathResolver = kernelFdPath;

/** Test hook: replace the descriptor-path lookup (null restores the real one). */
export function setFdPathResolverForTests(resolver: FdPathResolver | null): void {
	fdPathResolver = resolver ?? kernelFdPath;
}

/**
 * Open a transcript so that nothing outside the sessions tree can be read through it:
 * 1. open with O_NOFOLLOW (a symlink as the file itself fails with ELOOP) and O_NONBLOCK (a FIFO cannot hold
 *    the open until a writer shows up; reads of a regular file are unaffected);
 * 2. the descriptor must be a regular file;
 * 3. the path the kernel reports for the descriptor itself must lie under the canonical sessions root. That
 *    path comes from the opened vnode, so an ancestor swapped around the open cannot make a check pass for a
 *    file that was not the one opened;
 * 4. callers read only through the descriptor, which `withTranscript` closes.
 * Without O_NOFOLLOW, or without a way to ask the kernel for the descriptor's path, the open fails closed.
 */
export async function withTranscript<T>(displayPath: string, fn: (handle: TranscriptHandle) => Promise<T>): Promise<T> {
	const noFollow = fsSync.constants.O_NOFOLLOW;
	if (typeof noFollow !== "number") {
		throw new TracePathError(OUTSIDE_ROOT_MESSAGE, "O_NOFOLLOW is not supported on this platform; refusing to open");
	}
	const io = ioPath(displayPath);
	let fh: Awaited<ReturnType<typeof fs.open>>;
	try {
		fh = await fs.open(io, fsSync.constants.O_RDONLY | noFollow | fsSync.constants.O_NONBLOCK);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ELOOP") {
			throw new TracePathError(OUTSIDE_ROOT_MESSAGE, `Refusing ${displayPath}: the transcript is a symlink (ELOOP)`);
		}
		throw err;
	}
	try {
		const st = await fh.stat();
		if (!st.isFile()) throw new TracePathError(OUTSIDE_ROOT_MESSAGE, `Refusing ${displayPath}: not a regular file`);
		const actual = fdPathResolver(fh.fd);
		if (actual === null) {
			throw new TracePathError(
				OUTSIDE_ROOT_MESSAGE,
				`Refusing ${displayPath}: cannot determine where the opened file lives`,
			);
		}
		if (!containedIn(actual, canonicalRoot(getSessionsDir()))) {
			throw new TracePathError(
				OUTSIDE_ROOT_MESSAGE,
				`Refusing ${displayPath}: it opened ${actual}, outside the sessions directory`,
			);
		}
		return await fn({
			size: st.size,
			mtimeMs: st.mtimeMs,
			ino: st.ino,
			readAll: async () => {
				const buf = await fh.readFile();
				return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.length);
			},
			readRange: async (start, end) => {
				const buffer = new Uint8Array(Math.max(0, end - start));
				let got = 0;
				while (got < buffer.length) {
					const { bytesRead } = await fh.read(buffer, got, buffer.length - got, start + got);
					if (bytesRead === 0) break;
					got += bytesRead;
				}
				return buffer.subarray(0, got);
			},
		});
	} finally {
		await fh.close();
	}
}

interface EntriesCacheItem {
	/** Size of the transcript bytes the entries were parsed from: the cache is capped by their total. */
	sourceBytes: number;
	ino: number;
	offset: number;
	checkpoint: string;
	entries: SessionEntry[];
}
const ENTRIES_CACHE_MAX_COUNT = 64;
let entriesCacheMaxBytes = 64 * 1024 * 1024;
let entriesCacheBytes = 0;
/** Test hooks for the entries cache budget. */
export const entriesCacheForTests = {
	setMaxBytes(n: number): void {
		entriesCacheMaxBytes = n;
	},
	bytes: (): number => entriesCacheBytes,
	keys: (): string[] => [...entriesCache.keys()],
	clear(): void {
		entriesCache.clear();
		entriesCacheBytes = 0;
	},
};
const entriesCache = new Map<string, EntriesCacheItem>();

/** Test hook: how many bytes the last transcript read had to parse. */
export const entriesParseStats = { lastParsedBytes: 0 };

/** Hash of the whole cached prefix: hashing is far cheaper than parsing, and a rewritten prefix must never be reused. */
function checkpointOf(bytes: Uint8Array, end: number): string {
	return Bun.hash(bytes.subarray(0, end)).toString(36);
}

/**
 * Entries of a transcript. A growing plain `.jsonl` keeps its parsed prefix and
 * parses only the lines appended since the last read; anything that does not
 * extend the cached prefix byte for byte is parsed from scratch.
 */
async function readTranscriptEntries(file: string): Promise<SessionEntry[]> {
	const { bytes, ino } = await withTranscript(file, async handle => {
		const raw = await handle.readAll();
		return { bytes: file.endsWith(".gz") ? Bun.gunzipSync(raw) : raw, ino: handle.ino };
	});
	if (file.endsWith(".gz")) {
		entriesParseStats.lastParsedBytes = bytes.length;
		return parseAllSessionEntries(bytes);
	}
	const cached = entriesCache.get(file);
	let base: SessionEntry[] = [];
	let offset = 0;
	if (
		cached &&
		cached.ino === ino &&
		cached.offset <= bytes.length &&
		checkpointOf(bytes, cached.offset) === cached.checkpoint
	) {
		base = cached.entries;
		offset = cached.offset;
	}
	const lastNl = bytes.lastIndexOf(10);
	const complete = lastNl + 1 > offset ? lastNl + 1 : offset;
	const added = complete > offset ? parseAllSessionEntries(bytes.subarray(offset, complete)) : [];
	const entries = added.length ? base.concat(added) : base;
	const previous = entriesCache.get(file);
	if (previous) entriesCacheBytes -= previous.sourceBytes;
	entriesCache.delete(file);
	// Charged by the bytes actually read, not the parsed prefix. A transcript bigger than the whole budget is
	// never cached: it is parsed in full each time.
	if (bytes.length <= entriesCacheMaxBytes) {
		entriesCache.set(file, {
			sourceBytes: bytes.length,
			ino,
			offset: complete,
			checkpoint: checkpointOf(bytes, complete),
			entries,
		});
		entriesCacheBytes += bytes.length;
	}
	while (
		(entriesCacheBytes > entriesCacheMaxBytes || entriesCache.size > ENTRIES_CACHE_MAX_COUNT) &&
		entriesCache.size > 0
	) {
		const oldest = entriesCache.keys().next().value!;
		entriesCacheBytes -= entriesCache.get(oldest)!.sourceBytes;
		entriesCache.delete(oldest);
	}
	// An unterminated last line is read for this answer only, never cached.
	const tail = complete < bytes.length ? parseAllSessionEntries(bytes.subarray(complete)) : [];
	entriesParseStats.lastParsedBytes = bytes.length - offset;
	return tail.length ? entries.concat(tail) : entries;
}

/** Read a transcript, transparently gunzipping gc-compressed sessions. */
async function readTranscript(resolved: string): Promise<Uint8Array> {
	return withTranscript(resolved, async handle => {
		const bytes = await handle.readAll();
		return resolved.endsWith(".gz") ? Bun.gunzipSync(bytes) : bytes;
	});
}

// ---------------------------------------------------------------------------
// Small pure helpers

/** ISO string → ms epoch, undefined when absent/unparseable. */
function toMs(iso: string | undefined): number | undefined {
	if (typeof iso !== "string") return undefined;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : undefined;
}

/** Whitespace-collapsed head of a string, capped at `max` chars. */
function headText(value: string, max: number): string {
	const collapsed = value.replace(/\s+/g, " ").trim();
	return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** First text-block head of a message content payload. */
function contentHead(content: unknown, max: number): string | undefined {
	if (typeof content === "string") return content.trim() ? headText(content, max) : undefined;
	if (!Array.isArray(content)) return undefined;
	for (const block of content) {
		if (!block || typeof block !== "object" || !("type" in block) || block.type !== "text") continue;
		if ("text" in block && typeof block.text === "string" && block.text.trim()) return headText(block.text, max);
	}
	return undefined;
}

/** Compact token count for marker labels (142_000 → "142k"). */
function compactTokens(value: unknown): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "?";
	return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

/** Merge intervals and return covered length. Mutates (sorts) its input. */
function unionLength(intervals: Array<[number, number]>): number {
	if (intervals.length === 0) return 0;
	intervals.sort((a, b) => a[0] - b[0]);
	let total = 0;
	let [curStart, curEnd] = intervals[0];
	for (let i = 1; i < intervals.length; i++) {
		const [s, e] = intervals[i];
		if (s > curEnd) {
			total += curEnd - curStart;
			curStart = s;
			curEnd = e;
		} else if (e > curEnd) {
			curEnd = e;
		}
	}
	return total + (curEnd - curStart);
}

// ---------------------------------------------------------------------------
// Single-transcript scan

/** Keep only the active branch: the parentId chain walked back from the last entry. */
function activeChain(views: readonly EntryView[]): EntryView[] {
	const byId = new Map<string, EntryView>();
	let last: EntryView | undefined;
	for (const entry of views) {
		if (typeof entry.id === "string" && entry.id.length > 0) {
			byId.set(entry.id, entry);
			last = entry;
		}
	}
	if (!last) return [];
	const keep = new Set<string>();
	let cursor: EntryView | undefined = last;
	while (cursor) {
		if (typeof cursor.id !== "string" || keep.has(cursor.id)) break;
		keep.add(cursor.id);
		cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
	}
	return views.filter(entry => typeof entry.id === "string" && keep.has(entry.id));
}

/** Argument projection for tool-span details: command/path/intent, else nothing. */
function toolStartDetail(data: Record<string, unknown>): string | undefined {
	let candidate: unknown;
	const args = data.args;
	if (args && typeof args === "object") {
		if ("command" in args && typeof args.command === "string") candidate = args.command;
		else if ("path" in args && typeof args.path === "string") candidate = args.path;
	}
	candidate ??= data.intent;
	if (typeof candidate === "string" && candidate.trim()) return headText(candidate, DETAIL_MAX);
	return undefined;
}

/** Serialize tool-call arguments into a bounded preview. */
function argsPreview(args: unknown): string | undefined {
	if (args === undefined || args === null) return undefined;
	try {
		return headText(JSON.stringify(args), DETAIL_MAX);
	} catch {
		return undefined;
	}
}

/** End the open background job with `jobId` at `at`, never before it opened; a later job may reuse the id. */
function closeBackgroundJob(active: Map<string, PendingBackgroundJob>, jobId: string, at: number): void {
	const job = active.get(jobId);
	if (!job) return;
	job.end = Math.max(job.start, at);
	active.delete(jobId);
}

/**
 * Scan one transcript into a track: model/tool/turn/background spans plus
 * markers, and the cross-track facts (task results, request counts).
 */
function scanTranscript(
	entries: readonly SessionEntry[],
	trackId: string,
	parentTrackId: string | null,
	file: string,
	header?: TraceSnapshotHeader | null,
): TrackScan {
	// Boundary cast: persisted JSONL entries are re-validated field-by-field below.
	const views = entries as readonly EntryView[];
	const chain = activeChain(views);
	const spans: TraceSpan[] = [];
	const markers: TraceMarker[] = [];
	const pendingTools: PendingToolCall[] = [];
	const toolStarts = new Map<string, ToolStartFact>();
	const toolResults = new Map<string, { end: number; isError: boolean; entryId?: string; toolName: string }>();
	const backgroundJobs: PendingBackgroundJob[] = [];
	const activeBackgroundJobs = new Map<string, PendingBackgroundJob>();
	const turns: Array<{ time: number; label: string; entryId?: string }> = [];
	const taskResults: TaskResultFact[] = [];

	let sessionExit: { recordedAt: number; pendingIds: Set<string> } | undefined;
	let cwd = typeof header?.cwd === "string" ? header.cwd : null;
	let headerTitle = typeof header?.title === "string" ? header.title : null;
	let headerTs = toMs(header?.timestamp);
	let slotTitle: string | null = null;
	let initAgent: string | null = null;
	let initModel: string | null = null;
	let firstAssistantModel: string | null = null;
	let requests = 0;
	let unpricedRequests = 0;
	let lastChainTs = 0;

	// Title slot and session header may sit outside the id chain — scan all entries.
	for (const raw of views) {
		if (raw.type === "title" && typeof raw.title === "string") slotTitle = raw.title;
		else if (raw.type === "session") {
			if (typeof raw.cwd === "string") cwd = raw.cwd;
			if (typeof raw.title === "string") headerTitle = raw.title;
			headerTs = toMs(raw.timestamp);
		} else if (raw.type === "session_init") {
			if (typeof raw.agent === "string") initAgent = raw.agent;
			if (typeof raw.resolvedModel === "string") initModel = raw.resolvedModel;
		}
	}

	for (const entry of chain) {
		const envelopeTs = toMs(entry.timestamp);
		if (envelopeTs !== undefined && envelopeTs > lastChainTs) lastChainTs = envelopeTs;

		if (entry.type === "custom") {
			const data = entry.data ?? {};
			if (entry.customType === "tool_execution_start") {
				const callId = data.toolCallId;
				if (typeof callId === "string") {
					const start = (typeof data.startedAt === "string" ? toMs(data.startedAt) : undefined) ?? envelopeTs;
					if (start !== undefined) toolStarts.set(callId, { start, detail: toolStartDetail(data) });
				}
			} else if (entry.customType === "session_exit") {
				const recordedAt = (typeof data.recordedAt === "string" ? toMs(data.recordedAt) : undefined) ?? envelopeTs;
				const pendingIds = new Set<string>();
				if (Array.isArray(data.pendingToolCalls)) {
					for (const pending of data.pendingToolCalls) {
						if (!pending || typeof pending !== "object" || !("toolCallId" in pending)) continue;
						if (typeof pending.toolCallId === "string") pendingIds.add(pending.toolCallId);
					}
				}
				if (recordedAt !== undefined) {
					sessionExit = { recordedAt, pendingIds };
					markers.push({
						time: recordedAt,
						kind: "session_exit",
						label: typeof data.kind === "string" ? data.kind : "exit",
					});
				}
			}
			continue;
		}

		if (entry.type === "custom_message") {
			// Async-result deliveries persist as `custom_message` entries carrying `details.jobs[].jobId`.
			if (entry.customType === "async-result" && envelopeTs !== undefined && Array.isArray(entry.details?.jobs)) {
				for (const job of entry.details.jobs) {
					if (job && typeof job === "object" && "jobId" in job && typeof job.jobId === "string") {
						closeBackgroundJob(activeBackgroundJobs, job.jobId, envelopeTs);
					}
				}
			}
			continue;
		}

		if (entry.type === "compaction" && envelopeTs !== undefined) {
			markers.push({
				time: envelopeTs,
				kind: "compaction",
				label: `compaction ${compactTokens(entry.tokensBefore)}→${compactTokens(entry.tokensAfter)}`,
			});
			continue;
		}
		if (entry.type === "model_change" && envelopeTs !== undefined) {
			markers.push({ time: envelopeTs, kind: "model_change", label: String(entry.model ?? "model change") });
			continue;
		}
		if (entry.type === "mode_change" && envelopeTs !== undefined) {
			markers.push({ time: envelopeTs, kind: "mode_change", label: String(entry.mode ?? "mode change") });
			continue;
		}
		if (entry.type === "reset_boundary" && envelopeTs !== undefined) {
			markers.push({ time: envelopeTs, kind: "reset", label: "reset" });
			continue;
		}

		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;

		if (msg.role === "assistant") {
			requests++;
			// Mirror the db's unpriced predicate so the trace headline agrees
			// with Costs/Recent Requests: a zero that is unknown spend, not free.
			// Counted before the span-timing `continue` below so a fully
			// dateless entry still surfaces as N/A rather than vanishing.
			// Derive a missing total from the buckets via the shared ingest
			// helper, so a legacy entry with tokens but no total still
			// classifies as unpriced.
			const totalTokens = resolveUsageTotal(msg.usage);
			const costObj = msg.usage?.cost;
			const costTotal =
				typeof costObj?.total === "number" && Number.isFinite(costObj.total) ? costObj.total : undefined;
			if (totalTokens > 0 && (costTotal === undefined || costTotal === 0)) {
				const provider = typeof msg.provider === "string" ? msg.provider : "";
				const model = typeof msg.model === "string" ? msg.model : "";
				const peer = provider && model ? pricingPeerFor(provider, model) : undefined;
				if (peer) {
					const priced = peer.peers.some(peerProvider => {
						const ref = getBundledModel(peerProvider as GeneratedProvider, peer.peerId)?.cost;
						return ref && (ref.input !== 0 || ref.output !== 0 || ref.cacheRead !== 0 || ref.cacheWrite !== 0);
					});
					if (!priced) unpricedRequests++;
				} else if (costObj == null && provider && model) {
					const hasTimestamp =
						(typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) && msg.timestamp > 0) ||
						envelopeTs !== undefined;
					if (!hasTimestamp && isScheduledCatalogModel(provider, model)) unpricedRequests++;
				}
			}
			let start = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
			let end =
				typeof msg.completedAt === "number" && Number.isFinite(msg.completedAt)
					? msg.completedAt
					: start !== undefined && typeof msg.duration === "number"
						? start + msg.duration
						: undefined;
			if (start === undefined) {
				const fallbackEnd = end ?? envelopeTs;
				if (fallbackEnd === undefined) continue;
				end = fallbackEnd;
				start = end - (typeof msg.duration === "number" ? msg.duration : 0);
			}
			if (end === undefined) end = envelopeTs ?? start;
			end = Math.max(start, end);
			if (typeof msg.model === "string" && firstAssistantModel === null) firstAssistantModel = msg.model;

			const span: TraceSpan = {
				id: `${trackId}:${entry.id}`,
				kind: "model",
				start,
				end,
				label: headText(msg.model ?? "model", LABEL_MAX),
			};
			const detail = contentHead(msg.content, DETAIL_MAX);
			if (detail) span.detail = detail;
			if (entry.id) span.entryId = entry.id;
			if (typeof msg.model === "string") span.model = msg.model;
			if (totalTokens > 0) span.tokens = totalTokens;

			if (costTotal !== undefined) span.cost = costTotal;
			if (typeof msg.ttft === "number") span.ttft = msg.ttft;
			if (msg.stopReason === "error" || msg.errorMessage) span.isError = true;
			spans.push(span);
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (!block || typeof block !== "object" || !("type" in block) || block.type !== "toolCall") continue;
					if (!("id" in block) || typeof block.id !== "string") continue;
					if (!("name" in block) || typeof block.name !== "string") continue;
					pendingTools.push({
						callId: block.id,
						name: block.name,
						argsPreview: argsPreview("arguments" in block ? block.arguments : undefined),
						assistantEntryId: entry.id ?? "",
						modelEnd: end,
					});
				}
			}
			continue;
		}

		if (msg.role === "toolResult") {
			if (typeof msg.toolCallId !== "string") continue;
			const end = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : envelopeTs;
			if (end === undefined) continue;
			toolResults.set(msg.toolCallId, {
				end,
				isError: msg.isError === true,
				entryId: entry.id,
				toolName: msg.toolName ?? "tool",
			});

			const details = msg.details;
			const asyncInfo = details?.async;
			if (
				asyncInfo &&
				typeof asyncInfo === "object" &&
				"state" in asyncInfo &&
				asyncInfo.state === "running" &&
				"jobId" in asyncInfo &&
				typeof asyncInfo.jobId === "string"
			) {
				const job: PendingBackgroundJob = {
					jobId: asyncInfo.jobId,
					start: end,
					label: headText(`${msg.toolName ?? "tool"} job`, LABEL_MAX),
					entryId: entry.id,
				};
				backgroundJobs.push(job);
				activeBackgroundJobs.set(job.jobId, job);
			}
			// A `wait` (`details.jobs`) or proc:// cancel (`details.proc.jobs`) that reports a settled
			// job replaces its async-result delivery, so the job closes when it settled, or at this result.
			const proc = details?.proc;
			const reportedJobs =
				details?.op === "wait"
					? details.jobs
					: proc && typeof proc === "object" && "op" in proc && proc.op === "cancel" && "jobs" in proc
						? proc.jobs
						: undefined;
			if (Array.isArray(reportedJobs)) {
				for (const job of reportedJobs) {
					if (
						job &&
						typeof job === "object" &&
						"id" in job &&
						typeof job.id === "string" &&
						"status" in job &&
						typeof job.status === "string" &&
						SETTLED_JOB_STATUSES[job.status] === true
					) {
						const settledAt =
							"settledAtMs" in job && typeof job.settledAtMs === "number" && Number.isFinite(job.settledAtMs)
								? Math.min(job.settledAtMs, end)
								: end;
						closeBackgroundJob(activeBackgroundJobs, job.id, settledAt);
					}
				}
			}
			if (msg.toolName === "task" && Array.isArray(details?.results)) {
				for (const result of details.results) {
					if (!result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string")
						continue;
					taskResults.push({
						childId: result.id,
						agent: "agent" in result && typeof result.agent === "string" ? result.agent : undefined,
						task: "task" in result && typeof result.task === "string" ? result.task : undefined,
						durationMs:
							"durationMs" in result && typeof result.durationMs === "number" ? result.durationMs : undefined,
						resultEntryId: entry.id ?? "",
						toolSpanEnd: end,
					});
				}
			}
			continue;
		}

		if (msg.role === "user" && msg.synthetic !== true) {
			const time = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : envelopeTs;
			if (time === undefined) continue;
			turns.push({
				time,
				label: contentHead(msg.content, LABEL_MAX) ?? "user",
				entryId: entry.id,
			});
		}
	}

	// Tool spans: join call blocks with start markers and results.
	for (const pending of pendingTools) {
		const marker = toolStarts.get(pending.callId);
		const result = toolResults.get(pending.callId);
		const start = marker?.start ?? pending.modelEnd;
		let end: number;
		let unterminated = false;
		if (result) {
			end = result.end;
		} else if (sessionExit?.pendingIds.has(pending.callId)) {
			end = sessionExit.recordedAt;
			unterminated = true;
		} else {
			end = lastChainTs || start;
			unterminated = true;
		}
		const span: TraceSpan = {
			id: `${trackId}:${pending.assistantEntryId}:${pending.callId}`,
			kind: "tool",
			start,
			end: Math.max(start, end),
			label: headText(pending.name, LABEL_MAX),
			toolCallId: pending.callId,
		};
		const detail = marker?.detail ?? pending.argsPreview;
		if (detail) span.detail = detail;
		const entryId = result?.entryId ?? pending.assistantEntryId;
		if (entryId) span.entryId = entryId;
		if (result?.isError) span.isError = true;
		if (unterminated) span.unterminated = true;
		spans.push(span);
	}

	// Background spans: opened by an async-running tool result, closed by the async-result delivery.
	for (const [backgroundIndex, job] of backgroundJobs.entries()) {
		const end = job.end ?? (lastChainTs || job.start);
		const span: TraceSpan = {
			id: `${trackId}:bg:${backgroundIndex}:${job.jobId}`,
			kind: "background",
			start: job.start,
			end: Math.max(job.start, end),
			label: job.label,
		};
		if (job.entryId) span.entryId = job.entryId;
		if (job.end === undefined) span.unterminated = true;
		spans.push(span);
	}

	// Turn spans: user message → max end of spans starting before the next turn.
	turns.sort((a, b) => a.time - b.time);
	for (let i = 0; i < turns.length; i++) {
		const turn = turns[i];
		const nextTime = i + 1 < turns.length ? turns[i + 1].time : Number.POSITIVE_INFINITY;
		let end = turn.time;
		for (const span of spans) {
			if (span.start >= turn.time && span.start < nextTime && span.end > end) end = span.end;
		}
		const span: TraceSpan = {
			id: `${trackId}:${turn.entryId ?? `turn${i}`}`,
			kind: "turn",
			start: turn.time,
			end,
			label: turn.label,
		};
		if (turn.entryId) span.entryId = turn.entryId;
		spans.push(span);
	}

	spans.sort((a, b) => a.start - b.start || a.end - b.end);
	markers.sort((a, b) => a.time - b.time);

	let firstActivity: number | undefined;
	let lastActivity: number | undefined;
	for (const span of spans) {
		if (firstActivity === undefined || span.start < firstActivity) firstActivity = span.start;
		if (lastActivity === undefined || span.end > lastActivity) lastActivity = span.end;
	}

	return {
		track: {
			id: trackId,
			parentId: parentTrackId,
			label: "",
			agent: initAgent,
			model: initModel ?? firstAssistantModel,
			file,
			spans,
			markers,
		},
		taskResults,
		requests,
		toolCalls: pendingTools.length,
		unpricedRequests,
		cwd,
		title: slotTitle ?? headerTitle,
		headerTs,
		firstActivity,
		lastActivity,
	};
}

// ---------------------------------------------------------------------------
// Recursive track tree

/** Strip the transcript extension (`.jsonl` / `.jsonl.gz`). */
function transcriptStem(file: string): string {
	return file.endsWith(".jsonl.gz") ? file.slice(0, -".jsonl.gz".length) : file.slice(0, -".jsonl".length);
}

/**
 * Build the track for one transcript and recurse into its artifacts directory.
 * Appends tracks to `out` in DFS order and places subagent spans on parents.
 */
async function buildTrackTree(
	file: string,
	trackId: string,
	parentTrackId: string | null,
	depth: number,
	visited: Set<string>,
	out: TraceTrack[],
	scans: TrackScan[],
): Promise<TrackScan | null> {
	if (visited.has(file)) return null;
	visited.add(file);

	let entries: SessionEntry[];
	try {
		entries = await readTranscriptEntries(file);
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}

	const scan = scanTranscript(entries, trackId, parentTrackId, file);
	out.push(scan.track);
	scans.push(scan);

	const childrenById = new Map<string, TrackScan>();
	if (depth < MAX_TRACK_DEPTH) {
		const artifactsDir = transcriptStem(file);
		let names: string[] = [];
		try {
			names = await fs.readdir(ioPath(artifactsDir));
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		names.sort();
		for (const name of names) {
			// `.jsonl.*.bak` backups fail both suffix checks and are skipped.
			if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.gz")) continue;
			if (isRunArtifactName(name)) continue;
			const lexicalChild = path.join(artifactsDir, name);
			const stem = path.basename(transcriptStem(lexicalChild));
			// Subagent files get the same containment check as the root: a link out of the sessions root is skipped.
			let childFile: string;
			try {
				childFile = resolveSessionPath(lexicalChild);
			} catch (err) {
				if (err instanceof TracePathError) continue;
				throw err;
			}
			const childTrackId = trackId === "main" ? stem : `${trackId}/${stem}`;
			const childScan = await buildTrackTree(childFile, childTrackId, trackId, depth + 1, visited, out, scans);
			if (!childScan) continue;
			const isAdvisor = stem === "__advisor" || stem.startsWith("__advisor.");
			childScan.track.label = isAdvisor
				? "Advisor"
				: headText(`${childScan.track.agent ?? "agent"} ${stem}`, LABEL_MAX);
			childrenById.set(stem, childScan);
		}
	}

	linkChildTracks(scan, childrenById);
	return scan;
}

/** Place child activity and structured task-result spans on their parent track. */
function linkChildTracks(scan: TrackScan, childrenById: ReadonlyMap<string, TrackScan>): void {
	const trackId = scan.track.id;
	// Subagent spans on this track, one per task SingleResult.
	const linkedChildren = new Set<string>();
	for (const result of scan.taskResults) {
		const child = childrenById.get(result.childId);
		if (child) linkedChildren.add(result.childId);
		let start: number;
		let end: number;
		if (child && child.firstActivity !== undefined && child.lastActivity !== undefined) {
			start = child.firstActivity;
			end = child.lastActivity;
		} else if (result.durationMs !== undefined) {
			start = result.toolSpanEnd - result.durationMs;
			end = result.toolSpanEnd;
		} else {
			continue;
		}
		const span: TraceSpan = {
			id: `${trackId}:${result.resultEntryId}:${result.childId}`,
			kind: "subagent",
			start,
			end: Math.max(start, end),
			label: headText(result.agent ?? result.childId, LABEL_MAX),
		};
		if (result.task) span.detail = headText(result.task, DETAIL_MAX);
		if (result.resultEntryId) span.entryId = result.resultEntryId;
		if (child) {
			span.childTrackId = child.track.id;
			if (child.track.model) span.model = child.track.model;
		}
		scan.track.spans.push(span);
	}
	// Children with no structured task result — async task jobs (results are
	// delivered as formatted text), crashed parents, advisors — still get a
	// parent span from their own activity bounds so the Agents lane shows them.
	for (const [stem, child] of childrenById) {
		if (linkedChildren.has(stem)) continue;
		if (child.firstActivity === undefined || child.lastActivity === undefined) continue;
		const span: TraceSpan = {
			id: `${trackId}:sub:${stem}`,
			kind: "subagent",
			start: child.firstActivity,
			end: Math.max(child.firstActivity, child.lastActivity),
			label: headText(child.track.agent ?? child.track.label, LABEL_MAX),
			childTrackId: child.track.id,
		};
		if (child.track.model) span.model = child.track.model;
		scan.track.spans.push(span);
	}
	scan.track.spans.sort((a, b) => a.start - b.start || a.end - b.end);
}

// ---------------------------------------------------------------------------
// Public surface

// Small LRU bounded by entries and spans, with single-flight builds. Keyed on
// the root file's mtime PLUS a fingerprint of the child-transcript SET under
// the root's artifacts tree (one cheap readdir+stat walk, no parse). A
// high-water mark alone is blind to deletions and to older-mtime
// replacements, so the fingerprint encodes every child's (name, mtimeMs)
// pair: any append, delete, rename, or content swap changes the key and the
// memo misses. Membership diffs are bounded (depth + file count caps) so a
// pathological artifacts tree cannot blow the key.
interface TraceMemoEntry {
	mtimeMs: number;
	/** Part of the identity: an append can keep the mtime (coarse clocks), and the ETag key includes the size. */
	rootSize: number;
	childFingerprint: string;
	trace: SessionTrace;
}

const TRACE_MEMO_MAX = 3;
const TRACE_MEMO_MAX_SPANS = 150_000;
const traceMemo = new Map<string, TraceMemoEntry & { spans: number }>();
const traceBuilds = new Map<string, Promise<SessionTrace>>();

/**
 * Fingerprint of the child-transcript set: per-directory file COUNT plus
 * sorted `name@mtimeMs` pairs, mirroring buildTrackTree's discovery (stats
 * only, no parse). The count makes an empty directory distinguishable from a
 * missing one and keeps renames visible. The walk is depth-capped; the raw
 * string still grows with child count, but the wire ETag hashes it, so a large
 * tree cannot inflate the request header. Best-effort: a raced gc deletion is
 * recorded as `name@gone` (which itself changes the fingerprint and misses the
 * memo — the safe direction).
 */
async function childTranscriptsFingerprint(rootFile: string, depth = 0): Promise<string> {
	if (depth > MAX_TRACK_DEPTH) return "";
	let names: string[] = [];
	try {
		names = await fs.readdir(ioPath(transcriptStem(rootFile)));
	} catch {
		return "";
	}
	names.sort();
	const dir = transcriptStem(rootFile);
	const transcriptNames = names.filter(
		name => (name.endsWith(".jsonl") || name.endsWith(".jsonl.gz")) && !isRunArtifactName(name),
	);
	const childParts = await Promise.all(
		transcriptNames.map(async name => {
			const childFile = path.join(dir, name);
			try {
				const stat = await fs.stat(ioPath(childFile));
				// Recurse like the builder (nested subagents), without parsing.
				const nested = await childTranscriptsFingerprint(childFile, depth + 1);
				return nested ? `${name}@${stat.mtimeMs},${name}/{${nested}}` : `${name}@${stat.mtimeMs}`;
			} catch {
				return `${name}@gone`;
			}
		}),
	);
	return [`n=${transcriptNames.length}`, ...childParts].join(",");
}

/** Freshness of a root trace: root mtime+size plus the child-transcript set fingerprint. */
export interface TraceFingerprint {
	rootMtimeMs: number;
	rootSize: number;
	childFingerprint: string;
}

/**
 * Compact wire ETag key. The raw child fingerprint is unbounded — a
 * subagent-heavy session can produce tens of kilobytes of `name@mtime` pairs.
 * Sending that string back in `If-None-Match` exceeds Bun's 16 KiB request
 * header limit (HTTP 431), so hash it to a fixed-size key first. Root size is
 * part of the key because a coarse mtime can miss an append.
 */
function traceEtagKey(rootMtimeMs: number, rootSize: number, childFingerprint: string): string {
	const digest = new Bun.CryptoHasher("sha256").update(childFingerprint).digest("hex");
	return `${rootMtimeMs}:${rootSize}:${digest}`;
}

/** Build the wire ETag from a fingerprint already computed by the caller. */
export function traceEtagForFingerprint(fingerprint: TraceFingerprint): string {
	return traceEtagKey(fingerprint.rootMtimeMs, fingerprint.rootSize, fingerprint.childFingerprint);
}

/** Stat the root and walk its child transcripts (readdir+stat, no parse). */
async function readTraceFingerprint(resolved: string): Promise<TraceFingerprint> {
	const stat = await fs.stat(ioPath(resolved));
	const childFingerprint = await childTranscriptsFingerprint(resolved);
	return { rootMtimeMs: stat.mtimeMs, rootSize: stat.size, childFingerprint };
}

/**
 * Freshness fingerprint for the trace ETag pre-check; `SessionTrace.etag` is
 * the compact `${rootMtimeMs}:${rootSize}:${digest}` key for an unraced build.
 * Returns undefined when the path is rejected or missing (the caller falls
 * through to the full build, which maps those to 400/404).
 */
export async function traceFingerprintForEtag(fileParam: string): Promise<TraceFingerprint | undefined> {
	try {
		return await readTraceFingerprint(resolveSessionPath(fileParam));
	} catch {
		return undefined;
	}
}

export function traceMemoKeysForTests(): string[] {
	return [...traceMemo.keys()];
}

/**
 * Assemble the full span tree for one root session transcript.
 * Throws {@link TracePathError} for paths outside the sessions root; ENOENT
 * passes through for the caller's 404 mapping. `fingerprint` may carry the
 * {@link traceFingerprintForEtag} value the caller just computed for the same
 * file (its ETag pre-check), sparing a second walk.
 */
export async function buildSessionTrace(fileParam: string, fingerprint?: TraceFingerprint): Promise<SessionTrace> {
	const resolved = resolveSessionPath(fileParam);
	const memo = traceMemo.get(resolved);
	// Pre-build child fingerprint on EVERY path (hit check and rebuild
	// alike): the post-build race guard compares against this, so a child
	// append landing mid-parse is detected even on first builds and
	// memo-less rebuilds, where no prior fingerprint exists to compare.
	const {
		rootMtimeMs,
		rootSize,
		childFingerprint: preChildFingerprint,
	} = fingerprint ?? (await readTraceFingerprint(resolved));
	if (memo && memo.mtimeMs === rootMtimeMs && memo.rootSize === rootSize) {
		// Equality, not <=: a LOWER mark (delete/older-mtime replace) is
		// also stale — only an identical child set may reuse the trace.
		if (preChildFingerprint === memo.childFingerprint) {
			traceMemo.delete(resolved);
			traceMemo.set(resolved, memo);
			return memo.trace;
		}
	}

	const buildKey = `${resolved}\n${rootMtimeMs}\n${rootSize}\n${preChildFingerprint}`;
	const pending = traceBuilds.get(buildKey);
	if (pending) return pending;
	const build = (async () => {
		const tracks: TraceTrack[] = [];
		const scans: TrackScan[] = [];
		const rootScan = await buildTrackTree(resolved, "main", null, 0, new Set(), tracks, scans);
		if (!rootScan) {
			throw Object.assign(new Error(`ENOENT: session not found: ${resolved}`), { code: "ENOENT" });
		}
		// Re-collect the fingerprint AFTER the parse: a child append landing
		// between the pre-build check and now would otherwise be baked into
		// neither the trace nor the key.
		const childFingerprint = await childTranscriptsFingerprint(resolved);
		// Root rewritten mid-build: same no-cache rule as the child race below.
		const rootAfter = await fs.stat(ioPath(resolved)).catch(() => null);
		const rootChanged = rootAfter?.mtimeMs !== rootMtimeMs || rootAfter?.size !== rootSize;
		const raced = childFingerprint !== preChildFingerprint;
		// Raced builds keep the PRE-build fingerprint as their ETag: the parsed
		// bytes predate the racy write, so claiming the post-write state would
		// 304 stale forever when that write was the child's last. The pre-build
		// key guarantees the next conditional poll misses (filesystem moved on)
		// and rebuilds — at most one stale response per race, never an
		// indefinitely cached one. Unraced builds use the post-build key, which
		// equals the pre-build key by construction.
		const etagFingerprint = raced || rootChanged ? preChildFingerprint : childFingerprint;
		const trace = assembleSessionTrace(
			rootScan,
			tracks,
			scans,
			rootMtimeMs,
			traceEtagKey(rootMtimeMs, rootSize, etagFingerprint),
		);
		if (!raced && !rootChanged) {
			const spans = tracks.reduce((sum, track) => sum + track.spans.length, 0);
			traceMemo.delete(resolved);
			traceMemo.set(resolved, { mtimeMs: rootMtimeMs, rootSize, childFingerprint, trace, spans });
			let totalSpans = [...traceMemo.values()].reduce((sum, entry) => sum + entry.spans, 0);
			while (traceMemo.size > 1 && (traceMemo.size > TRACE_MEMO_MAX || totalSpans > TRACE_MEMO_MAX_SPANS)) {
				const oldest = traceMemo.keys().next().value!;
				totalSpans -= traceMemo.get(oldest)!.spans;
				traceMemo.delete(oldest);
			}
		}
		return trace;
	})().finally(() => traceBuilds.delete(buildKey));
	traceBuilds.set(buildKey, build);
	return build;
}

/** Header metadata used by snapshot traces, including journals without a schema version. */
export interface TraceSnapshotHeader {
	timestamp?: string;
	cwd?: string;
	title?: string;
}

/** The journal data for one embedded transcript; its header may be stored separately. */
export interface SessionTraceSnapshot {
	header?: TraceSnapshotHeader | null;
	entries: readonly SessionEntry[];
}

/** A collected child transcript, keyed by its slash-joined path from the root. */
export interface SubSessionTraceSnapshot extends SessionTraceSnapshot {
	parent: string | null;
}

/**
 * Assemble an offline trace using the same timing joins and rollups as the live
 * filesystem builder. Only supplied snapshots participate: no filesystem, DB,
 * network, or wall-clock reads. Track files are snapshot keys, never disk paths.
 *
 * Missing parent transcripts attach their readable descendants to main. Unlike
 * filesystem discovery, already-collected snapshots need no depth limit.
 * `mtimeMs` is the root's last activity (or header time, then 0); the constant
 * `etag` identifies a snapshot, not a conditional HTTP response.
 */
export function buildSessionTraceFromSnapshots(
	root: SessionTraceSnapshot,
	subSessions?: Readonly<Record<string, SubSessionTraceSnapshot>>,
): SessionTrace {
	const children = new Map<string | null, Array<[string, SubSessionTraceSnapshot]>>();
	if (subSessions) {
		for (const key of Object.keys(subSessions).sort()) {
			const snapshot = subSessions[key];
			const parent =
				snapshot.parent !== null && Object.hasOwn(subSessions, snapshot.parent) ? snapshot.parent : null;
			const siblings = children.get(parent);
			if (siblings) siblings.push([key, snapshot]);
			else children.set(parent, [[key, snapshot]]);
		}
	}

	const tracks: TraceTrack[] = [];
	const scans: TrackScan[] = [];
	const visit = (snapshot: SessionTraceSnapshot, key: string, parentId: string | null): TrackScan => {
		const scan = scanTranscript(snapshot.entries, key, parentId, key, snapshot.header);
		tracks.push(scan.track);
		scans.push(scan);
		const childrenById = new Map<string, TrackScan>();
		for (const [childKey, childSnapshot] of children.get(parentId === null ? null : key) ?? []) {
			const child = visit(childSnapshot, childKey, key);
			const stem = childKey.slice(childKey.lastIndexOf("/") + 1);
			child.track.label =
				stem === "__advisor" || stem.startsWith("__advisor.")
					? "Advisor"
					: headText(`${child.track.agent ?? "agent"} ${stem}`, LABEL_MAX);
			childrenById.set(stem, child);
		}
		linkChildTracks(scan, childrenById);
		return scan;
	};
	const rootScan = visit(root, "main", null);
	return assembleSessionTrace(rootScan, tracks, scans, rootScan.lastActivity ?? rootScan.headerTs ?? 0, "snapshot");
}

/** Shared aggregation after either filesystem discovery or snapshot traversal. */
function assembleSessionTrace(
	rootScan: TrackScan,
	tracks: TraceTrack[],
	scans: TrackScan[],
	rootMtimeMs: number,
	etag: string,
): SessionTrace {
	rootScan.track.label = "Main";

	let startedAt: number | undefined;
	let endedAt: number | undefined;
	const intervals: Array<[number, number]> = [];
	let toolCalls = 0;
	let requests = 0;
	let totalTokens = 0;
	let costTotal = 0;
	let unpricedRequests = 0;
	const toolStats = new Map<string, TraceToolStat>();

	for (const scan of scans) {
		requests += scan.requests;
		toolCalls += scan.toolCalls;
		unpricedRequests += scan.unpricedRequests;
		for (const span of scan.track.spans) {
			intervals.push([span.start, span.end]);
			if (startedAt === undefined || span.start < startedAt) startedAt = span.start;
			if (endedAt === undefined || span.end > endedAt) endedAt = span.end;
			if (span.kind === "model") {
				if (span.tokens) totalTokens += span.tokens;
				if (span.cost) costTotal += span.cost;
			} else if (span.kind === "tool") {
				const duration = span.end - span.start;
				const agg = toolStats.get(span.label);
				if (agg) {
					agg.calls++;
					if (span.isError) agg.errors++;
					agg.totalMs += duration;
					if (duration > agg.maxMs) agg.maxMs = duration;
				} else {
					toolStats.set(span.label, {
						tool: span.label,
						calls: 1,
						errors: span.isError ? 1 : 0,
						totalMs: duration,
						maxMs: duration,
					});
				}
			}
		}
	}

	let modelMs = 0;
	let toolMs = 0;
	let turns = 0;
	for (const span of rootScan.track.spans) {
		if (span.kind === "model") modelMs += span.end - span.start;
		else if (span.kind === "tool") toolMs += span.end - span.start;
		else if (span.kind === "turn") turns++;
	}

	const start = startedAt ?? rootScan.headerTs ?? rootMtimeMs;
	const end = endedAt ?? start;
	const wallMs = end - start;

	const summary: TraceSummary = {
		wallMs,
		modelMs,
		toolMs,
		idleMs: Math.max(0, wallMs - unionLength(intervals)),
		turns,
		requests,
		toolCalls,
		subagents: tracks.length - 1,
		totalTokens,
		costTotal,
		unpricedRequests,
		toolStats: [...toolStats.values()].sort((a, b) => b.totalMs - a.totalMs),
	};

	return {
		file: rootScan.track.file,
		title: rootScan.title,
		cwd: rootScan.cwd,
		startedAt: start,
		endedAt: end,
		mtimeMs: rootMtimeMs,
		etag,
		tracks,
		summary,
	};
}

/** Fetch one full journal entry by id from a transcript, for the span drawer. */
export async function getTraceEntry(fileParam: string, entryId: string): Promise<SessionEntry | null> {
	const resolved = resolveSessionPath(fileParam);
	let bytes: Uint8Array;
	try {
		bytes = await readTranscript(resolved);
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
	for (const entry of parseAllSessionEntries(bytes)) {
		if ("id" in entry && entry.id === entryId) return entry;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Session list

export interface SessionMetadata {
	title: string | null;
	cwd: string | null;
	sessionId: string | null;
	firstMessage: string | null;
	parentSession: string | null;
	continuationOf: string | null;
	missing: boolean;
	/** From the session header; absent (older transcripts) means interactive. */
	runKind: Exclude<RunKind, "subagent">;
}

export const METADATA_CACHE_MAX = 4096;
export const metadataCacheSizeForTests = (): number => metadataCache.size;
const metadataCache = new Map<string, SessionMetadata & { mtimeMs: number }>();

/** Read enough decompressed transcript bytes to cover the title slot and session header. */
async function readSessionMetadataHead(file: string, limit = TITLE_SCAN_BYTES): Promise<string> {
	return withTranscript(file, async handle => {
		if (!file.endsWith(".gz"))
			return new TextDecoder().decode(await handle.readRange(0, Math.min(limit, handle.size)));
		const reader = new Blob([await handle.readAll()])
			.stream()
			.pipeThrough(new DecompressionStream("gzip"))
			.getReader();
		const decoder = new TextDecoder();
		let remaining = limit;
		let head = "";
		try {
			while (remaining > 0) {
				const { done, value } = await reader.read();
				if (done) {
					head += decoder.decode();
					break;
				}
				const chunk = value.subarray(0, remaining);
				remaining -= chunk.byteLength;
				head += decoder.decode(chunk, { stream: remaining > 0 && chunk.byteLength === value.byteLength });
				if (chunk.byteLength < value.byteLength) break;
			}
		} finally {
			await reader.cancel();
		}
		return head;
	});
}

interface SubagentMetadata {
	endedAt: number;
	mtimeMs: number;
	agent: string | null;
	title: string | null;
}

const subagentMetadata = new Map<string, SubagentMetadata>();

/** Compact child rollups for the old-sessions expansion. */
export async function listSessionSubagents(fileParam: string, parentLive = false) {
	const root = resolveSessionPath(fileParam);
	await fs.stat(ioPath(root));
	const database = await initDb();
	const prefix = `${transcriptStem(root)}${path.sep}`;
	const rows = getSessionRollups()
		.filter(row => row.sessionFile.startsWith(prefix))
		.sort((a, b) => a.startedAt - b.startedAt || a.sessionFile.localeCompare(b.sessionFile))
		.slice(0, 50);
	const now = Date.now();
	return Promise.all(
		rows.map(async row => {
			const stat = await fs.stat(ioPath(row.sessionFile)).catch(() => null);
			const mtimeMs = stat?.mtimeMs ?? 0;
			let metadata = subagentMetadata.get(row.sessionFile);
			if (!metadata || metadata.endedAt !== row.endedAt || metadata.mtimeMs !== mtimeMs) {
				let agent: string | null = null;
				let title: string | null = null;
				if (stat) {
					const head = await readSessionMetadataHead(row.sessionFile, 8192);
					for (const line of head.split("\n")) {
						try {
							const entry = JSON.parse(line) as EntryView & { task?: unknown };
							if (entry.type === "session_init") {
								if (typeof entry.agent === "string") agent = headText(entry.agent, 80);
								if (typeof entry.task === "string") title = headText(entry.task, 120);
							}
							if ((entry.type === "session" || entry.type === "title") && typeof entry.title === "string")
								title = headText(entry.title, 120);
						} catch {
							// A partial final line is expected for the bounded head.
						}
					}
				}
				metadata = { endedAt: row.endedAt, mtimeMs, agent, title };
				if (subagentMetadata.size >= 1000) subagentMetadata.clear();
				subagentMetadata.set(row.sessionFile, metadata);
			}
			const last = database
				.query(
					"SELECT entry_id AS entryId, stop_reason AS stopReason, stop_reason_present AS stopReasonPresent FROM messages WHERE session_file = ? AND usage_purpose IS NULL ORDER BY timestamp DESC, id DESC LIMIT 1",
				)
				.get(row.sessionFile) as { entryId: string; stopReason: string; stopReasonPresent: number | null } | null;
			const errors = database
				.query("SELECT COUNT(*) AS n FROM tool_calls WHERE session_file = ? AND is_error = 1")
				.get(row.sessionFile) as { n: number };
			const pendingRow =
				last?.stopReason === "toolUse"
					? (database
							.query(
								"SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE result_chars IS NULL) AS n FROM tool_calls WHERE session_file = ? AND entry_id = ?",
							)
							.get(row.sessionFile, last.entryId) as { n: number; total: number })
					: null;
			const pending = pendingRow !== null && (pendingRow.total === 0 || pendingRow.n > 0);
			const unfinished = !last || last.stopReasonPresent === 0 || pending;
			const status =
				unfinished && (parentLive || now - mtimeMs < 60_000)
					? "running"
					: last?.stopReasonPresent === 0 || last?.stopReasonPresent === null
						? "unknown"
						: last?.stopReason === "stop"
							? "done"
							: ["aborted", "length", "error"].includes(last?.stopReason ?? "") || pending
								? "cut_off"
								: "unknown";
			return {
				id: headText(path.relative(prefix, transcriptStem(row.sessionFile)), 120),
				agent: metadata.agent,
				title: metadata.title,
				models: (row.models?.split(",") ?? []).slice(0, 4).map(model => headText(model, 60)),
				startedAt: row.startedAt,
				endedAt: row.endedAt,
				durationMs: Math.max(0, row.endedAt - row.startedAt),
				costTotal: row.costTotal,
				requests: row.requests,
				status,
				toolErrors: errors.n,
			};
		}),
	);
}

const sessionUuid = (value: string | undefined): string | null =>
	value?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]?.toLowerCase() ?? null;

/** Read list metadata from the transcript head (cached per file mtime). */
export async function readSessionMetadata(file: string, knownMtime?: number): Promise<SessionMetadata> {
	let mtimeMs = knownMtime;
	const metadata: SessionMetadata = {
		title: null,
		cwd: null,
		sessionId: sessionUuid(path.basename(file)),
		firstMessage: null,
		parentSession: null,
		continuationOf: null,
		missing: false,
		runKind: "interactive",
	};
	if (mtimeMs === undefined) {
		try {
			mtimeMs = (await fs.stat(ioPath(file))).mtimeMs;
		} catch {
			return { ...metadata, missing: true };
		}
	}
	const cached = metadataCache.get(file);
	if (cached && cached.mtimeMs === mtimeMs) return cached;
	let titleSeen = false;
	try {
		const head = await readSessionMetadataHead(file);
		const lines = head.split("\n");
		for (const [index, line] of lines.entries()) {
			let parsed: EntryView;
			try {
				parsed = JSON.parse(line) as EntryView;
			} catch {
				if (!metadata.firstMessage && index === lines.length - 1 && Buffer.byteLength(head) >= TITLE_SCAN_BYTES) {
					// Only recover from a truncated user-message record; never treat a partial header as a message.
					const match =
						/^\s*\{[^]*?"type"\s*:\s*"message"[^]*?"message"\s*:\s*\{[^]*?"role"\s*:\s*"user"[^]*?(?:"content"\s*:\s*"|"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*")((?:\\.|[^"\\])*)/.exec(
							line,
						);
					if (match) {
						let prefix = match[1];
						// The bound can split a JSON escape. Drop only the incomplete suffix.
						for (let i = 0; i < 6; i++) {
							try {
								metadata.firstMessage = (JSON.parse(`"${prefix}"`) as string).trim().slice(0, 120) || null;
								break;
							} catch {
								prefix = prefix.slice(0, -1);
							}
						}
					}
				}
				continue;
			}
			if (parsed.type === "title" && typeof parsed.title === "string") {
				metadata.title = parsed.title.trim() || null;
				titleSeen = true;
			} else if (parsed.type === "session") {
				if (!titleSeen && typeof parsed.title === "string") metadata.title = parsed.title.trim() || null;
				if (typeof parsed.cwd === "string") metadata.cwd = parsed.cwd;
				metadata.sessionId = sessionUuid(parsed.id) ?? metadata.sessionId;
				metadata.parentSession = sessionUuid(parsed.parentSession);
				metadata.continuationOf = sessionUuid(parsed.continuationOf);
				if (parsed.runKind === "print" || parsed.runKind === "rpc") metadata.runKind = parsed.runKind;
			} else if (!metadata.firstMessage && parsed.type === "message" && parsed.message?.role === "user") {
				const content = parsed.message.content;
				const text =
					typeof content === "string"
						? content
						: Array.isArray(content)
							? content
									.filter(part => part?.type === "text" && typeof part.text === "string")
									.map(part => part.text)
									.join(" ")
							: "";
				metadata.firstMessage = text.trim().slice(0, 120) || null;
			}
		}
	} catch (err) {
		if (isEnoent(err)) metadata.missing = true;
	}
	metadataCache.delete(file);
	metadataCache.set(file, { ...metadata, mtimeMs });
	while (metadataCache.size > METADATA_CACHE_MAX) metadataCache.delete(metadataCache.keys().next().value!);
	return metadata;
}

interface SummaryFold extends SessionSummary {
	modelSet: Set<string>;
}
/** Parse the ms timestamp from a session basename (`2026-09-01T10-24-49-741Z_<uuid>.jsonl`). */
export function basenameTimestamp(base: string): number | undefined {
	const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(base);
	if (!match) return undefined;
	const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Root session transcripts found on disk, newest-first by mtime. Lets the
 * Traces list include sessions the sync pass hasn't indexed yet (most
 * importantly the currently running one).
 */
// Keep the disk sweep briefly to avoid repeated filesystem traversal.
let diskRootsMemo:
	| {
			atMs: number;
			sessionsDir: string;
			roots: Array<{ file: string; mtimeMs: number; startedAt: number }>;
	  }
	| undefined;
const DISK_ROOTS_TTL_MS = 5_000;

async function scanDiskRoots(): Promise<Array<{ file: string; mtimeMs: number; startedAt: number }>> {
	const now = Date.now();
	const sessionsDir = getSessionsDir();
	const memo = diskRootsMemo;
	if (memo && memo.sessionsDir === sessionsDir && now - memo.atMs < DISK_ROOTS_TTL_MS) {
		return memo.roots;
	}
	let projects: string[] = [];
	try {
		projects = await fs.readdir(ioPath(sessionsDir));
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const roots: Array<{ file: string; mtimeMs: number; startedAt: number }> = [];
	await Promise.all(
		projects.map(async project => {
			let names: string[] = [];
			try {
				names = await fs.readdir(ioPath(path.join(sessionsDir, project)));
			} catch {
				return; // Not a directory or unreadable — skip.
			}
			await Promise.all(
				names.map(async name => {
					if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.gz")) return;
					const file = path.join(sessionsDir, project, name);
					try {
						const stat = await fs.stat(ioPath(file));
						roots.push({ file, mtimeMs: stat.mtimeMs, startedAt: basenameTimestamp(name) ?? stat.mtimeMs });
					} catch {
						// Raced with gc — skip.
					}
				}),
			);
		}),
	);
	roots.sort((a, b) => b.mtimeMs - a.mtimeMs);
	diskRootsMemo = { atMs: Date.now(), sessionsDir, roots };
	return roots;
}
let rollupMemo: { sessionsDir: string; version: number; rows: Map<string, SummaryFold> } | undefined;

/**
 * List root sessions for the Traces section, folding every synced child
 * transcript (subagents, advisors) into its root row.
 */
export async function listSessionSummaries(
	limit = 200,
	q?: string,
	options: SessionListOptions = {},
): Promise<SessionSummary[]> {
	// The Traces page may be the first thing a dashboard serves.
	await initDb();
	if (options.kind === "subagent") return listSubagentRuns(limit, q, options);
	if (options.kind) return listRootRuns(limit, q, options);
	// All runs: roots (parent-inclusive totals) plus each subagent as its own row, flagged `countedInParent` so a
	// consumer summing the list skips it. The best `limit` of the union lie within the best `limit` of each part.
	const [roots, children] = await Promise.all([listRootRuns(limit, q, options), listSubagentRuns(limit, q, options)]);
	return [...roots, ...children]
		.sort((a, b) => b.endedAt - a.endedAt || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
		.slice(0, limit);
}

interface SessionListOptions {
	before?: number;
	beforeFile?: string;
	after?: number;
	folder?: string;
	version?: number;
	/** Only runs of this kind. `subagent` lists each child transcript as its own row under its parent. */
	kind?: RunKind;
}

async function listRootRuns(
	limit: number,
	q: string | undefined,
	options: SessionListOptions,
): Promise<SessionSummary[]> {
	const sessionsDir = getSessionsDir();
	const cached =
		options.version !== undefined && rollupMemo?.version === options.version && rollupMemo.sessionsDir === sessionsDir
			? rollupMemo.rows
			: undefined;
	const byRoot = cached ? new Map([...cached].map(([key, row]) => [key, { ...row }])) : new Map<string, SummaryFold>();

	if (!cached)
		for (const row of getSessionRollups()) {
			const rel = path.relative(sessionsDir, row.sessionFile);
			if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
			const segments = rel.split(path.sep);
			if (segments.length < 2) continue;
			const isChild = segments.length > 2;
			const rootFile = isChild ? path.join(sessionsDir, segments[0], `${segments[1]}.jsonl`) : row.sessionFile;

			const key = transcriptStem(rootFile);
			let fold = byRoot.get(key);
			if (!fold) {
				fold = {
					file: rootFile,
					folder: extractFolderFromPath(rootFile),
					title: null,
					sessionId: null,
					cwd: null,
					firstMessage: null,
					parentSession: null,
					continuationOf: null,
					runKind: "interactive",
					countedInParent: false,
					missing: true,
					startedAt: row.startedAt,
					endedAt: row.endedAt,
					requests: 0,
					toolCalls: 0,
					subagents: 0,
					totalTokens: 0,
					costTotal: 0,
					unpricedRequests: 0,
					models: [],
					modelSet: new Set(),
				};
				byRoot.set(key, fold);
			}
			fold.requests += row.requests;
			fold.toolCalls += row.toolCalls;
			if (isChild) fold.subagents++;
			if (row.startedAt < fold.startedAt) fold.startedAt = row.startedAt;
			if (row.endedAt > fold.endedAt) fold.endedAt = row.endedAt;
			fold.totalTokens += row.totalTokens ?? 0;
			fold.costTotal += row.costTotal ?? 0;
			fold.unpricedRequests += row.unpricedRequests ?? 0;
			if (row.models) {
				for (const model of row.models.split(",")) {
					if (model) fold.modelSet.add(model);
				}
			}
		}
	if (!cached && options.version !== undefined) {
		rollupMemo = {
			sessionsDir,
			version: options.version,
			rows: new Map([...byRoot].map(([key, row]) => [key, { ...row }])),
		};
	}

	// Fold in on-disk roots the sync pass hasn't indexed yet, so the currently
	// running session shows up without a manual Sync.
	const roots = await scanDiskRoots();
	const mtimes = new Map(roots.map(root => [root.file, root.mtimeMs]));
	for (const root of roots) {
		const key = transcriptStem(root.file);
		const existing = byRoot.get(key);
		if (existing) {
			if ((existing.file.endsWith(".gz") && !root.file.endsWith(".gz")) || !mtimes.has(existing.file))
				existing.file = root.file;
			// Live sessions keep writing after the last sync; sort by real recency.
			if (root.mtimeMs > existing.endedAt) existing.endedAt = root.mtimeMs;
			continue;
		}
		byRoot.set(key, {
			file: root.file,
			folder: extractFolderFromPath(root.file),
			title: null,
			sessionId: null,
			cwd: null,
			firstMessage: null,
			parentSession: null,
			continuationOf: null,
			runKind: "interactive",
			countedInParent: false,
			missing: false,
			startedAt: root.startedAt,
			endedAt: root.mtimeMs,
			requests: 0,
			toolCalls: 0,
			subagents: 0,
			totalTokens: 0,
			costTotal: 0,
			unpricedRequests: 0,
			models: [],
			modelSet: new Set(),
		});
	}

	let folds = [...byRoot.values()].sort(
		(a, b) => b.endedAt - a.endedAt || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
	);
	if (options.before !== undefined) {
		folds = folds.filter(
			row =>
				row.endedAt < options.before! ||
				(row.endedAt === options.before && options.beforeFile !== undefined && row.file > options.beforeFile),
		);
	}
	if (options.after !== undefined) folds = folds.filter(row => row.endedAt >= options.after!);
	const needsAllMetadata = Boolean(q?.trim() || options.folder || options.kind);
	if (!needsAllMetadata) folds = folds.slice(0, limit);
	await Promise.all(
		folds.map(async fold => {
			const metadata = await readSessionMetadata(fold.file, mtimes.get(fold.file));
			Object.assign(fold, metadata);
			fold.folder = metadata.cwd ?? extractFolderFromPath(fold.file);
			fold.models = [...fold.modelSet].sort();
		}),
	);
	let rows: SessionSummary[] = folds.map(({ modelSet: _modelSet, ...summary }) => summary);
	if (options.folder) rows = rows.filter(row => row.folder.startsWith(options.folder!));
	if (options.kind) rows = rows.filter(row => row.runKind === options.kind);
	if (q?.trim()) {
		const needle = q.trim().toLowerCase();
		rows = rows.filter(row =>
			[row.title, row.firstMessage, row.folder, path.basename(row.file)].some(value =>
				value?.toLowerCase().includes(needle),
			),
		);
	}
	return rows.slice(0, limit);
}

/**
 * Subagent runs as their own rows: one per child transcript, with `parentSession` set to the root session's id.
 * Their cost is also inside the root row (see the fold above), so a subagent row is a breakdown, not an addition.
 */
async function listSubagentRuns(
	limit: number,
	q: string | undefined,
	options: { before?: number; beforeFile?: string; after?: number; folder?: string },
): Promise<SessionSummary[]> {
	const sessionsDir = getSessionsDir();
	const children: Array<{ row: ReturnType<typeof getSessionRollups>[number]; rootFile: string }> = [];
	for (const row of getSessionRollups()) {
		const rel = path.relative(sessionsDir, row.sessionFile);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
		const segments = rel.split(path.sep);
		if (segments.length <= 2) continue;
		children.push({ row, rootFile: path.join(sessionsDir, segments[0], `${segments[1]}.jsonl`) });
	}
	let rows = children.sort(
		(a, b) => b.row.endedAt - a.row.endedAt || (a.row.sessionFile < b.row.sessionFile ? -1 : 1),
	);
	if (options.before !== undefined) {
		rows = rows.filter(
			({ row }) =>
				row.endedAt < options.before! ||
				(row.endedAt === options.before &&
					options.beforeFile !== undefined &&
					row.sessionFile > options.beforeFile),
		);
	}
	if (options.after !== undefined) rows = rows.filter(({ row }) => row.endedAt >= options.after!);
	const needsAllMetadata = Boolean(q?.trim() || options.folder);
	if (!needsAllMetadata) rows = rows.slice(0, limit);
	const rootIds = new Map<string, Promise<string | null>>();
	const rootId = (file: string) => {
		let id = rootIds.get(file);
		if (!id) {
			id = readSessionMetadata(file).then(meta => meta.sessionId);
			rootIds.set(file, id);
		}
		return id;
	};
	let summaries = await Promise.all(
		rows.map(async ({ row, rootFile }): Promise<SessionSummary> => {
			const [metadata, parent] = await Promise.all([readSessionMetadata(row.sessionFile), rootId(rootFile)]);
			return {
				file: row.sessionFile,
				folder: metadata.cwd ?? extractFolderFromPath(rootFile),
				title: metadata.title,
				sessionId: metadata.sessionId,
				cwd: metadata.cwd,
				firstMessage: metadata.firstMessage,
				parentSession: parent,
				continuationOf: metadata.continuationOf,
				missing: metadata.missing,
				runKind: "subagent",
				countedInParent: true,
				startedAt: row.startedAt,
				endedAt: row.endedAt,
				requests: row.requests,
				toolCalls: row.toolCalls,
				subagents: 0,
				totalTokens: row.totalTokens ?? 0,
				costTotal: row.costTotal ?? 0,
				unpricedRequests: row.unpricedRequests ?? 0,
				models: row.models ? row.models.split(",").filter(Boolean).sort() : [],
			};
		}),
	);
	if (options.folder) summaries = summaries.filter(row => row.folder.startsWith(options.folder!));
	if (q?.trim()) {
		const needle = q.trim().toLowerCase();
		summaries = summaries.filter(row =>
			[row.title, row.firstMessage, row.folder, path.basename(row.file)].some(value =>
				value?.toLowerCase().includes(needle),
			),
		);
	}
	return summaries.slice(0, limit);
}

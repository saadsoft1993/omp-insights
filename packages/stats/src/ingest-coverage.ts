/**
 * Transcripts the sync could not fully read, for the digest's Coverage section (PRD B5, AC-6.8).
 * Held in memory, and the corruption found in a transcript is also stored with its parser cursor (`file_offsets.coverage`)
 * so a restart that skips the unchanged file restores it. A file that could not be read has no cursor and is recorded
 * again on the first pass. Only the file name is kept, never a path or content; a read failure is kept as a bounded
 * classification, never the raw exception text.
 *
 * Two different things are listed: a transcript that could not be read at all, and one with complete lines that are
 * not valid JSON (corruption). A final unterminated line is a write in progress and never makes a file listed; the
 * flag is kept only to tell the two apart for a file that is listed for other reasons.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { TranscriptCorruption } from "./parser";
import type { ParseFailureDetail, ParseFailureKind } from "./shared-types";

/** Names listed in one answer; the count is always exact. */
const MAX_LISTED = 50;

interface Failure {
	name: string;
	malformedLines: number;
	incompleteTrailing: boolean;
	error: ParseFailureKind | null;
}

/** Corruption of a transcript as persisted next to its parser cursor. */
export interface StoredCoverage {
	malformedLines: number;
	incompleteTrailing: boolean;
}

const failures = new Map<string, Failure>();

/** Reduce an exception to one of a few fixed labels; its message may hold paths or transcript text. */
export function classifyParseFailure(error: unknown): ParseFailureKind {
	const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	if (code === "ENOENT") return "missing";
	if (code === "EACCES" || code === "EPERM") return "permission-denied";
	if (typeof code === "string" && code.startsWith("E")) return "io-error";
	return "unreadable";
}

/** Record that `file` could not be read; one failed file never stops the rest of the sync. */
export function recordParseFailure(file: string, error: unknown): void {
	if (!failures.has(file)) logger.warn("Stats could not parse a transcript", { file, error: String(error) });
	failures.set(file, {
		name: path.basename(file),
		malformedLines: 0,
		incompleteTrailing: false,
		error: classifyParseFailure(error),
	});
}

/** Restore corruption read from the database for an unchanged file; never replaces what this run already knows. */
export function restoreCoverage(file: string, stored: StoredCoverage | undefined): void {
	if (!stored || failures.has(file) || stored.malformedLines <= 0) return;
	failures.set(file, {
		name: path.basename(file),
		malformedLines: stored.malformedLines,
		incompleteTrailing: stored.incompleteTrailing,
		error: null,
	});
}

/**
 * Record what parsing `file` found. `fromStart` says the parse covered the whole file; a resumed tail read only
 * sees new bytes, so it adds to what was found earlier (in memory, else `stored` from the database) instead of
 * replacing it. Returns what to persist with the cursor, or null when the file is clean.
 */
export function recordCorruption(
	file: string,
	found: TranscriptCorruption,
	fromStart: boolean,
	stored?: StoredCoverage,
): StoredCoverage | null {
	if (!fromStart) restoreCoverage(file, stored);
	const previous = fromStart ? undefined : failures.get(file);
	const malformedLines = (previous && !previous.error ? previous.malformedLines : 0) + found.malformedLines;
	if (malformedLines === 0) {
		failures.delete(file);
		return null;
	}
	if (!previous) logger.warn("Stats found malformed lines in a transcript", { file, malformedLines });
	failures.set(file, {
		name: path.basename(file),
		malformedLines,
		incompleteTrailing: found.incompleteTrailing,
		error: null,
	});
	return { malformedLines, incompleteTrailing: found.incompleteTrailing };
}

/** `file` is gone, so it is no longer unrecorded. */
export function clearParseFailure(file: string): void {
	failures.delete(file);
}

export function getParseFailures(): { count: number; files: string[]; details: ParseFailureDetail[] } {
	const details = [...failures.values()]
		.map(({ name, ...rest }) => ({ file: name, ...rest }))
		.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return {
		count: details.length,
		files: details.map(d => d.file).slice(0, MAX_LISTED),
		details: details.slice(0, MAX_LISTED),
	};
}

/** Test hook. */
export function resetParseFailures(): void {
	failures.clear();
}

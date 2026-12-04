/**
 * Background-ingest settings written by the hub, never by this process.
 *
 * File: `$OMP_HUB_STATE_DIR/ingest-settings.json` (default `~/.config/omp-hub/state/ingest-settings.json`),
 * body `{"scanIntervalS": <integer 10..3600>}`. Absent file means the default; an unusable file also means the
 * default, with the reason kept so the dashboard can show it. It is re-read on every scan, so a hub change takes
 * effect without a restart.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_SCAN_INTERVAL_S = 60;
export const MIN_SCAN_INTERVAL_S = 10;
export const MAX_SCAN_INTERVAL_S = 3600;
/** The file holds one number; anything larger is not ours to parse. */
const MAX_SETTINGS_BYTES = 4096;
export const INGEST_SETTINGS_ENV = "OMP_HUB_STATE_DIR";

export interface IngestSettings {
	scanIntervalS: number;
	source: "default" | "file";
	/** Why the file was ignored, or null. */
	error: string | null;
}

/** Where the hub writes the settings (re-resolved on each call so tests and restarts can move it). */
export function ingestSettingsPath(): string {
	const dir = process.env[INGEST_SETTINGS_ENV] || path.join(os.homedir(), ".config", "omp-hub", "state");
	return path.join(dir, "ingest-settings.json");
}

const fallback = (error: string | null): IngestSettings => ({
	scanIntervalS: DEFAULT_SCAN_INTERVAL_S,
	source: "default",
	error,
});

/** Read and validate the hub-written file. Never throws. */
export function readIngestSettings(file = ingestSettingsPath()): IngestSettings {
	let text: string;
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile()) return fallback("settings path is not a file");
		if (stat.size > MAX_SETTINGS_BYTES) return fallback("settings file is too large");
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return fallback(null);
		return fallback("settings file is unreadable");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return fallback("settings file is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return fallback("settings file is not a JSON object");
	}
	const value = (parsed as Record<string, unknown>).scanIntervalS;
	if (value === undefined) return fallback(null);
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < MIN_SCAN_INTERVAL_S ||
		value > MAX_SCAN_INTERVAL_S
	) {
		return fallback(`scanIntervalS must be an integer from ${MIN_SCAN_INTERVAL_S} to ${MAX_SCAN_INTERVAL_S}`);
	}
	return { scanIntervalS: value, source: "file", error: null };
}

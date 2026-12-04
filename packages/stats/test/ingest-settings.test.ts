import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearParseFailure,
	getParseFailures,
	recordParseFailure,
	resetParseFailures,
} from "@oh-my-pi/omp-stats/ingest-coverage";
import { DEFAULT_SCAN_INTERVAL_S, INGEST_SETTINGS_ENV, readIngestSettings } from "@oh-my-pi/omp-stats/ingest-settings";

const dirs: string[] = [];
const saved = process.env[INGEST_SETTINGS_ENV];

function settingsFile(body?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stats-ingest-settings-"));
	dirs.push(dir);
	const file = path.join(dir, "ingest-settings.json");
	if (body !== undefined) fs.writeFileSync(file, body);
	return file;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	if (saved === undefined) delete process.env[INGEST_SETTINGS_ENV];
	else process.env[INGEST_SETTINGS_ENV] = saved;
	resetParseFailures();
});

describe("ingest settings", () => {
	it("defaults to 60 seconds when the hub has not written the file", () => {
		expect(readIngestSettings(settingsFile())).toEqual({
			scanIntervalS: DEFAULT_SCAN_INTERVAL_S,
			source: "default",
			error: null,
		});
		expect(DEFAULT_SCAN_INTERVAL_S).toBe(60);
	});

	it("reads scanIntervalS from the hub-written file, found through OMP_HUB_STATE_DIR", () => {
		const file = settingsFile('{"scanIntervalS": 30}');
		process.env[INGEST_SETTINGS_ENV] = path.dirname(file);
		expect(readIngestSettings()).toEqual({ scanIntervalS: 30, source: "file", error: null });
	});

	it.each([
		["not json", "{"],
		["an array", "[30]"],
		["a string", '{"scanIntervalS":"30"}'],
		["a fraction", '{"scanIntervalS":30.5}'],
		["below the minimum", '{"scanIntervalS":9}'],
		["above the maximum", '{"scanIntervalS":3601}'],
		["negative", '{"scanIntervalS":-60}'],
	])("falls back to the default with a reason when the value is %s", (_name, body) => {
		const settings = readIngestSettings(settingsFile(body));
		expect(settings.scanIntervalS).toBe(DEFAULT_SCAN_INTERVAL_S);
		expect(settings.source).toBe("default");
		expect(settings.error).not.toBeNull();
	});

	it("ignores an oversized file", () => {
		const settings = readIngestSettings(settingsFile(`{"scanIntervalS":30,"pad":"${"x".repeat(5000)}"}`));
		expect(settings.source).toBe("default");
		expect(settings.error).toBe("settings file is too large");
	});
});

describe("parse failure coverage", () => {
	it("lists failed transcripts by file name only and clears them when they parse", () => {
		recordParseFailure("/home/me/.omp/sessions/--p--/b.jsonl", new Error("bad"));
		recordParseFailure("/home/me/.omp/sessions/--p--/a.jsonl", new Error("bad"));
		const failures = getParseFailures();
		expect(failures.count).toBe(2);
		expect(failures.files).toEqual(["a.jsonl", "b.jsonl"]);
		expect(failures.details.map(d => [d.file, d.malformedLines, d.error])).toEqual([
			["a.jsonl", 0, "unreadable"],
			["b.jsonl", 0, "unreadable"],
		]);
		clearParseFailure("/home/me/.omp/sessions/--p--/a.jsonl");
		expect(getParseFailures().files).toEqual(["b.jsonl"]);
	});
});

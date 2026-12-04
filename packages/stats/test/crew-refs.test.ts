import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { expandCrewSummaries } from "../src/client/data/crew-refs";
import { HUB_STREAM_OPEN_URL, pageSink, STREAM_KEYS } from "../src/client/data/hub-stream";
import { cachedEntry, clearQueryCache } from "../src/client/data/query-store";
import deduped from "./fixtures/crew-refs-deduped.json";
import plain from "./fixtures/crew-refs-plain.json";

// The two fixtures come from the hub's own `feed.crew_dedupe` on `plain`, so this is the wire contract in one place.
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("crew summaries sent once per run", () => {
	beforeEach(() => clearQueryCache());
	afterEach(() => clearQueryCache());

	it("rebuilds exactly the rows the plain GET answers", () => {
		expect(expandCrewSummaries(clone(deduped))).toEqual(plain);
	});

	it("the stream opens asking for refs", () => {
		expect(HUB_STREAM_OPEN_URL).toBe("/api/hub/stream?crew=refs");
	});

	it("a frame without crewSummaries (an older hub) passes through untouched", () => {
		const frame = clone(plain);
		expect(expandCrewSummaries(frame)).toBe(frame);
		expect(expandCrewSummaries(null)).toBeNull();
	});

	it("rows without a summary or without crew stay as they are", () => {
		const rebuilt = expandCrewSummaries(clone(deduped)) as { sessions: Record<string, unknown>[] };
		expect(rebuilt.sessions[4]).toEqual(plain.sessions[4]);
		expect(rebuilt.sessions[5]).toEqual(plain.sessions[5]);
	});

	it("a row naming a summary the frame did not carry makes the frame unusable", () => {
		const bad = clone(deduped) as { crewSummaries: Record<string, unknown> };
		bad.crewSummaries = {};
		expect(expandCrewSummaries(bad)).toBeNull();
		const notAnObject = { ...clone(deduped), crewSummaries: "x" };
		expect(expandCrewSummaries(notAnObject)).toBeNull();
	});

	it("the page sink stores the rebuilt rows, and keeps what it had when a frame cannot be rebuilt", () => {
		pageSink.view("sessions", clone(deduped));
		expect(cachedEntry(STREAM_KEYS.sessions)?.data).toEqual(plain);
		const bad = { ...clone(deduped), crewSummaries: {}, now: 99 };
		pageSink.view("sessions", bad);
		expect(cachedEntry(STREAM_KEYS.sessions)?.data).toEqual(plain);
	});
});

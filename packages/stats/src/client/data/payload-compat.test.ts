import { describe, expect, it } from "bun:test";
import type { AggregatedStats, GainDashboardStats, GainSourceTotals, OverviewStats } from "../types";
import { mergeGain, mergeOverview } from "./fleet-merge";
import { normalizeGain, normalizeOverview } from "./payload-compat";

const aggregate = (requests: number): AggregatedStats =>
	({
		totalRequests: requests,
		successfulRequests: requests,
		failedRequests: 0,
		errorRate: 0,
		totalInputTokens: 10,
		totalOutputTokens: 5,
		totalCacheReadTokens: 0,
		totalCacheWriteTokens: 0,
		cacheRate: 0,
		cacheSavings: 0,
		noCacheInputCost: 0,
		cachedPromptCost: 0,
		durationN: 1,
		ttftN: 1,
		tpsN: 1,
		totalCost: 1,
		unpricedRequests: 0,
		totalPremiumRequests: 0,
		avgDuration: 1,
		avgTtft: 1,
		avgTokensPerSecond: 1,
		firstTimestamp: 1,
		lastTimestamp: 2,
	}) as AggregatedStats;

/** A node built before the merge: no `bySideChannel`, no `totalAiuNano`. */
const oldOverview = (): OverviewStats =>
	({ overall: aggregate(10), byAgentType: [], timeSeries: [] }) as unknown as OverviewStats;
const newOverview = (): OverviewStats => ({
	overall: { ...aggregate(20), totalAiuNano: 7 },
	byAgentType: [],
	bySideChannel: [
		{
			category: "title",
			decision: false,
			totalRequests: 3,
			totalInputTokens: 1,
			totalOutputTokens: 1,
			totalCacheReadTokens: 0,
			totalCacheWriteTokens: 0,
			totalCost: 0.1,
		},
	],
	timeSeries: [],
});

const totals = (saved: number): GainSourceTotals => ({
	savedTokens: saved,
	savedBytes: saved * 4,
	hits: 1,
	outputBytes: 10,
	originalBytes: saved * 4 + 10,
	reductionPercent: 0.5,
});
/** A node built before the merge: `bySource` has only `snapcompact`, points have no `compaction`. */
const oldGain = (): GainDashboardStats =>
	({
		overall: totals(5),
		bySource: { snapcompact: totals(5) },
		timeSeries: [{ date: "2026-01-01", snapcompact: 5, total: 5 }],
		project: null,
		projects: [],
	}) as unknown as GainDashboardStats;
const newGain = (): GainDashboardStats => ({
	overall: totals(9),
	bySource: { snapcompact: totals(5), compaction: totals(4) },
	timeSeries: [{ date: "2026-01-01", snapcompact: 5, compaction: 4, total: 9 }],
	project: null,
	projects: [],
});

describe("previous-version node payloads", () => {
	it("normalizes an old overview to an empty side-channel list and unknown AI credits", () => {
		const view = normalizeOverview(oldOverview());
		expect(view.bySideChannel).toEqual([]);
		expect(view.overall.totalAiuNano).toBeNull();
	});

	it("merges an old overview alone and mixed with a new one", () => {
		expect(mergeOverview([oldOverview()]).bySideChannel).toEqual([]);
		const mixed = mergeOverview([oldOverview(), newOverview()]);
		expect(mixed.bySideChannel).toHaveLength(1);
		expect(mixed.overall.totalRequests).toBe(30);
		expect(mixed.overall.totalAiuNano).toBe(7);
	});

	it("normalizes an old gain payload with a zero compaction source", () => {
		const view = normalizeGain(oldGain());
		expect(view.bySource.compaction.savedTokens).toBe(0);
		expect(view.timeSeries[0].compaction).toBe(0);
	});

	it("merges an old gain payload alone and mixed with a new one", () => {
		const alone = mergeGain([{ machine: "a", home: null, data: oldGain() }]);
		expect(alone.bySource.compaction.savedTokens).toBe(0);
		expect(alone.timeSeries[0].compaction).toBe(0);
		const mixed = mergeGain([
			{ machine: "a", home: null, data: oldGain() },
			{ machine: "b", home: null, data: newGain() },
		]);
		expect(mixed.bySource.compaction.savedTokens).toBe(4);
		expect(mixed.bySource.snapcompact.savedTokens).toBe(10);
		expect(mixed.timeSeries[0]).toMatchObject({ snapcompact: 10, compaction: 4, total: 14 });
	});
});

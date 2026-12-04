import type { GainDashboardStats, GainSourceTotals, OverviewStats } from "../types";

/**
 * Nodes of a fleet can run an older build. Their payloads lack fields this build added; those count as empty
 * (never as an error) so one old node cannot break a page or a fleet merge.
 */

const NO_GAIN: GainSourceTotals = {
	savedTokens: 0,
	savedBytes: 0,
	hits: 0,
	outputBytes: 0,
	originalBytes: 0,
	reductionPercent: null,
};

/** An overview from a build before side-channel attribution and AI credits. */
export function normalizeOverview(stats: OverviewStats): OverviewStats {
	return {
		...stats,
		overall: { ...stats.overall, totalAiuNano: stats.overall.totalAiuNano ?? null },
		bySideChannel: stats.bySideChannel ?? [],
	};
}

/** A gain payload from a build before the `compaction` source. */
export function normalizeGain(stats: GainDashboardStats): GainDashboardStats {
	return {
		...stats,
		bySource: { snapcompact: stats.bySource.snapcompact, compaction: stats.bySource.compaction ?? { ...NO_GAIN } },
		timeSeries: stats.timeSeries.map(point => ({ ...point, compaction: point.compaction ?? 0 })),
	};
}

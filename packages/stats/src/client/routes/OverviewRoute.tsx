import { ALL_MACHINES, concreteMachine, useSelectedMachine } from "../app/machine";
import { MissingMachineNumbers } from "../app/MachineBanner";
import { fleetQueryView, useFleetQuery } from "../data/fleet-query";
import { mergeOverview } from "../data/fleet-merge";
import { ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import { getOverviewStats } from "../api";
import { Legend, ShareBar, TimeChart } from "../charts";
import { OTHER_COLOR } from "../data/colors";
import {
	formatAiCredits,
	formatCompact,
	formatDurationMs,
	formatErrorRate,
	formatEstimatedCost,
	formatInteger,
	formatPercent,
	formatTokensPerSecond,
} from "../data/formatters";
import { useQuery } from "../data/query";
import { bucketAxis, rangeMeta } from "../data/range";
import { densify } from "../data/series";
import {
	buildDecisionModelShare,
	buildUsageTokenShare,
	sumConversationTokens,
	type TokenShareSegment,
	type TokenShareView,
} from "../data/view-models";
import type { AgentType, TimeRange } from "../types";
import { Card, ChartSkeleton, PageHeader, QueryView, Segmented, Stat, StatGrid } from "../ui";

export interface OverviewRouteProps {
	active: boolean;
	range: TimeRange;
	onRequestClick: (id: number, machine?: string) => void;
}

type ActivityMetric = "requests" | "tokens" | "cost";

const ACTIVITY_OPTIONS = [
	{ value: "requests" as const, label: "Requests" },
	{ value: "tokens" as const, label: "Tokens" },
	{ value: "cost" as const, label: "Cost" },
];

const AGENT_LABEL: Record<AgentType, string> = { main: "Main agent", subagent: "Subagents", advisor: "Advisor" };
const AGENT_COLOR: Record<AgentType, string> = {
	main: "var(--chart-primary)",
	subagent: "var(--chart-secondary)",
	advisor: "#9d7bff",
};

const TOKEN_MIX = [
	{ key: "input", label: "Uncached input", color: "#5b8cff" },
	{ key: "cacheRead", label: "Cache read", color: "var(--chart-primary)" },
	{ key: "cacheWrite", label: "Cache write", color: "#f5b54a" },
	{ key: "output", label: "Output", color: "var(--chart-secondary)" },
] as const;

export function OverviewRoute({ active, range }: OverviewRouteProps) {
	const allMachines = useSelectedMachine() === ALL_MACHINES;
	const singleOverview = useQuery(
		["overview", range],
		({ signal }) => getOverviewStats(range, signal, concreteMachine()),
		{ enabled: active && !allMachines },
	);
	const fleetOverview = useFleetQuery(
		["overview", range],
		(machine, signal) => getOverviewStats(range, signal, machine),
		mergeOverview,
		{ enabled: active && allMachines },
	);
	const overview = allMachines ? fleetQueryView(singleOverview, fleetOverview) : singleOverview;
	const [metric, setMetric] = useState<ActivityMetric>("requests");
	const meta = rangeMeta(range);

	const series = useMemo(() => {
		const points = overview.data?.timeSeries ?? [];
		const buckets = bucketAxis(
			range,
			points.map(p => p.timestamp),
		);
		return {
			buckets,
			requests: densify(points, buckets, p => p.requests - p.errors),
			errors: densify(points, buckets, p => p.errors),
			tokens: densify(points, buckets, p => p.tokens),
			cost: densify(points, buckets, p => p.cost),
			all: densify(points, buckets, p => p.requests),
		};
	}, [overview.data, range]);

	const attribution = useMemo(() => {
		const data = overview.data;
		if (!data) return null;
		return {
			usage: buildUsageTokenShare(data.byAgentType, data.bySideChannel),
			decisions: buildDecisionModelShare(data.bySideChannel),
		};
	}, [overview.data]);

	const chartSeries =
		metric === "requests"
			? [
					{ key: "ok", label: "Succeeded", color: "var(--chart-primary)", values: series.requests },
					{ key: "err", label: "Failed", color: "var(--bad)", values: series.errors },
				]
			: metric === "tokens"
				? [{ key: "tokens", label: "Tokens", color: "var(--chart-primary)", values: series.tokens }]
				: [{ key: "cost", label: "API-equivalent", color: "var(--chart-secondary)", values: series.cost }];

	return (
		<div className="page">
			{allMachines && <MissingMachineNumbers machines={fleetOverview.machines} />}
			<PageHeader title="Overview" description={`Everything omp did across your sessions in ${meta.windowLabel}.`} />

			<QueryView query={overview} skeleton={<ChartSkeleton height={112} />}>
				{({ overall }) => (
					<div data-stale={overview.stale} className="stack" style={{ gap: 16 }}>
						<StatGrid min={190}>
							<Stat
								label="API-equivalent cost"
								title="What this usage would cost at public API rates"
								value={formatEstimatedCost(overall.totalCost, overall.unpricedRequests)}
								hint={
									overall.unpricedRequests > 0
										? `${formatInteger(overall.unpricedRequests)} unpriced`
										: undefined
								}
								spark={series.cost}
								sparkColor="var(--chart-secondary)"
							/>
							<Stat
								label="Requests"
								value={formatInteger(overall.totalRequests)}
								hint={`${formatInteger(overall.failedRequests)} failed`}
								spark={series.all}
							/>
							<Stat
								label="Conversation tokens"
								title="Uncached input + cache reads + cache writes + output"
								value={formatCompact(sumConversationTokens(overall))}
								hint={`${formatCompact(overall.totalOutputTokens)} output`}
								spark={series.tokens}
							/>
							<Stat
								label="Cache rate"
								title="Cache reads ÷ (uncached input + cache reads)"
								value={formatPercent(overall.cacheRate)}
								hint={`${formatPercent(overall.cacheSavings)} saved`}
							/>
							<Stat
								label="Error rate"
								value={formatErrorRate(overall.errorRate)}
								hint={`${formatInteger(overall.successfulRequests)} succeeded`}
								spark={series.errors}
								sparkColor="var(--bad)"
							/>
						</StatGrid>
						<StatGrid min={140}>
							<Stat size="sm" label="Uncached input" value={formatCompact(overall.totalInputTokens)} />
							<Stat size="sm" label="Cache read" value={formatCompact(overall.totalCacheReadTokens)} />
							<Stat size="sm" label="Cache write" value={formatCompact(overall.totalCacheWriteTokens)} />
							<Stat size="sm" label="Output" value={formatCompact(overall.totalOutputTokens)} />
							<Stat
								size="sm"
								label="Premium requests"
								value={formatInteger(Math.round(overall.totalPremiumRequests * 100) / 100)}
							/>
							<Stat size="sm" label="AI credits" value={formatAiCredits(overall.totalAiuNano)} />
							<Stat size="sm" label="Tokens/s" value={formatTokensPerSecond(overall.avgTokensPerSecond)} />
							<Stat size="sm" label="Avg latency" value={formatDurationMs(overall.avgDuration)} />
							<Stat size="sm" label="Avg TTFT" value={formatDurationMs(overall.avgTtft)} />
						</StatGrid>
					</div>
				)}
			</QueryView>

			<div className="grid grid-main-side">
				<Card
					index={1}
					title="Activity"
					description={`Per ${meta.bucketMs < 3_600_000 ? "5 minutes" : meta.bucketMs < 86_400_000 ? "hour" : "day"}`}
					actions={<Segmented size="sm" options={ACTIVITY_OPTIONS} value={metric} onChange={setMetric} />}
					stale={overview.stale}
				>
					<QueryView hideError query={overview} skeleton={<ChartSkeleton height={260} />}>
						{() => (
							<TimeChart
								buckets={series.buckets}
								bucketMs={meta.bucketMs}
								series={chartSeries}
								height={260}
								format={metric === "cost" ? v => formatEstimatedCost(v, 0) : formatCompact}
							/>
						)}
					</QueryView>
				</Card>

				<Card index={2} title="Token mix" description="Where conversation tokens went" stale={overview.stale}>
					<QueryView hideError query={overview} skeleton={<ChartSkeleton height={260} />}>
						{({ overall }) => {
							const mix = {
								input: overall.totalInputTokens,
								cacheRead: overall.totalCacheReadTokens,
								cacheWrite: overall.totalCacheWriteTokens,
								output: overall.totalOutputTokens,
							};
							const total = sumConversationTokens(overall);
							return (
								<div className="stack" style={{ gap: 18 }}>
									<div className="stack" style={{ gap: 10 }}>
										<ShareBar
											segments={TOKEN_MIX.map(t => ({
												key: t.key,
												label: t.label,
												value: mix[t.key],
												color: t.color,
											}))}
										/>
										<Legend
											items={TOKEN_MIX.map(t => ({
												key: t.key,
												label: t.label,
												color: t.color,
												value: total > 0 ? formatPercent(mix[t.key] / total, 0) : "–",
											}))}
										/>
									</div>
									{attribution && (
										<div className="stack" style={{ gap: 10 }}>
											<div className="section-label" style={{ marginBottom: 0 }}>
												By source
											</div>
											<ShareBreakdown view={attribution.usage} />
										</div>
									)}
								</div>
							);
						}}
					</QueryView>
				</Card>
			</div>

			{attribution && attribution.decisions.segments.length > 0 && (
				<Card
					index={3}
					title="Decision models"
					description="Where decision-model tokens went, by use case"
					stale={overview.stale}
				>
					<ShareBreakdown view={attribution.decisions} wide />
				</Card>
			)}

			<div className="row">
				<a className="btn" data-size="sm" data-variant="ghost" href={`#/accounts?range=${range}`}>
					Accounts &amp; quota <ArrowRight size={13} />
				</a>
				<a className="btn" data-size="sm" data-variant="ghost" href={`#/requests?range=${range}`}>
					All requests <ArrowRight size={13} />
				</a>
			</div>
		</div>
	);
}

function segmentLabel(segment: TokenShareSegment): string {
	if (segment.kind === "agent") return AGENT_LABEL[segment.agentType];
	return segment.category.charAt(0).toUpperCase() + segment.category.slice(1);
}

function segmentColor(segment: TokenShareSegment, colors: ReadonlyMap<string, string>): string {
	if (segment.kind === "agent") return AGENT_COLOR[segment.agentType];
	return colors.get(segment.category) ?? OTHER_COLOR;
}

/**
 * A share bar over one row per segment: swatch, label, requests, tokens, percent of the bar.
 * `wide` lays the rows out in columns, for a card that spans the page.
 */
function ShareBreakdown({ view, wide = false }: { view: TokenShareView; wide?: boolean }) {
	const { segments, categoryColors } = view;
	return (
		<div className="stack" style={{ gap: 10 }}>
			<ShareBar
				segments={segments.map(s => ({
					key: s.key,
					label: segmentLabel(s),
					value: s.tokens,
					color: segmentColor(s, categoryColors),
				}))}
			/>
			<div className={wide ? "grid grid-3" : "stack"} style={{ gap: wide ? "10px 28px" : 10 }}>
				{segments.map(s => (
					<div key={s.key} className="row" style={{ justifyContent: "space-between" }}>
						<span className="row" style={{ minWidth: 0 }}>
							<span className="swatch" style={{ background: segmentColor(s, categoryColors) }} />
							<span className="truncate">{segmentLabel(s)}</span>
							<span className="dim num" style={{ flexShrink: 0 }}>
								{formatInteger(s.requests)} req
							</span>
						</span>
						<span className="row" style={{ flexShrink: 0 }}>
							<span className="dim num">{formatCompact(s.tokens)}</span>
							<span className="num" style={{ minWidth: 48, textAlign: "right" }}>
								{formatPercent(s.share)}
							</span>
						</span>
					</div>
				))}
			</div>
		</div>
	);
}

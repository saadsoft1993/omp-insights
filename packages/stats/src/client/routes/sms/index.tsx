import { useMemo, useState } from "react";
import { getHubReportPart, getHubReports } from "../../data/hub";
import { useHubReport } from "../../data/hub-report";
import { useQuery } from "../../data/query";
import { Card, PageHeader, Segmented, Table, type Column } from "../../ui";
import type { ControlCenterRouteProps } from "../controlCenter";
import { SavedCopyNotice } from "../SavedCopyNotice";
import { ConfirmRunModal } from "./ConfirmRunModal";
import {
	STAGES,
	boardColumns,
	groupRows,
	matches,
	mrMatches,
	parseFilters,
	serializeFilters,
	type Issue,
	type MergeRequest,
	type SelectField,
	type TimelineMilestone,
} from "./smsModel";
import { ReportCharts } from "./ReportCharts";
import { PlanView, type PlanData } from "./PlanView";
import { TimelineView } from "./TimelineView";
import { TicketsView } from "./TicketsView";
import { FiltersBar } from "./FiltersBar";
import { MrsView } from "./MrsView";
import { getSmsPart } from "./parts";
import { OverviewStats } from "./OverviewStats";
import "./sms.css";

type Report = {
	group_url: string;
	synced_at: string;
	/** Names the parts directory this report was published with; absent in reports from before generations. */
	generation?: string;
	subtask_total?: number;
	next_sync_hours: number;
	issues: Issue[];
	/** Absent from a current report (loaded as the `mrs` part when its tab opens); inline in older ones. */
	mrs?: MergeRequest[];
	milestones: { title: string; due: string | null }[];
	timeline: {
		as_of: string;
		golive: (TimelineMilestone & { days_left: number | null }) | null;
		milestones: TimelineMilestone[];
		next: Issue[];
		next_milestone: string;
	} | null;
	/** Absent from a current report (loaded as the `plan` part when its tab opens); inline in older ones. */
	plan?: PlanData;
	history: { at: string; open: number; closed: number; by_status: Record<string, number> }[];
};
type Environment = {
	env?: string;
	smoke?: string;
	stage?: string;
	updatedAt?: string;
	hosts?: string[];
	log?: string;
	shas?: Record<string, string>;
	branches?: Record<string, string>;
	images?: Record<string, string>;
	last_good?: Record<string, string>;
};
const TABS = [
	["overview", "Overview"],
	["timeline", "Timeline"],
	["envs", "Environments"],
	["board", "Board"],
	["epics", "Epics"],
	["milestones", "Milestones"],
	["repos", "Repos"],
	["trends", "Trends"],
	["plan", "Plan & dependencies"],
	["tickets", "All tickets"],
	["mrs", "Merge requests"],
].map(([value, label]) => ({ value, label }));
const label = (s: string) => s.replaceAll("-", " ").replace(/\b\w/g, c => c.toUpperCase());
/** What a tab shows while its part of the report is not there: the saved-copy note, the error, or Loading. */
function PartStatus({
	what,
	error,
	retry,
	saved,
}: {
	what: string;
	error: Error | null;
	retry: () => void;
	saved: boolean;
}) {
	if (error)
		return (
			<p role="alert">
				{error.message}{" "}
				<button className="btn" onClick={retry}>
					Try again
				</button>
			</p>
		);
	if (saved) return <p role="status">The saved copy does not include the {what}; they load once the hub answers.</p>;
	return <p role="status">Loading {what}…</p>;
}
function Progress({
	items,
	field,
	onDrill,
}: {
	items: Issue[];
	field: SelectField;
	onDrill: (field: SelectField, value: string) => void;
}) {
	const rows = useMemo(() => groupRows(items, field), [items, field]);
	const cols: Column<(typeof rows)[number]>[] = [
		{ key: "key", header: label(field), sort: r => r.key, render: r => r.key },
		{ key: "total", header: "Total", sort: r => r.total, render: r => r.total },
		{ key: "done", header: "Done", sort: r => r.c.done, render: r => r.c.done },
		{ key: "open", header: "Open", render: r => r.total - r.c.done - r.c.canceled - r.c.duplicate },
		{
			key: "pct",
			header: "Done %",
			render: r => `${Math.round((1000 * r.c.done) / (r.total - r.c.canceled - r.c.duplicate || 1)) / 10}%`,
		},
	];
	return <Table rows={rows} columns={cols} rowKey={r => r.key} onRowClick={r => onDrill(field, r.key)} limit={100} />;
}
function Board({ items, group, setGroup }: { items: Issue[]; group: string; setGroup: (s: string) => void }) {
	const [shown, setShown] = useState<Record<string, number>>({});
	const groups = useMemo(
		() => (group === "none" ? [{ key: "All", items }] : groupRows(items, group as SelectField)),
		[items, group],
	);
	return (
		<>
			<label>
				Swimlanes{" "}
				<select
					value={group}
					onChange={e => {
						setGroup(e.target.value);
						setShown({});
					}}
				>
					{["none", "project", "release", "milestone", "epic", "area", "assignee"].map(x => (
						<option key={x}>{x}</option>
					))}
				</select>
			</label>
			{groups.map(g => {
				const cols = boardColumns(g.items);
				return (
					<section key={g.key}>
						<h2>
							{g.key} · {g.items.length}
						</h2>
						<div className="sms-board">
							{STAGES.filter(s => s !== "no-status" || cols[s].length).map(s => {
								const key = g.key + s;
								const count = shown[key] || 40;
								return (
									<div key={s}>
										<h3>
											{label(s)} · {cols[s].length}
										</h3>
										{cols[s].slice(0, count).map(i => (
											<a
												className="sms-ticket"
												href={i.url}
												target="_blank"
												rel="noopener noreferrer"
												key={i.ref}
											>
												<b>{i.key || i.ref}</b>
												<span>{i.title}</span>
												<small>
													{i.project} {i.mrs?.length ? `· ${i.mrs.length} MR` : ""}
												</small>
											</a>
										))}
										{cols[s].length > count && (
											<button className="btn" onClick={() => setShown({ ...shown, [key]: count + 80 })}>
												Show more
											</button>
										)}
									</div>
								);
							})}
						</div>
					</section>
				);
			})}
		</>
	);
}
function Environments({ active }: { active: boolean }) {
	const query = useQuery(
		["hub-report", "sms", "envs"],
		({ signal }) => getHubReportPart<Record<string, Environment>>("sms", "envs", signal),
		{ enabled: active, scope: "local", live: false },
	);
	if (query.error) return <p role="alert">{query.error.message}</p>;
	if (!query.data) return <p>Loading environments…</p>;
	return (
		<div className="sms-grid">
			{Object.entries(query.data).map(([name, e]) => (
				<Card
					key={name}
					title={`${name} · ${e.smoke || "unknown"}`}
					description={`${e.stage || ""} ${e.updatedAt || ""}`}
				>
					<p>
						Hosts:{" "}
						{(e.hosts || []).map(h => (
							<span key={h}>
								<a href={`https://${h}`} target="_blank" rel="noopener noreferrer">
									{h}
								</a>{" "}
							</span>
						))}
					</p>
					<p>
						Log: <code>{e.log || "—"}</code>
					</p>
					<table>
						<thead>
							<tr>
								<th>Repo</th>
								<th>Branch</th>
								<th>SHA</th>
								<th>Image</th>
								<th>Last good</th>
							</tr>
						</thead>
						<tbody>
							{Object.keys(e.shas || {})
								.sort()
								.map(r => (
									<tr key={r}>
										<td>{r}</td>
										<td>{e.branches?.[r]}</td>
										<td>{e.shas?.[r]?.slice(0, 10)}</td>
										<td>{e.images?.[r]?.slice(0, 10)}</td>
										<td>{e.last_good?.[r]?.slice(0, 10)}</td>
									</tr>
								))}
						</tbody>
					</table>
				</Card>
			))}
		</div>
	);
}
export default function SmsRoute({ active, sub, params, setParams, setSub, setControl }: ControlCenterRouteProps) {
	const tab = TABS.some(t => t.value === sub) ? sub! : "overview";
	const meta = useQuery(["hub-reports"], ({ signal }) => getHubReports(signal), {
		enabled: active,
		scope: "local",
		pollMs: 60000,
		live: false,
	});
	const report = useHubReport<Report>("sms", active);
	const filters = useMemo(() => parseFilters(params), [params]);
	const wantSubtasks = filters.levels.has("sub-task");
	const syncedAt = report.data?.synced_at;
	const generation = report.data?.generation;
	const refreshReport = report.refetch;
	const subtasks = useQuery(
		["hub-report", "sms", "subtasks", syncedAt, generation],
		({ signal }) => getSmsPart<Issue[]>("subtasks", signal, generation, refreshReport),
		{
			enabled: active && wantSubtasks && !!report.data && report.savedAt === null,
			scope: "local",
			live: false,
			retain: false,
		},
	);
	// Tab-only parts: an older report carries them inline and nothing is fetched; a current one loads each
	// part when its tab opens (never from a saved copy, which has no hub to ask).
	const fromHub = !!report.data && report.savedAt === null;
	const inlineMrs = Array.isArray(report.data?.mrs) ? (report.data?.mrs ?? null) : null;
	const inlinePlan = Array.isArray(report.data?.plan?.nodes) ? (report.data?.plan ?? null) : null;
	const mrsPart = useQuery(
		["hub-report", "sms", "mrs", syncedAt, generation],
		async ({ signal }) => {
			const value = await getSmsPart<MergeRequest[]>("mrs", signal, generation, refreshReport);
			if (!Array.isArray(value))
				throw new Error("The merge request list came back in a shape this page cannot read.");
			return value;
		},
		{ enabled: active && tab === "mrs" && fromHub && !inlineMrs, scope: "local", live: false, retain: false },
	);
	const planPart = useQuery(
		["hub-report", "sms", "plan", syncedAt, generation],
		async ({ signal }) => {
			const value = await getSmsPart<PlanData>("plan", signal, generation, refreshReport);
			if (!Array.isArray(value?.nodes)) throw new Error("The plan came back in a shape this page cannot read.");
			return value;
		},
		{ enabled: active && tab === "plan" && fromHub && !inlinePlan, scope: "local", live: false, retain: false },
	);
	const allMrs = inlineMrs ?? mrsPart.data;
	const plan = inlinePlan ?? planPart.data;
	const allIssues = useMemo(
		() => (!report.data ? [] : subtasks.data ? [...report.data.issues, ...subtasks.data] : report.data.issues),
		[report.data, subtasks.data],
	);
	const list = useMemo(() => allIssues.filter(i => matches(i, filters)), [allIssues, filters]);
	const mrs = useMemo(() => allMrs?.filter(m => mrMatches(m, filters)) ?? [], [allMrs, filters]);
	const [confirm, setConfirm] = useState(false);
	const [notice, setNotice] = useState("");
	const drill = (field: SelectField, value: string) => {
		setControl({ sub: "board", params: { [field]: value } });
	};
	const data = report.data;
	return (
		<div className="page sms-page">
			<PageHeader
				title="SMS progress"
				description={
					data
						? `Synced ${new Date(data.synced_at).toLocaleString()} · next ≈ ${new Date(Date.parse(data.synced_at) + data.next_sync_hours * 3600000).toLocaleString()}`
						: "Report data"
				}
				actions={
					<>
						<button className="btn" onClick={() => setConfirm(true)}>
							Refresh now
						</button>
						{data && (
							<a href={`${data.group_url}/-/issues`} target="_blank" rel="noopener noreferrer">
								GitLab
							</a>
						)}
					</>
				}
			/>
			{notice && <p role="status">{notice}</p>}
			<ConfirmRunModal
				open={confirm}
				onClose={() => setConfirm(false)}
				onAccepted={() => {
					setNotice("Sync accepted; new data will load when available.");
					meta.refetch();
				}}
			/>
			<div className="sms-scroll">
				<Segmented value={tab} options={TABS} onChange={setSub} />
			</div>
			<SavedCopyNotice savedAt={report.savedAt} failed={report.savedFailed} />
			{report.error && <p role="alert">{report.error.message}</p>}
			{!data && <p>Loading report…</p>}
			{data && (
				<>
					{!["plan", "timeline", "envs"].includes(tab) && (
						<>
							<FiltersBar
								all={allIssues}
								subtasksLoaded={!!subtasks.data}
								mrs={allMrs ?? []}
								milestones={data.milestones}
								filters={filters}
								onChange={f => setParams(serializeFilters(f))}
								mr={tab === "mrs"}
							/>
							{(tab !== "mrs" || allMrs) && (
								<p>
									{tab === "mrs" ? mrs.length : list.length} of{" "}
									{tab === "mrs"
										? allMrs!.length
										: data.issues.length + (subtasks.data?.length ?? data.subtask_total ?? 0)}{" "}
									match
								</p>
							)}
							{tab !== "mrs" && wantSubtasks && !subtasks.data && !subtasks.error && (
								<p role="status">Loading sub-tasks…</p>
							)}
							{tab !== "mrs" && subtasks.error && <p role="alert">{subtasks.error.message}</p>}
						</>
					)}
					{tab === "envs" && <Environments active={active} />}
					{tab === "timeline" && <TimelineView data={data.timeline} />}
					{tab === "plan" &&
						(plan ? (
							<PlanView data={plan} />
						) : (
							<PartStatus
								what="plan"
								error={planPart.error}
								retry={planPart.refetch}
								saved={report.savedAt !== null}
							/>
						))}
					{tab === "board" && (
						<Board
							items={list}
							group={params.group || "none"}
							setGroup={group => setParams({ group: group === "none" ? null : group })}
						/>
					)}
					{tab === "tickets" && <TicketsView items={list} />}
					{tab === "mrs" &&
						(allMrs ? (
							<MrsView
								items={mrs}
								tab={params.mrtab || "all"}
								setTab={mrtab => setParams({ mrtab })}
								syncedAt={data.synced_at}
								generation={data.generation}
								refreshReport={refreshReport}
								live={report.savedAt === null}
							/>
						) : (
							<PartStatus
								what="merge requests"
								error={mrsPart.error}
								retry={mrsPart.refetch}
								saved={report.savedAt !== null}
							/>
						))}
					{(["epics", "milestones", "repos"] as string[]).includes(tab) && (
						<Card title={label(tab)}>
							<Progress
								items={tab === "epics" ? list.filter(i => i.type !== "epic") : list}
								field={tab === "epics" ? "epic" : tab === "milestones" ? "milestone" : "project"}
								onDrill={drill}
							/>
						</Card>
					)}
					{tab === "overview" && (
						<>
							<OverviewStats issues={list} />
							<div className="sms-grid">
								{(["release", "milestone", "project", "area"] as const).map(field => (
									<Card key={field} title={`Progress by ${label(field)}`}>
										<Progress items={list} field={field} onDrill={drill} />
									</Card>
								))}
							</div>
							<ReportCharts issues={list} history={data.history} />
						</>
					)}
					{tab === "trends" && <ReportCharts issues={list} history={data.history} trends />}
				</>
			)}
		</div>
	);
}

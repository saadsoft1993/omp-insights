import { useState } from "react";
import {
	type AuditAnswer,
	type AuditLine,
	auditAction,
	auditTime,
	eventDetail,
	getAudit,
	getMyActivity,
	scopeLabel,
	type SecurityEvent,
} from "../../data/people";
import { useQuery } from "../../data/query";
import { type Column, EmptyState, Segmented, Table } from "../../ui";
import { Loaded, useRevalidate } from "./access-common";

/** A line with its place in the list: the hub's lines carry no id, and two can be identical. */
type Numbered<T> = T & { n: number };

const LINE_COLUMNS: Column<Numbered<AuditLine>>[] = [
	{ key: "time", header: "When", kind: "date", width: 150, sort: l => l.time ?? "", render: l => auditTime(l.time) },
	{
		key: "who",
		header: "Who",
		sort: l => l.person ?? "",
		render: l => l.person ?? <span className="ops-dim">owner</span>,
	},
	{ key: "action", header: "Action", wrap: true, sort: l => l.action ?? "", render: l => auditAction(l) },
	{
		key: "where",
		header: "Where",
		wrap: true,
		priority: 2,
		render: l => (
			<span className="ops-pc-text">
				<span>{[l.machine, l.sessionId?.slice(0, 8)].filter(Boolean).join(" · ") || "-"}</span>
				{l.scope && <span className="ops-pc-sub">{scopeLabel(l.scope)}</span>}
			</span>
		),
	},
	{ key: "role", header: "Role", priority: 3, render: l => l.role ?? "" },
];

const EVENT_COLUMNS: Column<Numbered<SecurityEvent>>[] = [
	{ key: "time", header: "When", kind: "date", width: 150, sort: e => e.time ?? "", render: e => auditTime(e.time) },
	{ key: "actor", header: "By", sort: e => e.actor, render: e => e.actor },
	{ key: "event", header: "Event", sort: e => e.event, render: e => e.event.replace(/-/g, " ") },
	{ key: "detail", header: "Detail", wrap: true, render: e => <span className="ops-dim">{eventDetail(e)}</span> },
];

export function AuditView({ data, mode }: { data: AuditAnswer; mode: "audit" | "mine" }) {
	const [view, setView] = useState<"lines" | "events">("lines");
	return (
		<>
			<Segmented
				aria-label="What to show"
				value={view}
				onChange={setView}
				options={[
					{ value: "lines", label: `Actions (${data.lines.length})` },
					{ value: "events", label: `Security events (${data.events.length})` },
				]}
			/>
			{view === "lines" ? (
				<Table
					columns={LINE_COLUMNS}
					rows={data.lines.map((line, n) => ({ ...line, n }))}
					rowKey={l => l.n}
					dense
					limit={100}
					empty={
						<EmptyState
							title={mode === "mine" ? "Nothing yet" : "No actions recorded"}
							hint={
								mode === "mine"
									? "What you do here will be listed."
									: "Actions on sessions in scope will be listed."
							}
						/>
					}
				/>
			) : (
				<Table
					columns={EVENT_COLUMNS}
					rows={data.events.map((event, n) => ({ ...event, n }))}
					rowKey={e => e.n}
					dense
					limit={100}
					empty={
						<EmptyState
							title="No security events"
							hint="People, role, grant, pairing and setting changes are listed here."
						/>
					}
				/>
			)}
		</>
	);
}

/** Settings › Audit: the audit and security log lines the holder may read (the owner: all of them). */
export function AuditTab({ active }: { active: boolean }) {
	const audit = useQuery(["hub-audit"], ({ signal }) => getAudit(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(audit, active);
	return (
		<section aria-label="Audit" className="access-tab">
			<p className="ops-dim">
				Newest first. No prompts, answers, message text, links or secret values are ever written here.
			</p>
			<Loaded query={audit} what="the audit">
				{data => <AuditView data={data} mode="audit" />}
			</Loaded>
		</section>
	);
}

/** The person's own lines (My activity). */
export function MyActivity({ active }: { active: boolean }) {
	const mine = useQuery(["hub-my-activity"], ({ signal }) => getMyActivity(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(mine, active);
	return (
		<section aria-label="My activity" className="access-tab">
			<Loaded query={mine} what="your activity">
				{data => <AuditView data={data} mode="mine" />}
			</Loaded>
		</section>
	);
}

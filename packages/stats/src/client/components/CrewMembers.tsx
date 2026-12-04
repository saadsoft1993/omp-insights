import { type ReactNode, useState } from "react";
import { laneNote, laneRow, statusTime } from "../data/crew-groups";
import type { HubCrewLane, HubSession } from "../data/hub";
import { sessionKey, sessionStatus } from "../data/session-view";
import { ago } from "../routes/hub-common";
import { Badge, type Tone } from "../ui";

const LANE_STATE: Record<string, { label: string; tone: Tone }> = {
	live: { label: "Live", tone: "ok" },
	starting: { label: "Starting", tone: "accent" },
	reserved: { label: "Reserved", tone: "neutral" },
	parked: { label: "Parked", tone: "neutral" },
	landing: { label: "Landing", tone: "neutral" },
	down: { label: "Down", tone: "bad" },
	landed: { label: "Landed", tone: "neutral" },
	stopped: { label: "Stopped", tone: "neutral" },
};

/** Only http(s) links are rendered as links: the hub's text is data, never a script or relative target. */
function webUrl(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? value : null;
	} catch {
		return null;
	}
}

function Lane({
	lane,
	row,
	rowDown,
	selected,
	now,
	onSelect,
}: {
	lane: HubCrewLane;
	row: HubSession | undefined;
	/** The row's machine is unreachable: its dot says last known. Without it, the row's own `stale` decides. */
	rowDown?: (row: HubSession) => boolean;
	selected: boolean;
	now: number;
	onSelect: (key: string) => void;
}) {
	const state = LANE_STATE[lane.state] ?? { label: lane.state, tone: "neutral" as Tone };
	// A live lane's dot follows its session (working, idle, needs you); a lane without one follows its crew state.
	const dot = row ? sessionStatus(row, rowDown?.(row)) : null;
	const tone = dot ? dot.tone : lane.state === "down" ? "error" : lane.state === "starting" ? "accent" : "neutral";
	const where = [lane.repo, lane.branch].filter(Boolean).join(" · ");
	const mrUrl = lane.mr ? webUrl(lane.mr.url) : null;
	const updated = statusTime(lane.status?.updatedAt);
	const note = laneNote(lane.status?.note, lane.branch);
	return (
		<li className="crew-lane" data-selected={selected} data-state={lane.state}>
			<button
				type="button"
				className="crew-lane-main"
				disabled={!row}
				aria-current={selected ? "true" : undefined}
				title={row ? undefined : "No session is running for this lane"}
				onClick={() => row && onSelect(sessionKey(row))}
			>
				<span className="sd-dot" data-tone={tone} data-live={dot?.live ?? false} aria-hidden="true" />
				<span className="crew-lane-text">
					<span className="crew-lane-head">
						<span className="cell-primary">{lane.name}</span>
						<span className="crew-lane-title">{lane.title}</span>
						{lane.state !== "live" && <Badge tone={state.tone}>{state.label}</Badge>}
					</span>
					{lane.duty && <span className="cell-secondary">{lane.duty}</span>}
					{where && <span className="cell-secondary mono">{where}</span>}
					{note && (
						<span className="cell-secondary">
							{note}
							{updated ? ` · ${ago(updated, now)}` : ""}
						</span>
					)}
				</span>
			</button>
			{lane.mr &&
				(mrUrl ? (
					<a className="crew-lane-mr" href={mrUrl} target="_blank" rel="noreferrer noopener">
						!{lane.mr.iid}
					</a>
				) : (
					<span className="crew-lane-mr">!{lane.mr.iid}</span>
				))}
		</li>
	);
}

/**
 * A crew supervisor's expansion: its lanes (what each member is and owns), the queued tasks, the finished lanes
 * (collapsed), and, behind a sub-toggle, the supervisor's own subagents (so an open group adds no polling).
 */
export function CrewMembers({
	supervisor,
	members,
	sessions,
	selected,
	now,
	onSelect,
	subagents,
	rowDown,
}: {
	supervisor: HubSession;
	/** The member rows nested under this supervisor. */
	members: readonly HubSession[];
	/** Every listed session, to find a lane's session after a restart changed its id. */
	sessions: readonly HubSession[];
	/** The session id (or instance id) the drawer shows, when it is a lane of this crew. */
	selected: string | null;
	now: number;
	onSelect: (key: string) => void;
	subagents: () => ReactNode;
	/** See `Lane`. */
	rowDown?: (row: HubSession) => boolean;
}) {
	const [showSubagents, setShowSubagents] = useState(false);
	const summary = supervisor.crew?.summary;
	if (!summary) return null;
	// A nested member the summary doesn't list yet (summary lag) still gets a line, built from its own crew fields.
	const unlisted: HubCrewLane[] = members
		.filter(m => m.crew && !summary.lanes.some(l => laneRow(l, members, sessions) === m))
		.map(m => {
			const c = m.crew as NonNullable<HubSession["crew"]>;
			return {
				name: c.name,
				title: c.title,
				duty: c.duty,
				kind: c.kind,
				state: "live",
				sessionId: m.sessionId ?? null,
				repo: c.repo,
				branch: c.branch,
				mr: c.mr,
				status: c.status,
				finished: false,
			};
		});
	const live = [...summary.lanes.filter(l => !l.finished), ...unlisted];
	const finished = summary.lanes.filter(l => l.finished);
	const lane = (l: HubCrewLane) => {
		const row = laneRow(l, members, sessions);
		return (
			<Lane
				key={l.name}
				lane={l}
				row={row}
				rowDown={rowDown}
				selected={
					row !== undefined && selected !== null && (sessionKey(row) === selected || row.instanceId === selected)
				}
				now={now}
				onSelect={onSelect}
			/>
		);
	};
	return (
		<div className="crew-members">
			{live.length > 0 ? (
				<ul className="crew-lanes" aria-label="Crew lanes">
					{live.map(lane)}
				</ul>
			) : (
				<p className="sd-hint">No lanes are running.</p>
			)}
			{summary.queued.length > 0 && (
				<div className="crew-section">
					<h4 className="crew-section-title">Queued ({summary.queued.length})</h4>
					<ul className="crew-queued">
						{summary.queued.map(t => (
							<li key={t.id}>
								<span className="cell-primary">{t.id}</span>
								{t.title && <span className="crew-lane-title">{t.title}</span>}
								{t.duty && <span className="cell-secondary">{t.duty}</span>}
								{t.blockedBy.length > 0 && (
									<span className="cell-secondary">after {t.blockedBy.join(", ")}</span>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{finished.length > 0 && (
				<details className="crew-section crew-finished">
					<summary className="crew-section-title">Finished ({finished.length})</summary>
					<ul className="crew-lanes">{finished.map(lane)}</ul>
				</details>
			)}
			<div className="crew-section">
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="ghost"
					aria-expanded={showSubagents}
					onClick={() => setShowSubagents(on => !on)}
				>
					{showSubagents ? "Hide subagents" : "Show subagents"}
				</button>
				{showSubagents && subagents()}
			</div>
		</div>
	);
}

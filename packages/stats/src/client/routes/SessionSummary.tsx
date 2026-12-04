import { type ReactNode, useState } from "react";
import type { HubSession } from "../data/hub";
import { TAILNET_NOTE, useCfRemote } from "../data/listener-scope";
import { hasPermission, usePrincipal } from "../data/me";
import { terminalWaiting } from "../data/plan-review";
import { useRowChangeRefetch } from "../data/row-refetch";
import { useQuery } from "../data/query";
import {
	blockedTasks,
	type BriefTaskStatus,
	currentPhase,
	getSessionBrief,
	type HubBrief,
	isForbidden,
	type Standing,
	standing,
} from "../data/session-brief";
import { type CapabilityState, updateHubHint } from "../data/session-capabilities";
import { CapabilityChecking } from "./CapabilityChecking";
import { ago, duration } from "./hub-common";
import { PlanMarkdown } from "./PlanMarkdown";

const TASK_STATUS: Record<BriefTaskStatus, string> = {
	completed: "Done",
	in_progress: "In progress",
	pending: "To do",
	blocked: "Blocked",
	abandoned: "Dropped",
};

/** The standing line: blocked on you, working, or turn finished. */
export function BriefStanding({ standing: st, now }: { standing: Standing; now: number }) {
	return (
		<div className="sd-callout" data-anchor="" data-tone={st.tone} role="status">
			<b>{st.headline}</b>
			{st.detail && (
				<p>
					{st.detail}
					{st.since ? ` · for ${duration(now - st.since)}` : ""}
				</p>
			)}
			{st.blocking && <p>It will not continue until you answer.</p>}
			{st.tone === "ok" && <p>It keeps going on its own.</p>}
		</div>
	);
}

/** The agent's latest message, unless the open question already shows it as its lead. */
/** Pairs each item with a key from its content, numbered only when the same content repeats: a list that grows keeps every row's identity. */
function keyed<T>(items: readonly T[], content: (item: T) => string): [string, T][] {
	const seen = new Map<string, number>();
	return items.map(item => {
		const base = content(item);
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		return [n === 0 ? base : `${base}#${n}`, item];
	});
}

export function BriefLatestMessage({ brief, now }: { brief: HubBrief | null; now: number }) {
	if (!brief?.available || !brief.lastMessage) return null;
	const last = brief.lastMessage;
	const lead = brief.openAsk?.lead;
	if (lead && lead.at === last.at && lead.text === last.text) return null;
	return (
		<section className="sd-sec" data-anchor="" aria-label="Latest message">
			<h3>Latest message from the agent ({ago(last.at, now) || "just now"})</h3>
			<PlanMarkdown content={last.text} label="Latest message from the agent" />
			{last.truncated && <p className="sd-hint">Shortened; read it all in Open &amp; control.</p>}
		</section>
	);
}

export interface SessionSummaryProps {
	session: HubSession;
	now: number;
	machineName: string;
	down: boolean;
	/** The drawer is open and Summary is shown. */
	active: boolean;
	/** `sessionBrief` on this machine. */
	capability: CapabilityState;
	goal: string | null;
	askPanel: ((brief: HubBrief | null) => ReactNode) | null;
	onReviewPlan: () => void;
	onOpenTerminal: (() => void) | null;
}

export function SessionSummary({
	session: s,
	now,
	machineName,
	down,
	active,
	capability,
	goal,
	askPanel,
	onReviewPlan,
	onOpenTerminal,
}: SessionSummaryProps) {
	const principal = usePrincipal();
	const cfRemote = useCfRemote(s);
	const canWatch = hasPermission(principal, "watch");
	const [denied, setDenied] = useState(false);
	const brief = useQuery(
		["session-brief", s.machine ?? "", s.sessionId ?? ""],
		({ signal }) => getSessionBrief(s.sessionId ?? "", s.machine, signal),
		{
			enabled: active && !down && capability === "on" && Boolean(s.sessionId) && canWatch && !denied,
			pollMs: 10_000,
			scope: "local",
			retain: false,
		},
	);
	if (brief.error && isForbidden(brief.error) && !denied) setDenied(true);
	useRowChangeRefetch(s, active && !down && capability === "on" && canWatch && !denied, brief.refetch);
	const data = canWatch && !denied ? (brief.data ?? null) : null;
	const b = data?.available ? data : null;
	const st = standing(s, data, down);
	const waiting = terminalWaiting(s);
	const blocked = blockedTasks(data);
	const phase = currentPhase(data);
	const otherPhases = b?.todo?.phases.filter(p => p.name !== phase?.name) ?? [];

	let notice: ReactNode = null;
	if (capability === "off") notice = <p className="sd-hint">{updateHubHint(machineName, "sessionBrief")}</p>;
	else if (capability === "unknown" && !down) notice = <CapabilityChecking machineName={machineName} />;
	else if (!canWatch || denied)
		notice = <p className="sd-hint">You can see what this session waits on, not its transcript.</p>;
	else if (data && !data.available)
		notice = (
			<p className="sd-hint">
				{data.reason === "not_recorded"
					? "No transcript recorded for this session yet."
					: data.reason === "stats_unavailable"
						? `The stats service on ${machineName} did not answer.`
						: "The summary is not available right now."}
			</p>
		);
	else if (brief.error && !data)
		notice = (
			<div className="sd-row">
				<p className="sd-hint" data-tone="bad" role="alert">
					{brief.error.message}
				</p>
				<button type="button" className="btn" data-size="sm" onClick={brief.refetch}>
					Try again
				</button>
			</div>
		);

	return (
		<>
			<BriefStanding standing={st} now={now} />
			{askPanel?.(data)}
			{s.planReview && (
				<div className="sd-callout" data-anchor="" data-tone="accent" role="status">
					<b>Plan to approve:</b> {s.planReview.title} · opened{" "}
					{ago(Date.parse(s.planReview.openedAt), now) || "just now"}
					{cfRemote ? (
						<p className="sd-hint">{TAILNET_NOTE}</p>
					) : (
						<div className="sd-row">
							<button type="button" className="btn" data-size="sm" data-variant="primary" onClick={onReviewPlan}>
								Review and approve
							</button>
						</div>
					)}
				</div>
			)}
			{waiting?.kind === "oauth" && (
				<div className="sd-callout" data-anchor="" data-tone="accent" role="status">
					<b>Waiting on login.</b> The terminal shows a sign-in prompt:{" "}
					<span className="mono">{waiting.line}</span>
					<p>
						Finish the sign-in in the browser it opened, then paste the code in the Terminal tab, or at the Mac.
					</p>
					{onOpenTerminal && (
						<div className="sd-row">
							<button
								type="button"
								className="btn"
								data-size="sm"
								data-variant="primary"
								onClick={onOpenTerminal}
							>
								Open the terminal
							</button>
						</div>
					)}
				</div>
			)}
			{waiting && waiting.kind !== "oauth" && (
				<div className="sd-callout" data-anchor="" data-tone="accent" role="status">
					<b>Waiting in terminal:</b> <span className="mono">{waiting.line}</span>
					<p>Detected from the screen; answer it in the Terminal tab or with Open &amp; control.</p>
				</div>
			)}
			{notice}
			{blocked.length > 0 && (
				<section className="sd-sec" data-anchor="" aria-label="Decisions it noted">
					<h3>Decisions it noted (still working)</h3>
					<ul>
						{blocked.map(t => (
							<li key={`${t.phase}-${t.content}`}>
								{t.content}
								{t.blocker && <div className="sd-hint">Blocked: {t.blocker}</div>}
							</li>
						))}
					</ul>
				</section>
			)}
			{b?.now && (
				<section className="sd-sec" data-anchor="" aria-label="Now">
					<h3>Now</h3>
					<p>
						{b.now.intent ?? b.now.tool} · for {duration(now - b.now.since)}
					</p>
				</section>
			)}
			{goal && (
				<section className="sd-sec" data-anchor="" aria-label="Goal">
					<h3>Goal</h3>
					<p>{goal}</p>
				</section>
			)}
			{phase && (
				<section className="sd-sec" data-anchor="" aria-label="Progress">
					<h3>Progress</h3>
					<p>
						{phase.name}: {phase.done} of {phase.total} done
					</p>
					<ul>
						{keyed(phase.tasks, t => t.content).map(([key, t]) => (
							<li key={key}>
								{t.content} · {TASK_STATUS[t.status]}
							</li>
						))}
					</ul>
					{otherPhases.map(p => (
						<p key={p.name} className="sd-hint">
							{p.name}: {p.tasks.filter(t => t.status === "completed").length}/{p.tasks.length}
						</p>
					))}
				</section>
			)}
			{b && b.recent.length > 0 && (
				<section className="sd-sec" data-anchor="" aria-label="Recent steps">
					<h3>Recent steps</h3>
					<ul>
						{keyed(b.recent, r => `${r.at}:${r.tool}`).map(([key, r]) => (
							<li key={key}>
								{r.intent ?? r.tool} · {ago(r.at, now) || "just now"}
								{r.done ? "" : " (running)"}
							</li>
						))}
					</ul>
				</section>
			)}
			<BriefLatestMessage brief={data} now={now} />
			{b && (
				<p className="sd-hint">
					{b.updatedAt ? `Updated ${ago(b.updatedAt, now) || "just now"} · ` : ""}from the session's transcript
					{b.partial ? " · only recent activity was read" : ""}
				</p>
			)}
		</>
	);
}

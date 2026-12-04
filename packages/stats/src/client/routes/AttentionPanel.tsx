import { useState, useSyncExternalStore } from "react";
import type { HubCrewDecision, HubCrewLastWork, HubSession } from "../data/hub";
import { getSessionInfo } from "../data/hub";
import { answerKey, answerProblem, EMPTY_ANSWER } from "../data/crew-attention";
import { hasPermission, usePrincipal } from "../data/me";
import { terminalWaiting } from "../data/plan-review";
import { useRowChangeRefetch } from "../data/row-refetch";
import { useQuery } from "../data/query";
import { answerCrewDecision, MAX_CREW_ANSWER_CHARS, messageFailure, readDelivery } from "../data/session-ask";
import { getSessionBrief, isForbidden, standing } from "../data/session-brief";
import { capabilityState, useHubVersion } from "../data/session-capabilities";
import { getStepUpSession, StepUpCancelledError, subscribeStepUp } from "../data/stepup";
import { Badge } from "../ui";
import { CapabilityCheckContext } from "./CapabilityChecking";
import { SessionAskPanel } from "./SessionAskPanel";
import { type Tab, waitingText } from "./SessionDrawer";
import { BriefLatestMessage, BriefStanding } from "./SessionSummary";
import { ago } from "./hub-common";

/** The open drawer, as its attention strip sees it. */
export interface DrawerView {
	tab: Tab;
	showSummary: () => void;
}

/** What was typed and sent per decision lives on the page, so the 5-second refetch of the rows never loses it. */
export interface AnswerBoard {
	drafts: Readonly<Record<string, string>>;
	/** When each answer was sent (epoch ms): the decision is still open until the supervisor records it. */
	sent: Readonly<Record<string, number>>;
	setDraft: (key: string, text: string) => void;
	markSent: (key: string, at: number) => void;
}

const SENT_TEXT = "Sent, waiting for the supervisor to record it.";
const NOT_RECORDED_TEXT = "Not recorded yet; the supervisor may be busy.";
/** How long a sent answer may stay unrecorded before Resend is offered. */
export const RESEND_AFTER_MS = 10 * 60_000;

function AnswerBox({
	session,
	decision,
	board,
	locked,
	now,
	onChanged,
}: {
	session: HubSession;
	decision: HubCrewDecision;
	board: AnswerBoard;
	locked: string | null;
	now: number;
	onChanged: () => void;
}) {
	const run = session.crew?.run ?? "";
	const id = answerKey(session.machine, run, decision.key);
	const text = board.drafts[id] ?? "";
	const sentAt = board.sent[id];
	const sent = sentAt !== undefined;
	const unrecorded = sent && now - sentAt >= RESEND_AFTER_MS;
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ tone: "ok" | "bad" | "warn"; text: string } | null>(null);
	const problem = answerProblem(session, text, locked);
	// The hub asks for a code before it sends this: the shared confirmation dialog opens and the draft stays put.
	const confirming = useSyncExternalStore(subscribeStepUp, getStepUpSession, getStepUpSession) !== null && busy;
	// Sending again posts the same key and text: the hub derives the message id from them, so it never doubles.
	const submit = async (resend = false) => {
		if (busy || (sent && !resend) || problem) return;
		setBusy(true);
		setResult(null);
		try {
			const reply = await answerCrewDecision(session.sessionId ?? "", { key: decision.key, text }, session.machine);
			const delivery = readDelivery(reply);
			if (delivery !== "pending" && delivery.state === "failed")
				setResult({ tone: "bad", text: `Failed: ${delivery.reason}` });
			else board.markSent(id, Date.now());
		} catch (error) {
			if (error instanceof StepUpCancelledError) {
				setResult({ tone: "warn", text: "Cancelled. Nothing was sent; your answer is still here." });
				return;
			}
			const failure = messageFailure(error);
			setResult({ tone: failure.kind === "uncertain" ? "warn" : "bad", text: failure.text });
		} finally {
			setBusy(false);
			onChanged();
		}
	};
	return (
		<form
			className="attn-answer"
			onSubmit={event => {
				event.preventDefault();
				void submit();
			}}
		>
			<label className="attn-answer-label">
				<span className="sd-hint">Your answer to {decision.key}</span>
				<textarea
					className="input attn-answer-text"
					rows={3}
					value={text}
					maxLength={MAX_CREW_ANSWER_CHARS}
					disabled={busy || (sent && !unrecorded)}
					onChange={event => board.setDraft(id, event.target.value)}
				/>
			</label>
			<div className="sd-row">
				<button
					type="submit"
					className="btn"
					data-size="sm"
					data-variant="primary"
					disabled={busy || sent || problem !== null}
					title={problem ?? undefined}
				>
					{busy ? "Sending…" : "Send answer"}
				</button>
			</div>
			{problem && !sent && problem !== EMPTY_ANSWER && <p className="sd-hint">{problem}</p>}
			{confirming && (
				<p className="sd-hint" role="status">
					Waiting for your confirmation code…
				</p>
			)}
			{sent && (
				<p className="sd-result" data-tone={unrecorded ? "warn" : "ok"} role="status">
					{unrecorded ? NOT_RECORDED_TEXT : SENT_TEXT}
				</p>
			)}
			{unrecorded && (
				<div className="sd-row">
					<button
						type="button"
						className="btn"
						data-size="sm"
						disabled={busy || problem !== null}
						onClick={() => void submit(true)}
					>
						{busy ? "Sending…" : "Resend"}
					</button>
				</div>
			)}
			{result && (
				<p className="sd-result" data-tone={result.tone} role={result.tone === "bad" ? "alert" : "status"}>
					{result.text}
				</p>
			)}
		</form>
	);
}

function LastWork({ work, now }: { work: HubCrewLastWork; now: number }) {
	return (
		<section className="attn-sec" aria-label="Last work">
			<h4 className="attn-title">
				Last work{work.source === "handoff" ? " (handoff)" : ""}
				{work.updatedAt ? ` · ${ago(work.updatedAt * 1000, now)}` : ""}
			</h4>
			<p className="attn-text">{work.text}</p>
		</section>
	);
}

/**
 * A plain row that waits on a question, a plan or a terminal dialog: the question (the same `GET …/ask` the drawer
 * reads) and the session's brief. Mounted only for rows that need you, so nothing else is fetched.
 */
function SessionWaiting({
	session,
	now,
	machineName,
	locked,
	drawer,
	onOpen,
	onChanged,
}: {
	session: HubSession;
	now: number;
	machineName: string;
	locked: string | null;
	drawer: DrawerView | null;
	onOpen: () => void;
	onChanged: () => void;
}) {
	const version = useHubVersion(session.machine, true);
	const principal = usePrincipal();
	const [briefDenied, setBriefDenied] = useState(false);
	const [infoDenied, setInfoDenied] = useState(false);
	const asks = Boolean(session.inputRequired) || Boolean(session.planReview);
	const isCrew = session.crew !== undefined;
	const sessionId = session.sessionId ?? "";
	const brief = useQuery(
		["session-brief", session.machine ?? "", sessionId],
		({ signal }) => getSessionBrief(sessionId, session.machine, signal),
		{
			enabled:
				!isCrew &&
				!drawer &&
				sessionId !== "" &&
				capabilityState(version.data ?? null, "sessionBrief") === "on" &&
				hasPermission(principal, "watch") &&
				!briefDenied,
			pollMs: 15_000,
			scope: "local",
			retain: false,
		},
	);
	if (brief.error && isForbidden(brief.error) && !briefDenied) setBriefDenied(true);
	const info = useQuery(
		["session-info", session.machine ?? "", sessionId],
		({ signal }) => getSessionInfo(sessionId, signal, session.machine),
		{
			enabled: asks && sessionId !== "" && hasPermission(principal, "session_info") && !infoDenied,
			pollMs: 60_000,
			scope: "local",
		},
	);
	if (info.error && isForbidden(info.error) && !infoDenied) setInfoDenied(true);
	useRowChangeRefetch(
		session,
		asks && sessionId !== "" && hasPermission(principal, "session_info") && !infoDenied,
		info.refetch,
	);
	useRowChangeRefetch(
		session,
		!isCrew &&
			!drawer &&
			sessionId !== "" &&
			capabilityState(version.data ?? null, "sessionBrief") === "on" &&
			hasPermission(principal, "watch") &&
			!briefDenied,
		brief.refetch,
	);
	const data = hasPermission(principal, "watch") && !briefDenied ? (brief.data ?? null) : null;
	return (
		<CapabilityCheckContext.Provider
			value={{
				error: version.data ? null : (version.error?.message ?? null),
				retry: version.refetch,
				unavailable: null,
			}}
		>
			{session.planReview && <h4 className="sd-qhead">{session.planReview.title}</h4>}
			{asks && (
				<SessionAskPanel
					session={session}
					machineName={machineName}
					capability={capabilityState(version.data ?? null, "askAnswer")}
					interruptMode={
						info.data
							? (info.data.interruptMode ?? null)
							: info.error || !hasPermission(principal, "session_info")
								? null
								: undefined
					}
					locked={locked}
					waitingText={waitingText(session, now)}
					onOpen={onOpen}
					onChanged={onChanged}
					brief={data}
					formNote={
						drawer ? (drawer.tab === "summary" ? "Answer below." : "Answer on the Summary tab.") : undefined
					}
					formAction={
						drawer && drawer.tab !== "summary" && asks ? (
							<button type="button" className="btn" data-size="sm" onClick={drawer.showSummary}>
								Answer
							</button>
						) : undefined
					}
				/>
			)}
			{terminalWaiting(session) !== null && !asks && <p className="attn-text">{terminalWaiting(session)?.line}</p>}
			{!isCrew && !drawer && (
				<>
					<BriefStanding standing={standing(session, data, false)} now={now} />
					<BriefLatestMessage brief={data} now={now} />
				</>
			)}
		</CapabilityCheckContext.Provider>
	);
}

/**
 * "Waiting for you" under a row that needs the owner: a crew supervisor's decisions (each with an answer box), alerts and
 * stuck members, then what it last did; for any other row, the question it asks and its brief. Rendered once per
 * session: the Sessions table puts it under the row's single top-level entry, never in a crew group's lane list.
 */
export function AttentionPanel({
	session,
	now,
	machineName,
	locked,
	board,
	drawer,
	onOpen,
	onChanged,
}: {
	session: HubSession;
	now: number;
	machineName: string;
	locked: string | null;
	board: AnswerBoard;
	/** Set for the strip at the top of an open drawer: the tab showing, and a way to switch to the Summary tab. */
	drawer: DrawerView | null;
	onOpen: () => void;
	onChanged: () => void;
}) {
	const crew = session.crew;
	const summary = crew?.role === "supervisor" ? crew.summary : null;
	const decisions = summary?.decisions ?? [];
	const alerts = summary?.alerts ?? [];
	const trouble = summary?.trouble ?? [];
	const lastWork = (summary ? summary.lastWork : crew?.lastWork) ?? null;
	const waits =
		!session.attentionOnly &&
		(Boolean(session.inputRequired) || Boolean(session.planReview) || terminalWaiting(session) !== null);
	return (
		<details
			open
			className="attn-panel"
			data-placement={drawer ? "drawer" : "row"}
			data-session={session.sessionId ?? session.instanceId}
		>
			<summary className="attn-head">Waiting for you</summary>
			{decisions.length > 0 && (
				<section className="attn-sec" aria-label="Decisions">
					<ul className="attn-list">
						{decisions.map(d => (
							<li key={d.key} className="attn-item">
								<div className="attn-meta">
									<Badge tone="warn">Decision</Badge>
									<code className="mono">{d.key}</code>
									<span className="sd-hint">asked {ago(d.createdAt * 1000, now) || "just now"}</span>
								</div>
								<p className="attn-text">{d.question}</p>
								<AnswerBox
									session={session}
									decision={d}
									board={board}
									locked={locked}
									now={now}
									onChanged={onChanged}
								/>
							</li>
						))}
					</ul>
				</section>
			)}
			{alerts.length > 0 && (
				<section className="attn-sec" aria-label="Run alerts">
					<ul className="attn-list">
						{alerts.map(a => (
							<li key={a.kind} className="attn-item">
								<div className="attn-meta">
									<Badge tone="bad">Alert</Badge>
									<span className="attn-text">{a.text}</span>
								</div>
							</li>
						))}
					</ul>
				</section>
			)}
			{trouble.length > 0 && (
				<section className="attn-sec" aria-label="Stuck members">
					<ul className="attn-list">
						{trouble.map(t => (
							<li key={t.name} className="attn-item">
								<div className="attn-meta">
									<Badge tone="warn">Stuck</Badge>
									<span className="cell-primary">{t.name}</span>
									{t.title && <span className="crew-lane-title">{t.title}</span>}
									<span className="sd-hint">
										{t.kind} · {ago(t.since * 1000, now) || "just now"}
									</span>
								</div>
								{t.note && <p className="attn-text">{t.note}</p>}
							</li>
						))}
					</ul>
				</section>
			)}
			{lastWork && lastWork.text && <LastWork work={lastWork} now={now} />}
			{waits && (
				<SessionWaiting
					session={session}
					now={now}
					machineName={machineName}
					locked={locked}
					drawer={drawer}
					onOpen={onOpen}
					onChanged={onChanged}
				/>
			)}
		</details>
	);
}

import { TAILNET_NOTE, useCfRemote } from "../data/listener-scope";
import { useState } from "react";
import { useFleet } from "../app/machine";
import { ApiError } from "../api";
import {
	getInbox,
	type InboxItem,
	inboxPollMs,
	ALERT_DEFERRED,
	ownerAlertNote,
	NOT_KEPT_HERE,
	NOTHING_IN_INBOX,
	OWNER_ASSIGNEE,
	reassignFailure,
	reassignItem,
	waitingFor,
} from "../data/inbox";
import { getSessionInfo, getHubSessions, type HubSession } from "../data/hub";
import { hasPermission, isRestricted, usePrincipal } from "../data/me";
import { RESTART_FOR_PLAN } from "../data/plan-review";
import { getSessionBrief, isForbidden, standing } from "../data/session-brief";
import { capabilityState, useHubVersion } from "../data/session-capabilities";
import { auditTime } from "../data/people";
import { useKept } from "../data/kept";
import { useQuery } from "../data/query";
import { machineStateOfId, serverNow } from "../app/machine-state";
import { EmptyState, StatusLine } from "../ui";
import { useSettled } from "../ui/scroll-activity";
import { CapabilityCheckContext } from "./CapabilityChecking";
import { NotesJobLine, type PlanNotesJobs, usePlanNotesJobs } from "./PlanNotesJobs";
import { PlanReviewPanel } from "./PlanReviewPanel";
import { SessionAskPanel } from "./SessionAskPanel";
import { openSession } from "./SessionsRoute";
import { waitingText } from "./SessionDrawer";
import { BriefLatestMessage, BriefStanding } from "./SessionSummary";
import { isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./settings/access-common";
import "./hub.css";
import "./ops.css";
import "./settings/access.css";

interface ReviewProps {
	item: InboxItem;
	now: number;
	active: boolean;
	notes: PlanNotesJobs;
	onChanged: () => void;
}

/** The review keeps the last listed session for this long when a payload leaves it out. */
const SESSION_KEEP_MS = 10_000;

/** The body mounts only once the session is in the live list (or was within the last 10 s), so hook order never changes. */
function InboxReview({ session: listed, ...rest }: ReviewProps & { session: HubSession | undefined }) {
	const session = useKept(listed, SESSION_KEEP_MS);
	if (!session)
		return <p className="sd-hint">This session is not in the live list right now; it refreshes every 5 s.</p>;
	return <InboxReviewBody {...rest} session={session} />;
}

function InboxReviewBody({ item, session, now, active, notes, onChanged }: ReviewProps & { session: HubSession }) {
	const version = useHubVersion(item.machine, active);
	const principal = usePrincipal();
	const [open, setOpen] = useState<string | null>(null);
	const [briefDenied, setBriefDenied] = useState(false);
	const [infoDenied, setInfoDenied] = useState(false);
	const brief = useQuery(
		["session-brief", session.machine ?? "", session.sessionId ?? ""],
		({ signal }) => getSessionBrief(session.sessionId ?? item.session, session.machine, signal),
		{
			enabled:
				active &&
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
		["session-info", item.machine, item.session],
		({ signal }) => getSessionInfo(item.session, signal, item.machine),
		{
			enabled: active && item.kind === "question" && hasPermission(principal, "session_info") && !infoDenied,
			pollMs: 60_000,
			scope: "local",
		},
	);
	if (info.error && isForbidden(info.error) && !infoDenied) setInfoDenied(true);
	const cfRemote = useCfRemote(session);
	const planNotes = notes.job(session);
	const data = hasPermission(principal, "watch") && !briefDenied ? (brief.data ?? null) : null;
	return (
		<CapabilityCheckContext.Provider
			value={{
				error: version.data ? null : (version.error?.message ?? null),
				retry: version.refetch,
				unavailable: null,
			}}
		>
			{item.kind === "question" && (
				<SessionAskPanel
					session={session}
					machineName={item.machineName}
					capability={capabilityState(version.data ?? null, "askAnswer")}
					interruptMode={
						info.data
							? (info.data.interruptMode ?? null)
							: info.error || !hasPermission(principal, "session_info")
								? null
								: undefined
					}
					locked={null}
					waitingText={waitingText(session, now)}
					onOpen={() => {
						setOpen(null);
						openSession(session.instanceId, false, session.machine).catch((e: unknown) =>
							setOpen(`Could not open: ${e instanceof Error ? e.message : String(e)}`),
						);
					}}
					onChanged={onChanged}
					brief={data}
				/>
			)}
			{open && <NoticeLine notice={{ tone: "bad", text: open }} />}
			{item.kind === "plan" && (
				<>
					<h4 className="sd-qhead">{session.planReview?.title}</h4>
					{session.planControl === "supported" && cfRemote ? (
						<p className="sd-hint">{TAILNET_NOTE}</p>
					) : session.planControl === "supported" ? (
						<>
							<PlanReviewPanel
								session={session}
								onChanged={onChanged}
								compact
								notes={{
									capability: capabilityState(version.data ?? null, "planNotes"),
									machineName: item.machineName,
									pending: planNotes?.state === "pending",
									start: r => notes.start(session, r),
								}}
							/>
							<NotesJobLine job={planNotes} onRecheck={() => notes.recheck(session)} />
						</>
					) : session.planControl === undefined ? (
						<p className="sd-hint">Open the session to review this plan.</p>
					) : (
						<p className="hub-warn">{RESTART_FOR_PLAN}</p>
					)}
				</>
			)}
			{(item.kind === "input" || item.kind === "terminal") && (
				<>
					<BriefStanding standing={standing(session, data, false)} now={now} />
					<BriefLatestMessage brief={data} now={now} />
				</>
			)}
		</CapabilityCheckContext.Provider>
	);
}

/** One session that waits for an answer: what it needs, where, for how long, and who has it. */
function ItemCard({
	item,
	now,
	owner,
	session,
	notes,
	active,
	onChanged,
}: {
	item: InboxItem;
	now: number;
	owner: boolean;
	session: HubSession | undefined;
	notes: PlanNotesJobs;
	active: boolean;
	onChanged: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(null);

	const reassign = async (person: string) => {
		if (person === item.assignee.id || person === "") return;
		setBusy(true);
		setNotice(null);
		try {
			await reassignItem(item.id, person);
			onChanged();
		} catch (error) {
			if (isCancelled(error)) setNotice({ tone: "ok", text: "Cancelled. Nothing changed." });
			else {
				const failure = reassignFailure(error);
				setNotice({ tone: "bad", text: failure.text });
				if (failure.reload) onChanged();
			}
		} finally {
			setBusy(false);
		}
	};

	// A machine that is only quiet (one missed try) shows nothing; the badge is for one that is held or unreachable.
	const state = machineStateOfId(useFleet(), item.machine);
	const staleShown = state === null || ["held", "unreachable", "connecting"].includes(state);
	const where = item.sessionName || item.session;
	const label = `${item.kindLabel} in ${item.project ? `${item.project}, ` : ""}${where}`;
	// The owner is always a choice; the hub lists the rest.
	const choices = item.assignees.some(a => a.id === item.assignee.id)
		? item.assignees
		: [...item.assignees, item.assignee];
	return (
		<article className="held-item" data-anchor="" aria-label={label} data-stale={item.stale || undefined}>
			<header className="held-head">
				<b>{item.kindLabel}</b>
				{item.escalated && (
					<span
						className="badge"
						data-tone="bad"
						title={item.escalatedAt ? auditTime(item.escalatedAt / 1000) : undefined}
					>
						Escalated
					</span>
				)}
				{item.held > 0 && (
					<span className="badge" data-tone="warn">
						{item.held} held {item.held === 1 ? "answer" : "answers"}
					</span>
				)}
				{item.stale && staleShown && (
					<span
						className="badge"
						data-tone="neutral"
						title="The machine did not answer just now; this is its last known state."
					>
						Stale
					</span>
				)}
				<span className="ops-dim">
					{[item.project, item.machineName].filter(Boolean).join(" on ")} · {where} · {waitingFor(item.since, now)}{" "}
					(since {auditTime(item.since / 1000)})
				</span>
			</header>
			{ownerAlertNote(item, owner) && (
				<p className="ops-dim" role="status">
					{ownerAlertNote(item, owner)}
				</p>
			)}
			{item.alertState === "deferred" && (
				<p className="ops-dim" role="status">
					{ALERT_DEFERRED}
				</p>
			)}
			{item.note && (
				<p className="hub-notice" data-tone="warn" role="status">
					{item.note}
				</p>
			)}
			{item.heldBy && item.heldBy.length > 0 && (
				<p className="ops-dim">Held answers from {item.heldBy.join(", ")}.</p>
			)}
			<a className="btn" data-size="sm" href={`#/sessions/${encodeURIComponent(item.session)}`}>
				Open session
			</a>
			{item.canAnswer && (
				<InboxReview item={item} session={session} now={now} active={active} notes={notes} onChanged={onChanged} />
			)}
			<div className="held-foot">
				<span>
					Assigned to <b>{item.assignee.name}</b>
					{!item.canAnswer && <span className="ops-dim"> · you can't answer it</span>}
				</span>
				{item.canReassign && (
					<label className="ops-check">
						<span>Reassign</span>
						<select
							className="input"
							aria-label={`Reassign ${label}`}
							value={item.assignee.id}
							disabled={busy}
							onChange={e => void reassign(e.target.value)}
						>
							{choices.map(person => (
								<option key={person.id} value={person.id}>
									{person.id === OWNER_ASSIGNEE ? `${person.name} (owner)` : person.name}
								</option>
							))}
						</select>
					</label>
				)}
			</div>
			<NoticeLine notice={notice} />
		</article>
	);
}

/** Inbox › Inbox items: every session that waits for a plan, a question, an input or a terminal answer. */
export function InboxItemsPanel({ active }: { active: boolean }) {
	const owner = !isRestricted(usePrincipal());
	const [refreshS, setRefreshS] = useState<number | null>(null);
	const inboxQuery = useQuery(["hub-inbox"], ({ signal }) => getInbox(signal), {
		enabled: active,
		scope: "local",
		pollMs: inboxPollMs(refreshS),
		streamed: true,
	});
	// While a finger is scrolling the list, updates wait until the scroll settles.
	const settledInbox = useSettled(inboxQuery.data);
	const inbox = { ...inboxQuery, data: settledInbox };
	const sessionsQuery = useQuery(["hub-sessions"], ({ signal }) => getHubSessions(signal), {
		enabled: active,
		pollMs: 5000,
		scope: "local",
		streamed: true,
	});
	const sessions = { ...sessionsQuery, data: useSettled(sessionsQuery.data) };
	const notes = usePlanNotesJobs(sessions.refetch);
	const fleet = useFleet();
	const selfId = fleet?.find(m => m.self)?.id;
	const refetchAll = () => {
		inbox.refetch();
		sessions.refetch();
	};
	// Follow the hub's own refresh interval.
	if (inbox.data && inbox.data.refreshS !== refreshS) setRefreshS(inbox.data.refreshS);
	useRevalidate(inbox, active);
	if (inbox.error && inbox.data === null && inbox.error instanceof ApiError && inbox.error.status === 404)
		return <EmptyState title="No inbox on this hub" hint={NOT_KEPT_HERE} />;
	return (
		<section aria-label="Inbox items" className="access-tab">
			<h2 className="access-subhead">Inbox items{inbox.data ? ` (${inbox.data.count})` : ""}</h2>
			<StatusLine
				tone={inbox.data?.notices.some(n => n.kind === "unreachable") ? "bad" : "dim"}
				title={inbox.data?.notices.map(n => n.text).join(" ")}
			>
				{inbox.data?.notices.length ? inbox.data.notices.map(n => n.text).join(" ") : null}
			</StatusLine>
			<Loaded query={inbox} what="the inbox">
				{data => (
					<>
						{data.items.length === 0 ? (
							<EmptyState
								title={NOTHING_IN_INBOX}
								hint="Plans, questions and inputs that sessions wait on show up here."
							/>
						) : (
							data.items.map(item => (
								<ItemCard
									key={item.id}
									item={item}
									now={serverNow(data.now, inbox.updatedAt)}
									owner={owner}
									active={active}
									notes={notes}
									session={sessions.data?.sessions.find(
										s => s.sessionId === item.session && (!fleet || (s.machine ?? selfId) === item.machine),
									)}
									onChanged={refetchAll}
								/>
							))
						)}
						{data.checkedAt ? (
							<p className="ops-dim">
								Checked {auditTime(data.checkedAt / 1000)}
								{data.refreshS ? ` · refreshes every ${data.refreshS} s` : ""}
							</p>
						) : null}
					</>
				)}
			</Loaded>
		</section>
	);
}

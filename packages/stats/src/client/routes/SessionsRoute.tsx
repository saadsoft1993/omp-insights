import { Play, Plus } from "lucide-react";
import { CrewMembers } from "../components/CrewMembers";
import {
	arrangeCrews,
	crewCounts,
	crewKey,
	crewSupervisorLine,
	readCrewOpen,
	writeCrewOpen,
} from "../data/crew-groups";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { machineCues, machineStateOf, serverNow, useSecondTicker } from "../app/machine-state";
import { streamCue, useHubStreamStatus } from "../data/hub-stream-state";
import { useSessionGone } from "../data/session-gone";
import { useStickyPins } from "../data/sticky";
import { useSettled } from "../ui/scroll-activity";
import {
	ALL_MACHINES,
	type FleetMachine,
	machineView,
	shortMachineName,
	useFleet,
	useSelectedMachine,
} from "../app/machine";
import { attentionRows, openDecisionKeys, pruneAnswers } from "../data/crew-attention";
import { formatCost } from "../data/formatters";
import { ownerNameOf, usePrincipal } from "../data/me";
import {
	createProject,
	getHubLink,
	getHubProjects,
	getHubCrewAttention,
	getHubSessions,
	getProjectParents,
	type HubProject,
	type HubSession,
	type HubSessionsMachine,
	type HubStarted,
	startHubSession,
} from "../data/hub";
import { needsYou } from "../data/plan-review";
import { useQuery } from "../data/query";
import { sessionDisplayName } from "../data/session-controls";
import {
	getSessionSubagents,
	type SessionSubagent,
	SUBAGENT_STATUS,
	subagentsFailure,
	subagentsUnavailable,
} from "../data/session-subagents";
import { createAndStartProject, sessionOpenUrl, validProjectName } from "../data/session-start";
import {
	sessionsSubtitle,
	machineDown,
	machineHeld,
	matchesFilter,
	projectFolder,
	providerColor,
	rowKey,
	sessionKey,
	sessionStatus,
	shortModelName,
} from "../data/session-view";
import {
	Badge,
	EmptyState,
	formatCompactDuration,
	LabelCell,
	MachineCell,
	Modal,
	ModelCell,
	PageHeader,
	RelativeDateCell,
	SearchInput,
	StatusCell,
	StatusLine,
	Table,
	TableSkeleton,
} from "../ui";
import { ago, type Notice, NoticeLine } from "./hub-common";
import { usePlanNotesJobs } from "./PlanNotesJobs";
import { AttentionPanel, type AnswerBoard, type DrawerView } from "./AttentionPanel";
import { SessionDrawer } from "./SessionDrawer";

export interface SessionsRouteProps {
	active: boolean;
	/** Session named by the URL (`#/sessions/<sessionId>`), or null for the list. */
	selected: string | null;
	onSelect: (key: string | null) => void;
}

const REFRESH_MS = 5000;
const MAX_PROJECTS = 60;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * collab-web is its own origin (:8796): open it in a new tab, never inside the dashboard. The tab is
 * opened during the click itself (Safari blocks tabs opened after an await) and cut off from this page
 * before the link is fetched, so the link is current and the opened page can't reach back in here.
 */
export async function openSession(instanceId: string, view: boolean, machine?: string): Promise<void> {
	const tab = window.open("about:blank", "_blank");
	if (tab) tab.opener = null;
	try {
		const link = await getHubLink(instanceId, view, machine);
		const url = sessionOpenUrl(link);
		if (tab) tab.location.replace(url);
		else window.open(url, "_blank", "noopener,noreferrer");
	} catch (error) {
		tab?.close();
		throw error;
	}
}

function machineColor(name: string): string {
	return machineView(name)?.accent ?? "#6c6c74";
}

export function SessionsRoute({ active, selected, onSelect }: SessionsRouteProps) {
	const principal = usePrincipal();
	const owner = ownerNameOf(principal.person);
	// The hub's own aggregated list (every machine in fleet mode); the header machine filters it here.
	const sessions = useQuery(["hub-sessions"], ({ signal }) => getHubSessions(signal), {
		enabled: active,
		pollMs: REFRESH_MS,
		scope: "local",
		streamed: true,
	});
	// Runs that need the owner (owner only: a person's session never asks the hub for it). A hub without the endpoint
	// answers an error, which simply lists none.
	const attention = useQuery(["hub-crew-attention"], ({ signal }) => getHubCrewAttention(signal), {
		enabled: active && principal.kind === "owner",
		pollMs: REFRESH_MS,
		scope: "local",
		countsAsPagePolling: false,
		streamed: true,
	});
	const fleet = useFleet();
	const picked = useSelectedMachine();
	const all = !fleet || picked === undefined || picked === ALL_MACHINES;
	const [notice, setNotice] = useState<Notice | null>(null);
	const [filter, setFilter] = useState("");
	// Open non-crew rows (one at a time). A crew group's own choice is kept apart, so opening a row never closes it.
	const [plainOpen, setPlainOpen] = useState<ReadonlySet<string>>(new Set());
	const [crewOpen, setCrewOpen] = useState<Record<string, boolean>>(readCrewOpen);
	const [starting, setStarting] = useState(false);
	const notes = usePlanNotesJobs(sessions.refetch);
	// While a finger is scrolling the list, updates wait until the scroll settles.
	const data = useSettled(sessions.data);
	// Ages are measured on the hub's clock: its `now`, plus the time since this page received it.
	const serverClock = serverNow(data?.now, sessions.updatedAt);
	// What was typed (and sent) per decision lives here, so a refetch of the rows never loses it.
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const [sentAnswers, setSentAnswers] = useState<Record<string, number>>({});
	const board = useMemo<AnswerBoard>(
		() => ({
			drafts,
			sent: sentAnswers,
			setDraft: (key, text) => setDrafts(d => ({ ...d, [key]: text })),
			markSent: (key, at) => setSentAnswers(d => ({ ...d, [key]: at })),
		}),
		[drafts, sentAnswers],
	);
	const runs = attention.data?.runs;
	const strays = useMemo(() => attentionRows(data?.sessions ?? [], runs), [data, runs]);
	// Once the supervisor has recorded an answer its decision leaves the list: the box and its "Sent" note go too.
	useEffect(() => {
		if (!data) return;
		const open = openDecisionKeys([...data.sessions, ...strays]);
		setDrafts(d => pruneAnswers(d, open));
		setSentAnswers(d => pruneAnswers(d, open));
	}, [data, strays]);

	const names = useMemo(() => {
		const map = new Map<string, string>();
		for (const m of fleet ?? []) map.set(m.id, m.name);
		for (const m of data?.machines ?? []) map.set(m.id, m.name);
		return map;
	}, [fleet, data?.machines]);
	const nameOf = useCallback((s: HubSession) => names.get(s.machine ?? "") ?? s.machine ?? "This machine", [names]);

	const scoped = useMemo(
		() => [...(data?.sessions ?? []), ...strays].filter(s => all || s.machine === picked),
		[data, strays, all, picked],
	);
	// Members nest under their supervisor's row; a match on a member keeps its supervisor listed.
	const arranged = useMemo(() => arrangeCrews(scoped), [scoped]);
	const rows = useMemo(() => {
		const hit = (s: HubSession) => matchesFilter(s, filter, nameOf(s));
		return arranged.rows.filter(s => hit(s) || (arranged.childrenOf.get(rowKey(s))?.some(hit) ?? false));
	}, [arranged, filter, nameOf]);
	const crewIsOpen = (s: HubSession & { crew: NonNullable<HubSession["crew"]> }) =>
		filter.trim() !== "" || (crewOpen[crewKey(s)] ?? true);

	// The URL names a session id; an execute moves the instance to a new id, so follow the instance.
	const followed = useRef<{ machine?: string; instanceId: string } | null>(null);
	const listed = useMemo(() => {
		if (!selected || !data) return undefined;
		const direct = data.sessions.find(s => sessionKey(s) === selected || s.instanceId === selected);
		if (direct) return direct;
		const f = followed.current;
		return f ? data.sessions.find(s => s.instanceId === f.instanceId && s.machine === f.machine) : undefined;
	}, [selected, data]);
	// One payload that misses the session is not its end: the drawer keeps the last known row until two payloads in a row
	// and five seconds say it is gone.
	const gone = useSessionGone(selected, listed !== undefined, data?.now, sessions.refetch);
	const lastListed = useRef<{ selected: string | null; session: HubSession | undefined }>({
		selected: null,
		session: undefined,
	});
	if (lastListed.current.selected !== selected) lastListed.current = { selected, session: undefined };
	if (listed) lastListed.current.session = listed;
	const current = listed ?? (selected && !gone ? lastListed.current.session : undefined);
	useEffect(() => {
		if (current) followed.current = { machine: current.machine, instanceId: current.instanceId };
		if (current && selected && sessionKey(current) !== selected && current.instanceId !== selected)
			onSelect(sessionKey(current));
	}, [current, selected, onSelect]);

	const open = (s: HubSession, view: boolean) => {
		setNotice(null);
		openSession(s.instanceId, view, s.machine).catch((error: unknown) => {
			setNotice({ tone: "bad", text: `Could not open: ${errorText(error)}` });
			sessions.refetch();
		});
	};

	// Every machine cue (held, unreachable, connecting) goes in the status line: a fixed place, never an inserted banner.
	const shownMachines = (data?.machines ?? []).filter(m => all || m.id === picked);
	const cues = machineCues(
		shownMachines,
		data ? { now: data.now, receivedAt: sessions.updatedAt } : undefined,
		useSecondTicker(shownMachines.some(m => machineStateOf(m) === "held")),
	);
	const streamStatus = useHubStreamStatus();
	const stream = streamCue(streamStatus, useSecondTicker(streamStatus.phase === "lost"));
	const cueText = [stream?.text, ...cues.map(cue => cue.text)].filter(Boolean).join(" · ");
	const cueExplained = cues.some(cue => cue.state === "unreachable")
		? `${cueText}. Rows of an unreachable machine are the last known state, greyed, with every control off.`
		: cueText;
	// Under All machines every machine gets a group: one without sessions says so instead of vanishing. With no
	// sessions anywhere the table's own empty state shows instead, with its Start action.
	const emptyGroups =
		fleet && all && data && !filter && scoped.length > 0
			? (
					data.machines ??
					fleet.map((m): HubSessionsMachine => ({ id: m.id, name: m.name, ok: m.ok, state: m.state, at: m.at }))
				)
					.filter(m => !scoped.some(s => s.machine === m.id))
					.map(m => {
						const cue = machineCues([m], data ? { now: data.now, receivedAt: sessions.updatedAt } : undefined)[0];
						return {
							key: m.id,
							label: (
								<MachineCell
									name={m.name}
									color={machineColor(m.name)}
									state={machineStateOf(m)}
									since={m.at ?? m.staleSince}
								/>
							),
							note:
								cue?.state === "unreachable"
									? `${m.name} is unreachable; its sessions are unknown`
									: `${m.name}: no live sessions${cue ? ` (${cue.short})` : ""}`,
						};
					})
			: undefined;
	const down = current ? machineDown(current, data?.machines) : null;
	/** "Waiting for you" for a row that needs the owner: in the table (`drawer` null) or at the top of its drawer. */
	const waitingPanel = (s: HubSession, drawer: DrawerView | null) => (
		<AttentionPanel
			session={s}
			now={serverClock}
			machineName={nameOf(s)}
			locked={machineDown(s, data?.machines) ? `${nameOf(s)} is unreachable, so nothing can be sent.` : null}
			board={board}
			drawer={drawer}
			onOpen={() => open(s, false)}
			onChanged={sessions.refetch}
		/>
	);
	const live = !sessions.error && !sessions.stale;
	const rowDown = (s: HubSession) => machineDown(s, data?.machines) !== null;
	const pinned = useStickyPins(rows, rowKey, needsYou);

	return (
		<div className="page">
			<PageHeader
				title="Sessions"
				description={
					data
						? `Live omp sessions ${fleet ? (all ? "on every machine" : `on ${names.get(picked ?? "") ?? picked}`) : "on this machine"}. ${
								streamStatus.phase === "live"
									? "Updates live."
									: `Updated ${new Date(data.now).toLocaleTimeString()} · refreshes every ${REFRESH_MS / 1000} seconds.`
							}`
						: `Live omp sessions ${fleet ? "on every machine" : "on this machine"}.`
				}
				actions={
					<>
						<a className="btn" data-variant="ghost" href="#/history">
							Old sessions
						</a>
						{!data?.empty && (
							<button type="button" className="btn" data-variant="primary" onClick={() => setStarting(true)}>
								<Plus size={14} /> Start a session
							</button>
						)}
					</>
				}
			/>
			<StatusLine
				tone={cues.some(cue => cue.state === "unreachable") ? "bad" : (stream?.tone ?? "dim")}
				title={cueExplained}
			>
				{cueText || null}
			</StatusLine>
			<NoticeLine notice={notice} />
			<Table<HubSession>
				variant="std"
				title="Live sessions"
				subtitle={
					data
						? sessionsSubtitle(
								scoped,
								(data.machines ?? []).filter(m => all || m.id === picked),
								rows.length,
								{ now: data.now, receivedAt: sessions.updatedAt },
							)
						: undefined
				}
				tools={
					<SearchInput value={filter} onChange={setFilter} placeholder="Filter sessions" label="Filter sessions" />
				}
				rows={rows}
				rowKey={rowKey}
				loading={!data && !sessions.error}
				error={!data && sessions.error ? `Could not load the sessions: ${sessions.error.message}` : undefined}
				onRetry={sessions.refetch}
				empty={
					filter ? (
						<EmptyState title="No session matches" hint={`Nothing matches “${filter}”.`} />
					) : data?.empty ? (
						<EmptyState
							title={data.empty}
							hint={`Ask ${owner} to share a session, a project or a machine with you.`}
						/>
					) : (
						<EmptyState title="No live omp sessions" hint="Start one, or run omp on a machine." />
					)
				}
				emptyAction={
					data?.empty && !filter ? undefined : filter ? (
						<button type="button" className="btn" data-size="sm" onClick={() => setFilter("")}>
							Clear the filter
						</button>
					) : (
						<button type="button" className="btn" data-size="sm" onClick={() => setStarting(true)}>
							Start a session
						</button>
					)
				}
				initialSort={{ key: "started", dir: "desc" }}
				emptyGroups={emptyGroups}
				pinned={pinned}
				stale={s => Boolean(s.stale)}
				selectedKey={
					current
						? arranged.rows.some(s => rowKey(s) === rowKey(current))
							? rowKey(current)
							: (arranged.groupOf.get(rowKey(current)) ?? rowKey(current))
						: null
				}
				onRowClick={s => {
					if (!s.attentionOnly) onSelect(sessionKey(s));
				}}
				onToggle={s => {
					const k = rowKey(s);
					if (s.crew?.role === "supervisor") {
						const key = crewKey({ machine: s.machine, crew: s.crew });
						const next = { ...crewOpen, [key]: !(crewOpen[key] ?? true) };
						setCrewOpen(next);
						writeCrewOpen(next);
						return;
					}
					setPlainOpen(on => (on.has(k) ? new Set() : new Set([k])));
				}}
				group={
					fleet && all
						? s => {
								const m = data?.machines?.find(item => item.id === s.machine);
								const name = nameOf(s);
								return {
									key: s.machine ?? "",
									label: (
										<>
											<MachineCell
												name={name}
												color={machineColor(name)}
												state={m ? machineStateOf(m) : undefined}
												since={m?.at ?? m?.staleSince}
											/>
										</>
									),
								};
							}
						: undefined
				}
				expanded={s => {
					const subagents = () => (
						<SessionSubagents
							session={s}
							machineName={nameOf(s)}
							down={rowDown(s)}
							parentLive={live && !s.stale}
						/>
					);
					// While a row's drawer is open its panel is the strip at the top of the drawer: one per session.
					const panel =
						needsYou(s) && !(current !== undefined && rowKey(current) === rowKey(s))
							? waitingPanel(s, null)
							: null;
					const withPanel = (body: ReactNode) =>
						panel ? (
							<>
								{panel}
								{body}
							</>
						) : (
							body
						);
					if (s.crew?.role === "supervisor")
						return withPanel(
							crewIsOpen({ ...s, crew: s.crew }) ? (
								<CrewMembers
									supervisor={s}
									members={arranged.childrenOf.get(rowKey(s)) ?? []}
									sessions={scoped}
									selected={current ? sessionKey(current) : null}
									now={serverClock}
									onSelect={onSelect}
									subagents={subagents}
									rowDown={rowDown}
								/>
							) : null,
						);
					return withPanel(plainOpen.has(rowKey(s)) ? subagents() : null);
				}}
				columns={[
					{
						key: "session",
						header: "Session",
						sort: s => sessionDisplayName(s).toLowerCase(),
						render: s => {
							const status = sessionStatus(s, rowDown(s));
							const crew = s.crew;
							const down = crew?.role === "supervisor" ? crewCounts(crew).down : 0;
							const tone = down > 0 ? "warn" : status.tone;
							const title = crew?.title.toLowerCase();
							const tab =
								crew && s.herdr?.tab && title && s.herdr.tab.toLowerCase().includes(title)
									? null
									: (s.herdr?.tab ?? null);
							const lead = !crew
								? []
								: s.attentionOnly
									? [`crew ${crew.run}${crew.project ? ` · ${crew.project}` : ""}`, "supervisor not running"]
									: crew.role === "supervisor"
										? [crewSupervisorLine(crew)]
										: [
												arranged.groupOf.has(rowKey(s))
													? `crew ${crew.run} · ${crew.title}`
													: `crew ${crew.run} · supervisor session not listed`,
											];
							const sub = [
								...lead,
								crew?.role === "supervisor" ? null : s.herdr?.workspace ? "herdr" : null,
								crew?.role === "supervisor" ? null : tab,
								s.agentsRunning
									? `${s.agentsRunning} subagent${s.agentsRunning === 1 ? "" : "s"} running`
									: null,
								s.planReview ? "plan to approve" : null,
							].filter(Boolean);
							return (
								<LabelCell
									lead={
										<span className="sd-dot" data-tone={tone} data-live={status.live} aria-hidden="true" />
									}
									primary={
										crew?.role === "supervisor" ? (
											<>
												{sessionDisplayName(s)} <Badge tone="accent">Crew</Badge>
											</>
										) : (
											sessionDisplayName(s)
										)
									}
									secondary={sub.length ? sub.join(" · ") : (s.workspace ?? "Other")}
								/>
							);
						},
					},
					...(fleet
						? [
								{
									key: "machine",
									width: 160,
									header: "Machine",
									kind: "machine" as const,
									priority: 2 as const,
									sort: (s: HubSession) => nameOf(s),
									render: (s: HubSession) => (
										<MachineCell
											name={shortMachineName(nameOf(s))}
											color={machineColor(nameOf(s))}
											reachable={!rowDown(s)}
											lastKnown={machineHeld(s, data?.machines)}
											since={
												data?.machines?.find(m => m.id === s.machine)?.at ??
												data?.machines?.find(m => m.id === s.machine)?.staleSince
											}
										/>
									),
								},
							]
						: []),
					{
						key: "project",
						width: 170,
						header: "Project",
						priority: 2,
						sort: s => projectFolder(s),
						render: s => <LabelCell primary={projectFolder(s) || "—"} secondary={s.workspace ?? "Other"} />,
					},
					{
						key: "status",
						width: 120,
						header: "Status",
						kind: "status",
						sort: s => sessionStatus(s, rowDown(s)).label,
						render: s => {
							const status = sessionStatus(s, rowDown(s));
							return (
								<StatusCell tone={status.tone} live={status.live}>
									{status.label}
								</StatusCell>
							);
						},
					},
					{
						key: "model",
						width: 120,
						header: "Model",
						kind: "model",
						priority: 3,
						sort: s => s.model?.id ?? null,
						render: s =>
							s.model?.id ? (
								<span title={`${s.model.provider ?? ""}/${s.model.id}`}>
									<ModelCell name={shortModelName(s.model.id)} color={providerColor(s.model.provider)} />
								</span>
							) : (
								"—"
							),
					},
					{
						key: "started",
						width: 110,
						header: "Started",
						kind: "date",
						priority: 3,
						sort: s => s.startedAt ?? null,
						render: s => (s.startedAt ? <RelativeDateCell value={s.startedAt} now={serverClock} /> : "—"),
					},
					{
						key: "activity",
						width: 120,
						header: "Last activity",
						kind: "date",
						priority: 2,
						sort: s => s.lastActivityAt ?? null,
						render: s =>
							s.lastActivityAt ? (
								<RelativeDateCell value={s.lastActivityAt} now={serverClock} />
							) : (
								<span
									title={
										s.lastActivityAt === undefined
											? "Update this machine's hub to show it"
											: "Not recorded yet"
									}
								>
									—
								</span>
							),
					},
					{
						key: "cost",
						width: 110,
						header: "Cost so far",
						kind: "money",
						sort: s => s.costSoFar ?? null,
						render: s =>
							typeof s.costSoFar === "number" ? (
								formatCost(s.costSoFar)
							) : (
								<span
									title={
										s.costSoFar === undefined ? "Update this machine's hub to show it" : "Not recorded yet"
									}
								>
									—
								</span>
							),
					},
				]}
			/>
			{selected && data && !current && gone && (
				<Modal open title="Session ended" onClose={() => onSelect(null)} cancelLabel="Back to sessions">
					<p>
						It is no longer running, or it stopped sharing. Its transcript stays on the machine: find it in Old
						sessions.
					</p>
				</Modal>
			)}
			{current && (
				<SessionDrawer
					key={`${current.machine ?? ""}:${current.instanceId}`}
					session={current}
					now={serverClock}
					machineName={nameOf(current)}
					down={down}
					active={active}
					onClose={() => onSelect(null)}
					onOpen={open}
					onChanged={sessions.refetch}
					onEnded={n => {
						setNotice(n);
						onSelect(null);
					}}
					onShared={setNotice}
					notesJob={notes.job(current)}
					startNotes={notes.start}
					onRecheckNotes={() => notes.recheck(current)}
					attention={view =>
						needsYou(current) ? waitingPanel(current, { tab: view.tab, showSummary: view.showSummary }) : null
					}
				/>
			)}
			<StartDialog
				open={starting}
				active={active}
				fleet={fleet}
				header={all ? null : (picked ?? null)}
				onClose={() => setStarting(false)}
				onStarted={sessions.refetch}
			/>
		</div>
	);
}

/**
 * A live row's subagents. An unreachable machine is not asked (a held one is, without `parentLive`); any request gives up after
 * `SUBAGENTS_TIMEOUT_MS` with an error and Try again. When `parentLive` flips, the list on screen stays until the
 * new answer lands, so a flapping machine never drops it back to a skeleton.
 */
function SessionSubagents({
	session,
	machineName,
	down,
	parentLive,
}: {
	session: HubSession;
	machineName: string;
	down: boolean;
	parentLive: boolean;
}) {
	const list = useQuery(
		["live-subagents", session.machine ?? "", session.sessionId ?? "", parentLive],
		async ({ signal }) => ({ items: await getSessionSubagents(session, parentLive, signal) }),
		// One expanded row's detail: the page's own refresh is the sessions list.
		{ scope: "local", enabled: !down, pollMs: 15_000, countsAsPagePolling: false },
	);
	if (down) return <p className="sd-hint">{subagentsUnavailable(machineName)}</p>;
	if (list.error)
		return (
			<div className="sd-row">
				<p className="sd-hint" data-tone="bad" role="alert" title={list.error.message}>
					{subagentsFailure(machineName, list.error.message, list.polling)}
				</p>
				<button type="button" className="btn" data-size="sm" onClick={list.refetch}>
					Try again
				</button>
			</div>
		);
	if (list.data === null) return <TableSkeleton rows={2} />;
	if (list.data.items === null)
		return (
			<p className="sd-hint">The transcript is not indexed yet; the list shows once the machine's stats catch up.</p>
		);
	return (
		<div className="sd-nested">
			<Table<SessionSubagent>
				variant="std"
				dense
				rows={list.data.items}
				rowKey={a => a.id}
				limit={10}
				empty={<EmptyState title="No subagents" hint="This session has not started any." />}
				columns={[
					{
						key: "name",
						header: "Subagent",
						render: a => <LabelCell primary={a.title ?? a.agent ?? a.id} secondary={a.agent ?? undefined} />,
					},
					{
						key: "model",
						header: "Model",
						kind: "model",
						priority: 2,
						render: a =>
							a.models.length ? (
								<ModelCell
									name={shortModelName(a.models[0].split("/").pop())}
									color={providerColor(a.models[0].split("/")[0])}
								/>
							) : (
								"—"
							),
					},
					{
						key: "started",
						header: "Started",
						kind: "date",
						priority: 3,
						render: a => <RelativeDateCell value={a.startedAt} />,
					},
					{
						key: "duration",
						header: "Duration",
						kind: "duration",
						priority: 2,
						render: a => formatCompactDuration(a.durationMs),
					},
					{
						key: "cost",
						header: "Cost",
						kind: "money",
						render: a => formatCost(a.costTotal),
					},
					{
						key: "status",
						header: "Status",
						kind: "status",
						render: a => (
							<span className="sd-row">
								<StatusCell tone={SUBAGENT_STATUS[a.status].tone} live={a.status === "running"}>
									{SUBAGENT_STATUS[a.status].label}
								</StatusCell>
								{a.toolErrors > 0 && (
									<span className="sd-hint" data-tone="bad">
										{a.toolErrors} tool error{a.toolErrors === 1 ? "" : "s"}
									</span>
								)}
							</span>
						),
					},
				]}
			/>
		</div>
	);
}

function startedText(project: HubProject, r: HubStarted): string {
	const where = r.herdrWorkspace ? `herdr: ${r.herdrWorkspace} › ${r.tab ?? "omp"}` : "a new herdr tab";
	return r.instanceId
		? `Started ${project.name} in ${where}. It is listed now: click its row for its controls.`
		: `Started ${project.name} in ${where}; it is not sharing yet and shows up in a few seconds.`;
}

/** The Start dialog: on the header machine, or (under All machines) the machine picked first. */
function StartDialog({
	open,
	active,
	fleet,
	header,
	onClose,
	onStarted,
}: {
	open: boolean;
	active: boolean;
	fleet: FleetMachine[] | null;
	header: string | null;
	onClose: () => void;
	onStarted: () => void;
}) {
	const [picked, setPicked] = useState<string | null>(null);
	const chosen = header ?? picked;
	const startOn = fleet ? (fleet.find(m => m.id === chosen && m.ok)?.id ?? null) : "";
	const machineName = fleet?.find(m => m.id === startOn)?.name ?? "this machine";
	const enabled = open && active && startOn !== null;
	const projects = useQuery(["hub-projects", startOn], ({ signal }) => getHubProjects(startOn ?? "", signal), {
		enabled,
		scope: "local",
		// Never show another machine's projects while this one's list loads: Start would send a foreign path.
		retain: false,
	});
	const parents = useQuery(["project-parents", startOn], ({ signal }) => getProjectParents(startOn ?? "", signal), {
		enabled,
		scope: "local",
		retain: false,
	});
	const [newFolder, setNewFolder] = useState(false);
	const [parent, setParent] = useState("");
	const [folderName, setFolderName] = useState("");
	const [initializeGit, setInitializeGit] = useState(true);
	const projectsReady = projects.data !== null && !projects.error;
	const [query, setQuery] = useState("");
	const [starting, setStarting] = useState<string | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);

	// Everything chosen in the form belongs to one machine: a new target starts it over.
	useEffect(() => {
		setNewFolder(false);
		setParent("");
		setFolderName("");
		setInitializeGit(true);
		setQuery("");
		setNotice(null);
	}, [startOn]);
	const parentChoices = useMemo(
		() => [...new Set([...(parents.data?.roots ?? []), ...(parents.data?.parents ?? [])])],
		[parents.data],
	);
	const parentOk = parent !== "" && parentChoices.includes(parent);

	const matches = useMemo(() => {
		const q = query.trim().toLowerCase();
		return (projects.data?.projects ?? [])
			.filter(p => !q || p.label.toLowerCase().includes(q))
			.slice(0, MAX_PROJECTS);
	}, [projects.data, query]);

	const start = async (project: HubProject) => {
		if (!projectsReady || startOn === null) return;
		setStarting(project.path);
		setNotice(null);
		try {
			const r = await startHubSession(project.path, startOn);
			onStarted();
			setNotice({ tone: "ok", text: startedText(project, r) });
		} catch (error) {
			setNotice({ tone: "bad", text: `Could not start: ${errorText(error)}` });
		} finally {
			setStarting(null);
		}
	};

	const createAndStart = async () => {
		if (startOn === null || !parentOk || !validProjectName(folderName)) return;
		setStarting("new-folder");
		setNotice(null);
		try {
			const path = await createAndStartProject(
				() => createProject(startOn, parent, folderName, initializeGit),
				path => startHubSession(path, startOn),
			);
			onStarted();
			setNotice({ tone: "ok", text: `Started a session in ${path}.` });
		} catch (error) {
			setNotice({ tone: "bad", text: `Could not create and start: ${errorText(error)}` });
		} finally {
			setStarting(null);
		}
	};

	return (
		<Modal
			open={open}
			title={fleet && startOn !== null ? `Start a session on ${machineName}` : "Start a session"}
			onClose={onClose}
			cancelLabel="Close"
		>
			<div className="sd-stack sd-start">
				{fleet && header === null && (
					<div className="sd-field">
						<span>Machine</span>
						<div className="sd-row" role="group" aria-label="Start on machine">
							{fleet.map(m => (
								<button
									key={m.id}
									type="button"
									className="btn"
									data-size="sm"
									data-variant={m.id === startOn ? "primary" : undefined}
									aria-pressed={m.id === startOn}
									disabled={!m.ok}
									title={m.ok ? undefined : `${m.name} is unreachable`}
									onClick={() => {
										setPicked(m.id);
										setParent("");
									}}
								>
									{m.name}
								</button>
							))}
						</div>
					</div>
				)}
				{startOn === null && <p className="sd-hint">Pick a machine first; its projects show next.</p>}
				<p className="sd-hint">
					Opens a new herdr tab called omp in the project's workspace, with your default model.
				</p>
				<NoticeLine notice={notice} />
				{startOn !== null && (
					<>
						<SearchInput
							value={query}
							onChange={setQuery}
							placeholder="Search projects"
							label="Search projects"
						/>
						{projects.error ? (
							<div className="sd-row">
								<p className="sd-hint" data-tone="bad" role="alert">
									Could not list the projects: {projects.error.message}
								</p>
								<button type="button" className="btn" data-size="sm" onClick={projects.refetch}>
									Try again
								</button>
							</div>
						) : projects.data === null ? (
							<TableSkeleton rows={4} />
						) : matches.length === 0 ? (
							<EmptyState title="No matching project" />
						) : (
							<ul className="hub-projects">
								{matches.map(p => (
									<li key={p.path} className="hub-project">
										<div className="stack">
											<span className="hub-project-name truncate">{p.name}</span>
											<span className="micro truncate">
												{p.label}
												{p.last_used ? ` · used ${ago(p.last_used)}` : ""}
											</span>
										</div>
										<button
											type="button"
											className="btn"
											data-size="sm"
											disabled={starting !== null || !projectsReady}
											onClick={() => void start(p)}
										>
											<Play size={13} /> {starting === p.path ? "Starting…" : "Start"}
										</button>
									</li>
								))}
							</ul>
						)}
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							aria-expanded={newFolder}
							onClick={() => setNewFolder(value => !value)}
						>
							New folder
						</button>
						{newFolder && (
							<div className="sd-stack">
								<label className="sd-field">
									<span>Parent</span>
									<select className="input" value={parent} onChange={event => setParent(event.target.value)}>
										<option value="">Choose a parent</option>
										{parentChoices.map(path => (
											<option key={path} value={path}>
												{path}
											</option>
										))}
									</select>
								</label>
								{parents.error && (
									<p className="sd-hint" data-tone="bad" role="alert">
										{errorText(parents.error)}
									</p>
								)}
								<label className="sd-field">
									<span>Name</span>
									<input
										type="text"
										className="input"
										value={folderName}
										onChange={event => setFolderName(event.target.value)}
									/>
								</label>
								{folderName && !validProjectName(folderName) && (
									<p className="sd-hint" data-tone="bad" role="alert">
										Use 1–64 letters, digits, dots, underscores or hyphens; start with a letter or digit.
									</p>
								)}
								<label className="sd-check">
									<input
										type="checkbox"
										checked={initializeGit}
										onChange={event => setInitializeGit(event.target.checked)}
									/>{" "}
									Initialize git
								</label>
								<button
									type="button"
									className="btn"
									data-variant="primary"
									disabled={starting !== null || !parentOk || !validProjectName(folderName)}
									onClick={() => void createAndStart()}
								>
									{starting === "new-folder" ? "Starting…" : "Create and start"}
								</button>
							</div>
						)}
					</>
				)}
			</div>
		</Modal>
	);
}

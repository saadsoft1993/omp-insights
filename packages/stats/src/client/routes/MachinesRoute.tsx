import { useEffect, useRef, useState } from "react";
import { ALL_MACHINES, machineView, selectMachine, useSelectedMachine, type FleetMachine } from "../app/machine";
import { isLastKnown, machineStateOf } from "../app/machine-state";
import { classifyStatsFailure } from "../app/stats-reasons";
import { ApiError } from "../api";
import { getHubFleet, getHubMachines, getHubSessions, type HubFleet } from "../data/hub";
import { useQuery } from "../data/query";
import {
	Card,
	EmptyState,
	lastKnownTitle,
	MachineCell,
	PageHeader,
	RelativeDateCell,
	StatusCell,
	StatusLine,
	Table,
	type Column,
} from "../ui";
import { useSettled } from "../ui/scroll-activity";
import "./machines.css";
import { AddMachineDialog, MakeHubDialog, RemoveMachineDialog } from "./machines/FleetDialogs";
import { machineRole } from "./machines/fleetCommand";

export interface MachinesRouteProps {
	active: boolean;
}

const FLEET_PENDING_POLL_MS = 2_000;
/** Fast pending polling stops after this long since the first pending answer, or this many answers. */
const FLEET_PENDING_MAX_MS = 30_000;
const FLEET_PENDING_MAX_ATTEMPTS = 15;
const FLEET_SLOW_POLL_MS = 15_000;
/** A fleet request that hasn't answered by now is abandoned, so a stalled one can't block every later poll. */
const FLEET_REQUEST_TIMEOUT_MS = 10_000;
const FLEET_STILL_CHECKING = "Still checking the fleet… this is taking longer than usual.";
const MANIFEST_CHECK_COMMAND = "fleetctl show";

/**
 * What to add after "Couldn't check the machines." for a failed machine list, chosen by the shared classifier;
 * only a timeout or a hub that isn't answering may say it "didn't answer". Empty when the cause is unknown.
 */
function machineListFailure(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	if ((error instanceof ApiError && (error.status === 401 || error.status === 403)) || /forbidden/i.test(raw))
		return "This browser isn't allowed to read the machine list; pair it again.";
	switch (classifyStatsFailure(raw).kind) {
		case "version":
			return "The hub's identity check failed; it may be a different version until it's updated.";
		case "unexpected":
			return "The hub sent an unexpected answer.";
		case "clock":
			return "The hub's clock is out of sync or it just restarted.";
		case "timeout":
			return "This hub didn't answer in time; it may be restarting.";
		case "down":
			return "This hub didn't answer; it may be restarting.";
		case "busy":
			return "This hub is busy; try again shortly.";
		case "setup":
			return "This hub isn't set up to list machines yet.";
		case "loading":
			return "The machine list is still loading.";
		case "unknown":
			return "";
	}
}

/**
 * `getHubFleet` with a bounded lifetime: after the timeout (or when the query aborts, e.g. on unmount or disable)
 * the returned promise settles at once, the underlying request is aborted, and the timer and abort listener are
 * released; a late completion of the abandoned request is ignored.
 */
export function getHubFleetBounded(signal: AbortSignal): Promise<HubFleet> {
	const { promise, resolve, reject } = Promise.withResolvers<HubFleet>();
	if (signal.aborted) {
		reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
		return promise;
	}
	const inner = new AbortController();
	let done = false;
	const timer = setTimeout(
		() => finish(() => reject(new Error("The fleet request timed out"))),
		FLEET_REQUEST_TIMEOUT_MS,
	);
	function finish(settle: () => void, abortInner = true) {
		if (done) return;
		done = true;
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		if (abortInner) inner.abort();
		settle();
	}
	function onAbort() {
		finish(() => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError")));
	}
	signal.addEventListener("abort", onAbort, { once: true });
	getHubFleet(inner.signal).then(
		value => finish(() => resolve(value), false),
		error => finish(() => reject(error), false),
	);
	return promise;
}

export function MachinesRoute({ active }: MachinesRouteProps) {
	const selected = useSelectedMachine();
	const machinesQuery = useQuery(["hub-machines"], ({ signal }) => getHubMachines(signal), {
		enabled: active,
		pollMs: 15_000,
		scope: "local",
	});
	const sessionsQuery = useQuery(["hub-sessions"], ({ signal }) => getHubSessions(signal), {
		enabled: active,
		pollMs: 15_000,
		scope: "local",
		streamed: true,
	});
	// While a finger is scrolling the page, updates wait until the scroll settles.
	const machines = { ...machinesQuery, data: useSettled(machinesQuery.data) };
	const sessions = { ...sessionsQuery, data: useSettled(sessionsQuery.data) };
	// A cold hub answers "pending" while it reads the manifest: ask again every 2 s, but only for 30 s (or 15
	// answers) from the first pending one; after that the normal 15 s poll continues with a visible note.
	const [pending, setPending] = useState<{ since: number; attempts: number; data: unknown } | null>(null);
	// The 30 s deadline is a timer anchored at the first pending answer, so a stalled fetch can't extend fast polling.
	const [expiredSince, setExpiredSince] = useState<number | null>(null);
	const pendingSince = pending?.since ?? null;
	useEffect(() => {
		if (pendingSince === null) return;
		const timer = setTimeout(
			() => setExpiredSince(pendingSince),
			Math.max(0, pendingSince + FLEET_PENDING_MAX_MS - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [pendingSince]);
	const fastPoll =
		pending !== null &&
		expiredSince !== pending.since &&
		pending.attempts < FLEET_PENDING_MAX_ATTEMPTS &&
		Date.now() - pending.since < FLEET_PENDING_MAX_MS;
	const fleet = useQuery(["hub-fleet"], ({ signal }) => getHubFleetBounded(signal), {
		enabled: active,
		pollMs: fastPoll ? FLEET_PENDING_POLL_MS : FLEET_SLOW_POLL_MS,
		scope: "local",
		// What Add and Remove may do follows the manifest: a failed read shows at once.
		errorAfter: 1,
	});
	const manifestPending = !fleet.error && fleet.data?.manifest?.state === "pending";
	const tailnetPending = !fleet.error && fleet.data?.tailnet?.state === "pending";
	const anyPending = manifestPending || tailnetPending;
	// Adjust during render (not in an effect) so the poll interval follows the data in the same commit.
	if (!anyPending) {
		if (pending) setPending(null);
	} else if (!pending) {
		setPending({ since: Date.now(), attempts: 1, data: fleet.data });
	} else if (pending.data !== fleet.data) {
		setPending({ since: pending.since, attempts: pending.attempts + 1, data: fleet.data });
	}
	const stillChecking = anyPending && pending !== null && !fastPoll;
	const [dialog, setDialog] = useState<string | null>(null);
	const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
	const manualCommandRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (copyState !== "failed") return;
		manualCommandRef.current?.focus();
		manualCommandRef.current?.select();
	}, [copyState]);
	const copyManifestCommand = async () => {
		try {
			await navigator.clipboard.writeText(MANIFEST_CHECK_COMMAND);
			setCopyState("copied");
		} catch {
			setCopyState("failed");
		}
	};
	const unsupported = fleet.error instanceof ApiError && fleet.error.status === 404;
	const authError = fleet.error instanceof ApiError && (fleet.error.status === 401 || fleet.error.status === 403);
	const manifest = fleet.data?.manifest?.state === "ok" ? fleet.data.manifest : null;
	const lastFleet = useRef(fleet.data);
	if (manifest && fleet.data) lastFleet.current = fleet.data;
	const dialogFleet = manifest ? fleet.data : lastFleet.current;
	const dialogManifest = dialogFleet?.manifest?.state === "ok" ? dialogFleet.manifest : null;
	const dialogStale = !!fleet.error || (!!fleet.data?.manifest && fleet.data.manifest.state === "unreadable");
	const actionReason = authError
		? "Pair this browser again to manage machines."
		: fleet.error
			? "The fleet manifest couldn't be read."
			: !fleet.data?.manifest
				? "Loading the fleet manifest"
				: fleet.data.manifest.state === "pending"
					? "Checking the fleet manifest"
					: fleet.data.manifest.state === "missing"
						? "Create the first manifest before adding machines."
						: !manifest
							? "The fleet manifest couldn't be read."
							: "";
	const addReason = actionReason || (tailnetPending ? "Checking the tailnet" : "");
	const applied = fleet.data?.applied?.generation ?? null;
	const behind = manifest !== null && (applied === null || applied < manifest.generation);
	const liveIds = new Set((machines.data ?? []).map(m => m.id));
	const synthetic = manifest?.machines.filter(m => !liveIds.has(m.id)) ?? [];
	const syntheticIds = new Set(synthetic.map(m => m.id));
	const list: FleetMachine[] = [
		...(machines.data ?? []),
		...synthetic.map(m => ({
			id: m.id,
			name: m.name,
			self: false,
			ok: false,
			latencyMs: null,
			version: null,
			lastOkAt: null,
			dashboardUrl: null,
		})),
	];
	const order = (m: FleetMachine) => list.indexOf(m);
	/** Running sessions per machine; null when the count is unknown (the session list failed or the machine did not answer). */
	const running = (m: FleetMachine): number | null =>
		sessions.data && !sessions.error && (sessions.data.machines?.find(item => item.id === m.id)?.ok ?? m.ok)
			? sessions.data.sessions.filter(s => (s.machine ?? (m.self ? m.id : "")) === m.id).length
			: null;
	const countUnknown = (m: FleetMachine) =>
		sessions.error ? `Couldn't refresh the session list: ${String(sessions.error)}` : `${m.name} did not answer`;
	const columns: Column<FleetMachine>[] = [
		{
			key: "name",
			header: "Machine",
			sort: order,
			render: m => (
				<span className="mc-name">
					<span className="mc-text">
						<span className="mc-main">
							{/* A held machine (ok + stale) is "last known as of staleSince", not unreachable. */}
							<MachineCell
								name={m.name}
								color={machineView(m.name)?.accent ?? "var(--ink-3)"}
								state={machineStateOf(m)}
								since={m.at ?? (m.ok ? m.staleSince : m.lastOkAt)}
							/>
						</span>
						<span className="mc-sub">
							{m.id}
							{manifest?.machines.find(item => item.id === m.id)
								? ` · ${manifest.machines.find(item => item.id === m.id)?.os} · ${manifest.machines.find(item => item.id === m.id)?.extras.join(", ") || "no extras"}`
								: ""}
						</span>
						<span className="mc-meta">
							{manifest && (
								<>
									{machineRole(m.id, manifest) === "hub"
										? "Hub"
										: machineRole(m.id, manifest) === "standby"
											? "Standby"
											: machineRole(m.id, manifest) === "node"
												? "Node"
												: "Not in manifest"}{" "}
									·{" "}
								</>
							)}
							{m.self ? "this hub" : m.latencyMs == null ? "no answer" : `${m.latencyMs} ms`}
							{m.version ? (
								<>
									{" · "}
									<span className="mono">{m.version}</span>
								</>
							) : null}
							{" · "}
							{running(m) ?? (sessions.data || sessions.error ? "?" : "…")} running
						</span>
					</span>
				</span>
			),
		},
		{
			key: "role",
			header: "Role",
			width: 80,
			render: m => {
				const role = machineRole(m.id, manifest);
				if (role === "hub")
					return (
						<span title="The hub can't be removed. Move it to the standby first.">
							Hub{m.self ? " · this hub" : ""}
						</span>
					);
				if (role === "standby") return <span>Standby</span>;
				if (role === "node") return <span className="mc-dim">Node</span>;
				if (role === "not-in-manifest")
					return (
						<span
							className="mc-warn"
							title="This machine answers, but it isn't in the fleet manifest. Run fleetctl show to compare."
						>
							Not in manifest
						</span>
					);
				return "–";
			},
		},
		{
			key: "status",
			header: "Status",
			kind: "status",
			width: 150,
			sort: m => Number(m.ok) * 2 - Number(isLastKnown(machineStateOf(m))),
			render: m =>
				syntheticIds.has(m.id) ? (
					<StatusCell tone="warn">
						<span
							title={
								behind
									? `The manifest lists this machine, but this hub hasn't applied generation ${manifest?.generation} yet. This usually clears within a few minutes after fleetctl add.`
									: "Restart the hub to list it"
							}
						>
							{behind ? "Not applied yet" : "Restart the hub to list it"}
						</span>
					</StatusCell>
				) : machineStateOf(m) === "connecting" ? (
					<StatusCell tone="warn">Connecting</StatusCell>
				) : isLastKnown(machineStateOf(m)) ? (
					<StatusCell tone="warn">
						<span title={lastKnownTitle(m.at ?? m.staleSince)}>Last known</span>
					</StatusCell>
				) : (
					<StatusCell tone={m.ok ? "ok" : "warn"}>{m.ok ? "Reachable" : "Unreachable"}</StatusCell>
				),
		},
		{
			key: "latency",
			header: "Latency",
			kind: "duration",
			width: 96,
			priority: 3,
			sort: m => m.latencyMs,
			render: m =>
				m.self ? <span className="mc-dim">this hub</span> : m.latencyMs == null ? "–" : `${m.latencyMs} ms`,
		},
		{
			key: "version",
			header: "Hub version",
			width: 110,
			priority: 2,
			sort: m => m.version,
			render: m => <span className="mono">{m.version ?? "–"}</span>,
		},
		{
			key: "seen",
			header: "Last seen",
			kind: "date",
			width: 90,
			priority: 3,
			sort: m => m.lastOkAt,
			render: m =>
				m.lastOkAt == null ? (
					"–"
				) : m.ok && !isLastKnown(machineStateOf(m)) ? (
					<span title={new Date(m.lastOkAt).toLocaleString("en-GB", { timeZone: "Asia/Karachi" }) + " PKT"}>
						just now
					</span>
				) : (
					<span className="mc-warn">
						<RelativeDateCell
							value={m.ok && isLastKnown(machineStateOf(m)) ? (m.at ?? m.staleSince ?? m.lastOkAt) : m.lastOkAt}
						/>
					</span>
				),
		},
		{
			key: "sessions",
			header: "Sessions running",
			kind: "number",
			width: 90,
			sort: m => running(m),
			render: m => {
				const count = running(m);
				return count == null && !sessions.data && !sessions.error ? (
					<span className="mc-dim" title="Loading the session list">
						…
					</span>
				) : count == null ? (
					<span className="mc-warn" title={countUnknown(m)}>
						<span aria-hidden="true">⚠ </span>unknown
					</span>
				) : (
					count
				);
			},
		},
		{
			key: "actions",
			header: "",
			kind: "actions",
			width: 230,
			render: m => {
				const role = machineRole(m.id, manifest);
				const standbyReason = `Can't remove ${m.name}: it is the standby. Change the standby first.`;
				const reason = actionReason || (role === "standby" ? standbyReason : "");
				return (
					<span className="mc-actions">
						{!syntheticIds.has(m.id) &&
							(m.id === selected ? (
								<span className="mc-current">Selected</span>
							) : (
								<button
									type="button"
									className="btn mc-select"
									data-size="sm"
									aria-label={`View ${m.name}`}
									title={`Select ${m.name} in the header machine menu`}
									onClick={() => selectMachine(m.id)}
								>
									View
								</button>
							))}
						{!unsupported && role === "standby" && (
							<button
								type="button"
								className="btn"
								data-size="sm"
								aria-label={`Make ${m.name} the hub`}
								aria-disabled={!!actionReason}
								title={actionReason || undefined}
								onClick={() => {
									if (!actionReason) setDialog("migrate");
								}}
							>
								Make hub
							</button>
						)}
						{!unsupported &&
							(role === "node" || role === "standby" || (authError && !manifest && !syntheticIds.has(m.id))) && (
								<>
									<button
										type="button"
										className="btn"
										data-size="sm"
										aria-label={`Remove ${m.name}`}
										aria-disabled={!!reason}
										aria-describedby={reason ? `remove-reason-${m.id}` : undefined}
										title={reason || undefined}
										onClick={() => {
											if (!reason) setDialog(`remove:${m.id}`);
										}}
									>
										Remove
									</button>
									{reason && (
										<span
											id={`remove-reason-${m.id}`}
											className={role === "standby" ? "mc-standby-reason" : "mc-visually-hidden"}
										>
											{reason}
										</span>
									)}
								</>
							)}
					</span>
				);
			},
		},
	];
	const reachable = list.filter(m => m.ok).length;
	const held = list.filter(m => m.ok && isLastKnown(machineStateOf(m))).length;
	const highlighted = selected === ALL_MACHINES ? undefined : list.find(m => m.id === selected);
	return (
		<div className="page mc-page">
			<PageHeader
				title="Machines"
				description="The machines this dashboard controls. Refreshes every 15 seconds."
				actions={
					!unsupported && (
						<>
							<button
								type="button"
								className="btn"
								data-variant="primary"
								data-size="sm"
								aria-disabled={!!addReason}
								aria-describedby={addReason ? "fleet-action-reason" : undefined}
								title={addReason || undefined}
								onClick={() => {
									if (!addReason) setDialog("add");
								}}
							>
								Add machine
							</button>
							{addReason && (
								<span id="fleet-action-reason" className="mc-visually-hidden">
									{addReason}
								</span>
							)}
						</>
					)
				}
			/>
			{stillChecking && (
				<p className="mc-stale-note" role="status">
					{FLEET_STILL_CHECKING}
				</p>
			)}
			{!unsupported && fleet.error && (
				<p className="mc-stale-note" role="status">
					{authError
						? "This browser isn't allowed to read the fleet manifest; pair it again."
						: `Couldn't check the fleet manifest. ${machineListFailure(fleet.error)}`}
				</p>
			)}
			{!fleet.error && fleet.data?.manifest?.state === "unreadable" && (
				<p className="mc-stale-note" role="status">
					Couldn't read the fleet manifest, so roles and the Add and Remove buttons are unavailable. The machine
					list below still works.
				</p>
			)}
			{!fleet.error && behind && (
				<p className="mc-stale-note" role="status">
					The manifest is at generation {manifest?.generation}; this hub has applied {applied ?? "none"}. New
					machines appear after the next apply.
				</p>
			)}
			{!fleet.error && manifest && fleet.data?.tailnet?.state === "unavailable" && (
				<p className="mc-stale-note" role="status">
					Couldn't read the tailnet device list. You can still type a machine's name by hand.
				</p>
			)}
			{!fleet.error && fleet.data?.manifest?.state === "missing" && (
				<Card title="No fleet manifest yet">
					<p>
						The fleet manifest is the list of machines and which one is the hub. Create the first one from the
						admin machine, then this page shows it.
					</p>
					<ol>
						<li>On the hub, make sure the fleet tool is installed.</li>
						<li>
							Write the manifest value with the first machine as the hub. The tool's README has the exact format.
						</li>
						<li>Run fleetctl show to check it.</li>
						<li>Refresh this page.</li>
					</ol>
					<pre className="mono">fleetctl show</pre>
					<button type="button" className="btn" data-size="sm" onClick={() => void copyManifestCommand()}>
						Copy command
					</button>
					{copyState === "copied" && (
						<p className="mc-copy-note" role="status">
							Copied the command.
						</p>
					)}
					{copyState === "failed" && (
						<div className="mc-copy-fallback" role="alert">
							<label htmlFor="mc-manual-command">
								Couldn't copy the command. Select it below and copy it by hand.
							</label>
							<input
								id="mc-manual-command"
								ref={manualCommandRef}
								className="mono"
								readOnly
								value={MANIFEST_CHECK_COMMAND}
								onFocus={event => event.currentTarget.select()}
							/>
						</div>
					)}
				</Card>
			)}
			{highlighted && (
				<p className="mc-scope-note">
					<span>
						<b>{highlighted.name}</b> is highlighted. This page always lists every machine.
					</span>
				</p>
			)}
			<StatusLine tone="warn">
				{sessions.error && machines.data
					? `Couldn't refresh the session list, so session counts are unknown.${sessions.polling ? " Retrying every 15 seconds." : ""}`
					: null}
			</StatusLine>
			<Table
				variant="std"
				dense
				title="Machines"
				subtitle={`${machines.data ? `${reachable} of ${list.length} reachable${held ? ` (${held} last known)` : ""}` : machines.error ? "Status unknown" : "Checking each machine…"} · This dashboard's pairing covers every machine; View picks one in the header`}
				columns={columns}
				rows={list}
				rowKey={m => m.id}
				initialSort={{ key: "name", dir: "asc" }}
				selectedKey={highlighted?.id ?? null}
				loading={machines.loading && !machines.data}
				error={
					machines.error && !machines.data ? (
						// Plain words on the page; the hub's raw reason stays in the tooltip.
						<span title={machines.error instanceof Error ? machines.error.message : String(machines.error)}>
							<b>Couldn't check the machines.</b>
							{machineListFailure(machines.error) ? ` ${machineListFailure(machines.error)}` : ""}
						</span>
					) : undefined
				}
				onRetry={() => {
					machines.refetch();
					fleet.refetch();
				}}
				empty={
					<EmptyState
						title="No machines configured"
						hint="This hub runs alone. Create the fleet manifest to add machines."
					/>
				}
			/>
			{manifest && !manifest.standby && (
				<p className="mc-dim">
					No standby is set. A standby is a Linux machine prepared in advance to take over as the hub.
				</p>
			)}
			{dialogManifest && dialogFleet?.tailnet && (
				<AddMachineDialog
					open={dialog === "add"}
					onClose={() => setDialog(null)}
					manifest={dialogManifest}
					devices={dialogFleet.tailnet.devices}
					tailnetAvailable={dialogFleet.tailnet.state === "ok"}
					tailnetPending={dialogFleet.tailnet.state === "pending"}
					stale={dialogStale}
					manifestMissing={fleet.data?.manifest?.state === "missing"}
				/>
			)}
			{dialogManifest && (
				<MakeHubDialog
					open={dialog === "migrate"}
					onClose={() => setDialog(null)}
					manifest={dialogManifest}
					stale={dialogStale}
					manifestMissing={fleet.data?.manifest?.state === "missing"}
				/>
			)}
			{dialog?.startsWith("remove:") && (
				<RemoveMachineDialog
					open
					onClose={() => setDialog(null)}
					machineId={dialog.slice(7)}
					manifest={dialogStale ? dialogManifest : manifest}
					stale={dialogStale}
				/>
			)}
		</div>
	);
}

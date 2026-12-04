import { PageActiveContext } from "./data/page-active";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { type DashboardSection, routeAllowed } from "./app/nav";
import { IdentityFailed } from "./app/IdentityFailed";
import { PairScreen } from "./app/PairScreen";
import {
	AccountsRoute,
	ActivityRoute,
	AlertsRoute,
	AwsRoute,
	CostsRoute,
	DeliveryRoute,
	DevicesRoute,
	DigestRoute,
	ErrorsRoute,
	FrustrationRoute,
	GainRoute,
	HistoryRoute,
	JobsRoute,
	LiveRoute,
	MachinesRoute,
	ModelFlowRoute,
	ModelsRoute,
	MyAlertsRoute,
	OverviewRoute,
	preloadRoute,
	ProjectsRoute,
	RelayRoute,
	RequestsRoute,
	SettingsRoute,
	SmsRoute,
	SpotlightRoute,
	ToolsRoute,
	TracesRoute,
} from "./app/lazy-routes";
import { RouteBoundary } from "./app/RouteBoundary";
import { Shell } from "./app/Shell";
import { LiveProvider, currentLiveVersion } from "./data/live";
import { isRestricted, principalVisibility, usePrincipal } from "./data/me";
import { ALL_MACHINES, useFleetReady } from "./app/machine";
import { HubStreamProvider } from "./data/hub-stream";
import { useUnpaired } from "./data/pairing";
import { getHubReport, getHubSessions } from "./data/hub";
import { getMe } from "./data/people";
import { prefetchQuery } from "./data/query";
import { clearSavedReports } from "./data/saved-reports";
import { parseHash, useHashRoute } from "./data/useHashRoute";
import { SessionsRoute } from "./routes/SessionsRoute";
import { InboxRoute } from "./routes/InboxRoute";
import { RequestDrawer } from "./ui/RequestDrawer";

/**
 * Started with the machine-list request, before anything is rendered: who this browser is (its path never carries a
 * machine) and the landing page's code. The page's own queries join these requests instead of starting them.
 */
function startEarlyFetches(): void {
	prefetchQuery(["hub-me"], ({ signal }) => getMe(signal), currentLiveVersion());
	preloadRoute(parseHash(location.hash).section);
}

/** Started the moment the machine list has answered: the sessions list, which the landing pages show first. */
function startPathDependentFetches(): void {
	const { section } = parseHash(location.hash);
	if (section === "sessions" || section === "inbox")
		prefetchQuery(["hub-sessions"], ({ signal }) => getHubSessions(signal), currentLiveVersion());
}

export default function App() {
	// The hub in front answers 401 until this browser is paired; the event stream closes with the dashboard.
	const unpaired = useUnpaired();
	useEffect(startEarlyFetches, []);
	// Fleet mode decides every request's path prefix: find out before anything is fetched.
	const fleetReady = useFleetReady(startPathDependentFetches);
	if (unpaired) return <PairScreen />;
	// Usually a blink; on a busy hub it can take a few seconds, so say what is happening.
	if (!fleetReady) return <Connecting />;
	return <Identified />;
}

/** While a page's code downloads: the same quiet line the app shows before the hub answers. */
function RouteLoading() {
	return (
		<p className="app-connecting" role="status">
			Loading…
		</p>
	);
}

function Connecting() {
	return (
		<p className="app-connecting" role="status">
			Connecting to the hub…
		</p>
	);
}

/**
 * Ask the hub who this browser is before any page is mounted. Only the owner gets the live stats stream; a person's
 * dashboard is sessions, their own activity and the screens their grants reach, and nothing else is fetched.
 */
function Identified() {
	const principal = usePrincipal();
	// Saved report copies belong to the owner's browser only.
	useEffect(() => {
		if (principal.kind === "person" || principal.kind === "refused") clearSavedReports();
	}, [principal.kind]);
	// The owner's report starts downloading before the route renders.
	useEffect(() => {
		if (principal.kind !== "owner") return;
		const { section } = parseHash(location.hash);
		if (section === "delivery" || section === "aws" || section === "sms") {
			prefetchQuery(["hub-report", section], () => getHubReport(section), currentLiveVersion());
		}
	}, [principal.kind]);
	if (principal.kind === "loading") return <Connecting />;
	if (principal.kind === "failed") return <IdentityFailed message={principal.message} retry={principal.retry} />;
	// Owners and people both get the hub's own stream (people only their own view of it).
	if (isRestricted(principal))
		return (
			<HubStreamProvider>
				<Dashboard />
			</HubStreamProvider>
		);
	return (
		<HubStreamProvider>
			<LiveProvider>
				<Dashboard />
			</LiveProvider>
		</HubStreamProvider>
	);
}

export function Dashboard() {
	const {
		section,
		setSection,
		range,
		setRange,
		session,
		setSession,
		hubSession,
		setHubSession,
		sub,
		params,
		setSub,
		setParams,
		setControl,
		openTranscript,
		machine,
		traceMachine,
	} = useHashRoute();
	const [selectedRequest, setSelectedRequest] = useState<{ id: number; machine?: string } | null>(null);
	const openRequest = useCallback((id: number, machine?: string) => setSelectedRequest({ id, machine }), []);
	// Stable identity so the drawer's effects don't tear down on every render.
	const closeDrawer = useCallback(() => setSelectedRequest(null), []);

	// A page this browser may not open is never mounted, so it asks the hub for nothing; the person lands on Sessions.
	const principal = usePrincipal();
	// A failed identity is not "known": the page the person asked for is kept for the retry.
	const identified = principal.kind !== "loading" && principal.kind !== "failed";
	const visibility = principalVisibility(principal, new Set());
	const allowed = identified && routeAllowed(section, visibility);
	useEffect(() => {
		if (identified && !allowed) setSection("sessions");
	}, [identified, allowed, setSection]);

	// Visited pages stay mounted (hidden) so revisits are instant and keep their
	// scroll-independent UI state; only the active page fetches (`active`).
	const mounted = useRef(new Set<DashboardSection>());
	if (allowed) mounted.current.add(section);
	else if (identified) mounted.current.delete(section);

	const render = (target: DashboardSection) => {
		const active = target === section;
		switch (target) {
			case "sessions":
				return <SessionsRoute active={active} selected={hubSession} onSelect={setHubSession} />;
			case "inbox":
				return <InboxRoute active={active} />;
			case "history":
				return <HistoryRoute active={active} range={range} onTranscript={openTranscript} onLive={setHubSession} />;
			case "machines":
				return <MachinesRoute active={active} />;
			case "relay":
				return <RelayRoute active={active} />;
			case "alerts":
				return <AlertsRoute active={active} />;
			case "delivery":
				return (
					<DeliveryRoute
						active={active}
						sub={sub}
						params={params}
						setSub={setSub}
						setParams={setParams}
						setControl={setControl}
					/>
				);
			case "aws":
				return (
					<AwsRoute
						active={active}
						sub={sub}
						params={params}
						setSub={setSub}
						setParams={setParams}
						setControl={setControl}
					/>
				);
			case "sms":
				return (
					<SmsRoute
						active={active}
						sub={sub}
						params={params}
						setSub={setSub}
						setParams={setParams}
						setControl={setControl}
					/>
				);
			case "settings":
				return <SettingsRoute active={active} sub={sub} setSub={setSub} />;
			case "activity":
				return <ActivityRoute active={active} />;
			case "myalerts":
				return <MyAlertsRoute active={active} />;
			case "jobs":
				return <JobsRoute active={active} />;
			case "flow":
				return <ModelFlowRoute active={active} />;
			case "digest":
				return <DigestRoute active={active} />;
			case "devices":
				return <DevicesRoute active={active} />;
			case "overview":
				return <OverviewRoute active={active} range={range} onRequestClick={openRequest} />;
			case "requests":
				return <RequestsRoute active={active} range={range} onRequestClick={openRequest} />;
			case "errors":
				return <ErrorsRoute active={active} range={range} onRequestClick={openRequest} />;
			case "traces":
				return (
					<TracesRoute
						active={active}
						session={session}
						sessionMachine={traceMachine ?? (machine === ALL_MACHINES ? undefined : machine)}
						onOpenSession={setSession}
					/>
				);
			case "models":
				return <ModelsRoute active={active} range={range} />;
			case "accounts":
				return <AccountsRoute active={active} range={range} />;
			case "live":
				return <LiveRoute active={active} />;
			case "costs":
				return <CostsRoute active={active} range={range} />;
			case "tools":
				return <ToolsRoute active={active} range={range} />;
			case "frustration":
				return <FrustrationRoute active={active} range={range} />;
			case "projects":
				return <ProjectsRoute active={active} range={range} project={params.project} />;
			case "gain":
				return <GainRoute active={active} range={range} />;
			case "spotlight":
				return <SpotlightRoute active={active} range={range} />;
		}
	};

	if (principal.kind === "failed") return <IdentityFailed message={principal.message} retry={principal.retry} />;
	if (!identified) return <Connecting />;

	return (
		<>
			<Shell section={section} onSectionChange={setSection} range={range} onRangeChange={setRange}>
				{[...mounted.current]
					.filter(target => routeAllowed(target, visibility))
					.map(target => (
						<div key={target} hidden={target !== section}>
							<PageActiveContext.Provider value={target === section}>
								<RouteBoundary>
									<Suspense fallback={<RouteLoading />}>{render(target)}</Suspense>
								</RouteBoundary>
							</PageActiveContext.Provider>
						</div>
					))}
			</Shell>
			<RequestDrawer id={selectedRequest?.id ?? null} machine={selectedRequest?.machine} onClose={closeDrawer} />
		</>
	);
}

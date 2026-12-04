import { lazy } from "react";
import type { DashboardSection } from "./nav";

/**
 * The dashboard's pages that load on first visit. Sessions (the landing page), Inbox and the shell are in the main
 * bundle; every other page is its own chunk, so opening the dashboard downloads one page's code, not all of them.
 * Named exports are re-exposed as the default React.lazy wants.
 */
export const ROUTE_LOADERS = {
	accounts: () => import("../routes/AccountsRoute").then(m => ({ default: m.AccountsRoute })),
	activity: () => import("../routes/ActivityRoute").then(m => ({ default: m.ActivityRoute })),
	alerts: () => import("../routes/AlertsRoute").then(m => ({ default: m.AlertsRoute })),
	aws: () => import("../routes/aws"),
	costs: () => import("../routes/CostsRoute").then(m => ({ default: m.CostsRoute })),
	delivery: () => import("../routes/delivery"),
	devices: () => import("../routes/DevicesRoute").then(m => ({ default: m.DevicesRoute })),
	digest: () => import("../routes/DigestRoute").then(m => ({ default: m.DigestRoute })),
	errors: () => import("../routes/ErrorsRoute").then(m => ({ default: m.ErrorsRoute })),
	frustration: () => import("../routes/FrustrationRoute").then(m => ({ default: m.FrustrationRoute })),
	gain: () => import("../routes/GainRoute").then(m => ({ default: m.GainRoute })),
	history: () => import("../routes/HistoryRoute").then(m => ({ default: m.HistoryRoute })),
	jobs: () => import("../routes/JobsRoute").then(m => ({ default: m.JobsRoute })),
	live: () => import("../routes/LiveRoute").then(m => ({ default: m.LiveRoute })),
	machines: () => import("../routes/MachinesRoute").then(m => ({ default: m.MachinesRoute })),
	flow: () => import("../routes/ModelFlowRoute").then(m => ({ default: m.ModelFlowRoute })),
	models: () => import("../routes/ModelsRoute").then(m => ({ default: m.ModelsRoute })),
	myalerts: () => import("../routes/MyAlertsRoute").then(m => ({ default: m.MyAlertsRoute })),
	overview: () => import("../routes/OverviewRoute").then(m => ({ default: m.OverviewRoute })),
	projects: () => import("../routes/ProjectsRoute").then(m => ({ default: m.ProjectsRoute })),
	relay: () => import("../routes/RelayRoute").then(m => ({ default: m.RelayRoute })),
	requests: () => import("../routes/RequestsRoute").then(m => ({ default: m.RequestsRoute })),
	settings: () => import("../routes/settings/SettingsRoute").then(m => ({ default: m.SettingsRoute })),
	sms: () => import("../routes/sms"),
	spotlight: () => import("../routes/SpotlightRoute").then(m => ({ default: m.SpotlightRoute })),
	tools: () => import("../routes/ToolsRoute").then(m => ({ default: m.ToolsRoute })),
	traces: () => import("../routes/TracesRoute").then(m => ({ default: m.TracesRoute })),
} as const;

export const AccountsRoute = lazy(ROUTE_LOADERS.accounts);
export const ActivityRoute = lazy(ROUTE_LOADERS.activity);
export const AlertsRoute = lazy(ROUTE_LOADERS.alerts);
export const AwsRoute = lazy(ROUTE_LOADERS.aws);
export const CostsRoute = lazy(ROUTE_LOADERS.costs);
export const DeliveryRoute = lazy(ROUTE_LOADERS.delivery);
export const DevicesRoute = lazy(ROUTE_LOADERS.devices);
export const DigestRoute = lazy(ROUTE_LOADERS.digest);
export const ErrorsRoute = lazy(ROUTE_LOADERS.errors);
export const FrustrationRoute = lazy(ROUTE_LOADERS.frustration);
export const GainRoute = lazy(ROUTE_LOADERS.gain);
export const HistoryRoute = lazy(ROUTE_LOADERS.history);
export const JobsRoute = lazy(ROUTE_LOADERS.jobs);
export const LiveRoute = lazy(ROUTE_LOADERS.live);
export const MachinesRoute = lazy(ROUTE_LOADERS.machines);
export const ModelFlowRoute = lazy(ROUTE_LOADERS.flow);
export const ModelsRoute = lazy(ROUTE_LOADERS.models);
export const MyAlertsRoute = lazy(ROUTE_LOADERS.myalerts);
export const OverviewRoute = lazy(ROUTE_LOADERS.overview);
export const ProjectsRoute = lazy(ROUTE_LOADERS.projects);
export const RelayRoute = lazy(ROUTE_LOADERS.relay);
export const RequestsRoute = lazy(ROUTE_LOADERS.requests);
export const SettingsRoute = lazy(ROUTE_LOADERS.settings);
export const SmsRoute = lazy(ROUTE_LOADERS.sms);
export const SpotlightRoute = lazy(ROUTE_LOADERS.spotlight);
export const ToolsRoute = lazy(ROUTE_LOADERS.tools);
export const TracesRoute = lazy(ROUTE_LOADERS.traces);

/** Start downloading a page's code before it is rendered. A failure is left to the render that needs it. */
export function preloadRoute(section: DashboardSection): void {
	if (section in ROUTE_LOADERS) void ROUTE_LOADERS[section as keyof typeof ROUTE_LOADERS]().catch(() => {});
}

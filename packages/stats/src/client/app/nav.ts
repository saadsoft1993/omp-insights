import {
	Activity,
	Bell,
	History,
	Inbox,
	BellRing,
	CalendarClock,
	CircleAlert,
	Coins,
	Cpu,
	FolderGit2,
	ChartNoAxesCombined,
	CloudCog,
	School,
	Frown,
	LayoutGrid,
	type LucideIcon,
	MonitorSmartphone,
	Newspaper,
	Radio,
	ScanSearch,
	ScrollText,
	Server,
	Sparkles,
	SquareChartGantt,
	SquareTerminal,
	UserRound,
	UsersRound,
	Waypoints,
	Workflow,
	Wrench,
} from "lucide-react";

export const SECTION_IDS = [
	"delivery",
	"aws",
	"sms",
	"sessions",
	"inbox",
	"myalerts",
	"history",
	"relay",
	"alerts",
	"jobs",
	"flow",
	"digest",
	"settings",
	"activity",
	"devices",
	"machines",
	"overview",
	"models",
	"accounts",
	"live",
	"costs",
	"requests",
	"errors",
	"traces",
	"tools",
	"frustration",
	"projects",
	"gain",
	"spotlight",
] as const;

export type DashboardSection = (typeof SECTION_IDS)[number];

export interface NavItem {
	id: DashboardSection;
	label: string;
	icon: LucideIcon;
	/** Second key of the `g <key>` jump shortcut. */
	hotkey?: string;
	visible?: (ctx: NavVisibility) => boolean;
	/** Only listed when the hub fronts several machines. */
	fleetOnly?: boolean;
	hubOnly?: boolean;
	/** Who is shown the page: the owner only (the default), a person only, or both. */
	audience?: "owner" | "person" | "all";
}

export interface NavVisibility {
	reports: ReadonlySet<string>;
	/** The browser belongs to a person the owner added, not to the owner. */
	person?: boolean;
	/** Which Settings screens the person's grants reach, to decide whether the page is worth showing. */
	screens?: { audit: boolean; settings: boolean; inbox?: boolean };
}

/** Whether the page is for this browser's principal; the owner (and a hub with no people) sees every owner page. */
export function audienceAllows(item: NavItem, visibility: NavVisibility): boolean {
	const audience = item.audience ?? "owner";
	if (audience === "all") return true;
	return visibility.person === true ? audience === "person" : audience === "owner";
}

/**
 * Whether this browser may open the page at all, as opposed to seeing it listed. The owner opens every owner page
 * (listed or not); a person opens only the pages their principal is shown, so a typed address or an old bookmark
 * cannot mount an owner screen or its requests.
 */
export function routeAllowed(section: DashboardSection, visibility: NavVisibility): boolean {
	const item = NAV_ITEMS.find(candidate => candidate.id === section);
	if (!item) return visibility.person !== true;
	if (!audienceAllows(item, visibility)) return false;
	return visibility.person !== true || !item.visible || item.visible(visibility);
}

/** Pages about one machine (what the header's machine selector picks); the rest is about the hub itself. */
export const PER_MACHINE_SECTIONS: ReadonlySet<DashboardSection> = new Set<DashboardSection>([
	// The session list itself spans every machine; its quota card follows the selection.
	"sessions",
	"history",
	"relay",
	"jobs",
	"alerts",
	"devices",
	"flow",
	"overview",
	"models",
	"accounts",
	"live",
	"costs",
	"requests",
	"errors",
	"traces",
	"tools",
	"frustration",
	"projects",
	"gain",
	"spotlight",
]);

export interface NavGroup {
	heading: string;
	items: readonly NavItem[];
}

/** Sidebar structure; the order here is the order on screen. */
export const NAV: readonly NavGroup[] = [
	{
		heading: "Control center",
		items: [
			{
				id: "delivery",
				label: "Delivery analytics",
				icon: ChartNoAxesCombined,
				hubOnly: true,
				visible: ctx => ctx.reports.has("delivery"),
			},
			{ id: "aws", label: "AWS costs", icon: CloudCog, hubOnly: true, visible: ctx => ctx.reports.has("aws") },
			{ id: "sms", label: "SMS", icon: School, hubOnly: true, visible: ctx => ctx.reports.has("sms") },
		],
	},
	{
		// Served by the omp hub that fronts this dashboard (`/api/hub/*`).
		heading: "Control",
		items: [
			{ id: "sessions", label: "Sessions", icon: SquareTerminal, hotkey: "n", hubOnly: true, audience: "all" },
			{
				id: "inbox",
				label: "Inbox",
				icon: Inbox,
				hotkey: "x",
				hubOnly: true,
				audience: "all",
				// A person sees it only when a grant lets them answer something.
				visible: ctx => ctx.person !== true || ctx.screens?.inbox === true,
			},
			{ id: "history", label: "Old sessions", icon: History, hotkey: "h", hubOnly: true },
			{ id: "digest", label: "Digest", icon: Newspaper, hotkey: "u", hubOnly: true },
			{ id: "activity", label: "My activity", icon: ScrollText, hubOnly: true, audience: "person" },
			{ id: "myalerts", label: "My alerts", icon: Bell, hubOnly: true, audience: "person" },
		],
	},
	{
		heading: "Settings",
		items: [
			{
				id: "settings",
				label: "People & settings",
				icon: UsersRound,
				hotkey: "p",
				hubOnly: true,
				audience: "all",
				// A person sees it only when a grant gives them something on its screens (the Audit or the settings list).
				visible: ctx => ctx.person !== true || ctx.screens?.audit === true || ctx.screens?.settings === true,
			},
			{ id: "relay", label: "Relay", icon: Waypoints, hotkey: "y", hubOnly: true },
			{ id: "alerts", label: "Alerts", icon: BellRing, hotkey: "b", hubOnly: true },
			{ id: "jobs", label: "Jobs", icon: CalendarClock, hotkey: "w", hubOnly: true },
			{ id: "devices", label: "Devices", icon: MonitorSmartphone, hotkey: "d", hubOnly: true },
			{ id: "flow", label: "Model flow", icon: Workflow, hotkey: "q", hubOnly: true },
			{ id: "machines", label: "Machines", icon: Server, hotkey: "i", fleetOnly: true, hubOnly: true },
		],
	},
	{
		heading: "Usage",
		items: [
			{ id: "overview", label: "Overview", icon: LayoutGrid, hotkey: "o" },
			{ id: "models", label: "Models", icon: Cpu, hotkey: "m" },
			{ id: "accounts", label: "Accounts & quota", icon: UserRound, hotkey: "a" },
			{ id: "live", label: "Live", icon: Radio, hotkey: "v" },
			{ id: "costs", label: "Costs", icon: Coins, hotkey: "c" },
		],
	},
	{
		heading: "Activity",
		items: [
			{ id: "requests", label: "Requests", icon: Activity, hotkey: "r" },
			{ id: "errors", label: "Errors", icon: CircleAlert, hotkey: "e" },
			{ id: "traces", label: "Traces", icon: SquareChartGantt, hotkey: "t" },
		],
	},
	{
		heading: "Insights",
		items: [
			{ id: "tools", label: "Tools", icon: Wrench, hotkey: "l" },
			{ id: "frustration", label: "Frustration", icon: Frown, hotkey: "f" },
			{ id: "projects", label: "Projects", icon: FolderGit2, hotkey: "j" },
			{ id: "gain", label: "Gain", icon: Sparkles, hotkey: "g" },
			{ id: "spotlight", label: "Spotlight", icon: ScanSearch, hotkey: "s" },
		],
	},
];

export const NAV_ITEMS: readonly NavItem[] = NAV.flatMap(group => group.items);

export const SECTIONS: readonly DashboardSection[] = NAV_ITEMS.map(item => item.id);

export function shortcutSection(
	key: string,
	fleet: boolean,
	hubPresent = true,
	visibility: NavVisibility = { reports: new Set() },
): DashboardSection | undefined {
	return NAV_ITEMS.find(
		item =>
			item.hotkey === key &&
			(fleet || !item.fleetOnly) &&
			(hubPresent || !item.hubOnly) &&
			audienceAllows(item, visibility) &&
			(!item.visible || item.visible(visibility)),
	)?.id;
}

export function navItem(section: DashboardSection): NavItem {
	return NAV_ITEMS.find(item => item.id === section) ?? NAV_ITEMS[0];
}

export const PINNED_HEADING = "Pinned";

/** Known section ids from a stored pin list, first occurrence kept, in order; anything else is dropped. */
export function parsePinned(value: unknown): DashboardSection[] {
	if (!Array.isArray(value)) return [];
	const known = new Set<string>(SECTION_IDS);
	const out: DashboardSection[] = [];
	for (const id of value)
		if (typeof id === "string" && known.has(id) && !out.includes(id as DashboardSection))
			out.push(id as DashboardSection);
	return out;
}

/** The sidebar with pinned pages moved into a leading "Pinned" group (in pin order); NAV itself when nothing is pinned. */
export function pinnedLayout(pinned: readonly DashboardSection[]): readonly NavGroup[] {
	if (pinned.length === 0) return NAV;
	const items = pinned.flatMap(id => NAV_ITEMS.filter(item => item.id === id));
	const rest = NAV.map(group => ({ ...group, items: group.items.filter(item => !pinned.includes(item.id)) }));
	return [{ heading: PINNED_HEADING, items }, ...rest];
}

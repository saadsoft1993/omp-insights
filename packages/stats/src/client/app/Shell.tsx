import { Menu } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { getHubReports, getHubVersion } from "../data/hub";
import { useHubPresent } from "../data/hub-presence";
import { useQuery } from "../data/query";
import { rangeMeta, TIME_RANGES } from "../data/range";
import { useLiveStatus } from "../data/live";
import type { TimeRange } from "../types";
import { EmptyState, Segmented } from "../ui";
import * as statsTheme from "../useSystemTheme";
import { CloseButton } from "./CloseButton";
import { isDialogOpen, isTypingTarget } from "./keys";
import { LiveChip } from "./LiveChip";
import { MachineBanner } from "./MachineBanner";
import { useFleet } from "./machine";
import { MachineSelect } from "./MachineSelect";
import { type DashboardSection, type NavVisibility, NAV, navItem, shortcutSection } from "./nav";
import { ThemeToggle } from "./ThemeToggle";

export interface ShellProps {
	section: DashboardSection;
	onSectionChange: (section: DashboardSection) => void;
	range: TimeRange;
	onRangeChange: (range: TimeRange) => void;
	children: ReactNode;
}

const RANGE_OPTIONS = TIME_RANGES.map((range, i) => ({
	value: range,
	label: rangeMeta(range).label,
	title: `${rangeMeta(range).windowLabel} (${i + 1})`,
}));

/**
 * Fixed glass topbar + naked sidebar framing one inset content panel. Owns
 * the global keyboard shortcuts: `1`–`8` pick a range, `g` then a letter jumps
 * to a page.
 */
export function Shell({ section, onSectionChange, range, onRangeChange, children }: ShellProps) {
	const [menuOpen, setMenuOpen] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(() => {
		try {
			return localStorage.getItem("omp.nav.settings") === "open";
		} catch {
			return false;
		}
	});
	useEffect(() => {
		if (NAV.find(group => group.heading === "Settings")?.items.some(item => item.id === section)) {
			setSettingsOpen(true);
		}
	}, [section]);
	const toggleSettings = () => {
		setSettingsOpen(open => {
			const next = !open;
			try {
				localStorage.setItem("omp.nav.settings", next ? "open" : "closed");
			} catch {
				// Navigation still works when storage is unavailable.
			}
			return next;
		});
	};
	const scrolled = useScrolled();
	const { sync } = useLiveStatus();
	const fleet = useFleet();
	const hubPresent = useHubPresent();
	const reports = useQuery(["hub-reports"], ({ signal }) => getHubReports(signal), {
		enabled: hubPresent,
		scope: "local",
	});
	const visibility: NavVisibility = {
		reports: new Set(reports.error ? [] : (reports.data?.reports?.map(report => report.id) ?? [])),
	};
	const visible = (item: (typeof NAV)[number]["items"][number]) =>
		(!item.fleetOnly || !!fleet) && (!item.hubOnly || hubPresent) && (!item.visible || item.visible(visibility));
	useShortcuts(onSectionChange, onRangeChange, fleet !== null, hubPresent, visibility);

	const go = (next: DashboardSection) => {
		onSectionChange(next);
		setMenuOpen(false);
		window.scrollTo({ top: 0 });
	};

	const progress = sync.phase === "syncing" ? (sync.total > 0 ? sync.current / sync.total : null) : undefined;

	return (
		<>
			<div className="shell-ambient" />
			<header className="topbar topbar-wrap-narrow" data-scrolled={scrolled}>
				<button
					type="button"
					className="btn topbar-menu"
					data-variant="ghost"
					data-icon="true"
					onClick={() => setMenuOpen(true)}
					aria-label="Open navigation"
				>
					<Menu size={16} />
				</button>
				<div className="topbar-brand">
					<svg className="topbar-mark" viewBox="0 0 64 64" width="22" height="22" aria-hidden="true">
						<defs>
							<linearGradient id="omp-mark-grad" x1="0" y1="0" x2="1" y2="1">
								<stop offset="0" stopColor="oklch(0.7 0.24 340)" />
								<stop offset=".5" stopColor="oklch(0.62 0.21 295)" />
								<stop offset="1" stopColor="oklch(0.81 0.14 200)" />
							</linearGradient>
						</defs>
						<path fill="url(#omp-mark-grad)" d="M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z" />
					</svg>
					<span>omp</span>
					<span className="topbar-slash">/</span>
					<span className="topbar-title">stats</span>
				</div>
				{fleet ? <MachineSelect /> : <MachineBanner />}
				<div className="topbar-spacer" />
				<div className="topbar-actions topbar-actions-narrow">
					<span className="topbar-hide-narrow">
						<LiveChip />
					</span>
					<Segmented options={RANGE_OPTIONS} value={range} onChange={onRangeChange} aria-label="Time range" />
					<ThemeToggle store={statsTheme} className="btn" data-variant="ghost" data-icon="true" iconSize={15} />
					<CloseButton />
				</div>
				{progress !== undefined && (
					<div className="topbar-progress">
						<div
							className="topbar-progress-fill"
							data-indeterminate={progress === null}
							style={{ width: `${(progress ?? 0) * 100}%` }}
						/>
					</div>
				)}
			</header>

			{menuOpen && <div className="drawer-scrim" onClick={() => setMenuOpen(false)} role="presentation" />}
			<nav className="sidebar" data-open={menuOpen} aria-label="Pages">
				{NAV.filter(group => group.items.some(visible)).map(group => (
					<div key={group.heading} className="nav-group">
						{group.heading === "Settings" ? (
							<button
								type="button"
								className="nav-heading nav-settings-toggle"
								aria-expanded={settingsOpen}
								onClick={toggleSettings}
							>
								Settings <span aria-hidden="true">{settingsOpen ? "▾" : "▸"}</span>
							</button>
						) : (
							<div className="nav-heading">{group.heading}</div>
						)}
						{(group.heading !== "Settings" || settingsOpen) &&
							group.items.filter(visible).map(item => (
								<button
									key={item.id}
									type="button"
									className="nav-row"
									data-active={item.id === section}
									aria-current={item.id === section ? "page" : undefined}
									onClick={() => go(item.id)}
								>
									<item.icon size={15} />
									<span className="nav-row-label" title={item.label}>
										{item.label}
									</span>
									{item.hotkey && <kbd>G {item.hotkey.toUpperCase()}</kbd>}
								</button>
							))}
					</div>
				))}
				<div className="sidebar-foot micro">
					{hubPresent && <HubVersionLine />}
					<span>
						<span className="kbd">1</span>–<span className="kbd">8</span> range
					</span>
					<span>
						<span className="kbd">G</span> then letter to jump
					</span>
				</div>
			</nav>

			<main className="shell-panel">
				<div className="shell-content">
					{!hubPresent && navItem(section).hubOnly ? (
						<EmptyState title="This page needs the omp hub, which isn't running behind this dashboard." />
					) : (
						children
					)}
				</div>
			</main>
		</>
	);
}

function useScrolled(): boolean {
	const [scrolled, setScrolled] = useState(false);
	useEffect(() => {
		const onScroll = () => setScrolled(window.scrollY > 4);
		onScroll();
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, []);
	return scrolled;
}

function useShortcuts(
	onSection: (section: DashboardSection) => void,
	onRange: (range: TimeRange) => void,
	fleet: boolean,
	hubPresent: boolean,
	visibility: NavVisibility,
): void {
	useEffect(() => {
		let pendingG = 0;
		const onKey = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
			if (isTypingTarget(e.target) || isDialogOpen()) return;
			const key = e.key.toLowerCase();
			if (pendingG && Date.now() - pendingG < 1200) {
				pendingG = 0;
				const next = shortcutSection(key, fleet, hubPresent, visibility);
				if (next) {
					e.preventDefault();
					onSection(next);
					window.scrollTo({ top: 0 });
				}
				return;
			}
			if (key === "g") {
				pendingG = Date.now();
				return;
			}
			const index = Number(key) - 1;
			if (Number.isInteger(index) && index >= 0 && index < TIME_RANGES.length) {
				e.preventDefault();
				onRange(TIME_RANGES[index]);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onSection, onRange, fleet, hubPresent, visibility]);
}

/** Which hub commit and UI build is live: how a deploy is confirmed. */
function HubVersionLine() {
	const version = useQuery(["hub-version"], ({ signal }) => getHubVersion(signal), { enabled: true, scope: "local" });
	const v = version.data;
	if (!v) return null;
	const commit = v.hub.commit ? `${v.hub.commit.slice(0, 8)}${v.hub.dirty ? "+" : ""}` : "unknown";
	return (
		<span title={`hub started ${new Date(v.hub.startedAt).toLocaleString()}`}>
			hub {commit} · ui {v.ui?.buildId ?? "unknown"}
			{v.ui?.builtAt ? ` · built ${new Date(v.ui.builtAt).toLocaleString()}` : ""}
		</span>
	);
}

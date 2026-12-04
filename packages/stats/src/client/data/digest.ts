import { hubFetch, hubPost } from "./hub";

/** What `GET /api/hub/digest` sends (omp_hub/digest.py `DigestService.page`). */
export interface DigestRef {
	kind: "project" | "session";
	/** Canonical project path (the git top-level) when the machine knew it. */
	path?: string | null;
	session?: string;
	machine?: string;
	label?: string;
}

export interface DigestSection {
	id: string;
	title: string;
	lines: string[];
	/** Line index (as text) to what that line is about; project and session lines are links (AC-1.10). */
	refs?: Record<string, DigestRef>;
}

export interface DigestDelivery {
	status: "sent" | "fallback" | "failed" | "missed" | "sending" | string;
	route?: string;
	reason?: string;
}

export interface DigestEntry {
	title?: string;
	text: string;
	sections: DigestSection[];
	delivery?: DigestDelivery;
	/** Machines that had not answered when the digest was built. */
	missing?: string[];
	/** HH:MM of the last rebuild with late data. */
	updated?: string | null;
	shippedConnected?: boolean;
}

export interface DigestPage {
	day: string | null;
	digest: DigestEntry | null;
	days: string[];
	notices: string[];
	historyDays: number;
}

export function getHubDigest(day?: string | null, signal?: AbortSignal): Promise<DigestPage> {
	const query = day ? `?day=${encodeURIComponent(day)}` : "";
	return hubFetch(`digest${query}`, { signal });
}

export const DIGEST_SECTIONS = [
	"totals",
	"per_project",
	"waiting_on_people",
	"failures",
	"runaway_sessions",
	"quota_today",
	"coverage",
] as const;

export const DIGEST_SECTION_LABELS: Record<(typeof DIGEST_SECTIONS)[number], string> = {
	totals: "Totals",
	per_project: "Per project",
	waiting_on_people: "Waiting on you",
	failures: "Failures",
	runaway_sessions: "Runaway sessions",
	quota_today: "Quota today",
	coverage: "Coverage",
};

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export interface DigestSubscription {
	person: string;
	channel: "slack" | "ntfy";
	slack_member_id: string | null;
	time: string;
	tz: string;
	days: string[];
	sections: string[];
	enabled: boolean;
}

export interface SettingRow {
	name: string;
	value: unknown;
	version: number;
	default?: unknown;
}

export function getHubSettings(signal?: AbortSignal): Promise<{ settings: SettingRow[]; peopleHub: boolean }> {
	return hubFetch("settings", { signal });
}

export function saveHubSetting(
	name: string,
	value: unknown,
	version: number,
): Promise<{ setting: SettingRow; saved: string }> {
	return hubPost("settings", { name, value, version });
}

/** The owner's subscription in a settings row (others are left as they are). */
export function ownerSubscription(row: SettingRow | undefined): DigestSubscription | null {
	if (!row || !Array.isArray(row.value)) return null;
	const found = (row.value as DigestSubscription[]).find(sub => sub?.person === "owner");
	return found ?? null;
}

/** Why this subscription cannot be saved, or null. A Slack member ID looks like U012ABCDEF. */
export function subscriptionError(sub: DigestSubscription): string | null {
	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(sub.time)) return "Send time is HH:MM, like 09:00.";
	if (sub.channel === "slack" && sub.slack_member_id && !/^[UW][A-Z0-9]{6,20}$/.test(sub.slack_member_id))
		return "A Slack member ID looks like U012ABCDEF.";
	if (sub.days.length === 0) return "Pick at least one day.";
	return null;
}

/** The full value to save: this subscription in place of the owner's, every other row untouched. */
export function withOwnerSubscription(all: unknown, sub: DigestSubscription): DigestSubscription[] {
	const rows = Array.isArray(all) ? (all as DigestSubscription[]) : [];
	const clean: DigestSubscription = { ...sub, slack_member_id: sub.slack_member_id?.trim() || null };
	let replaced = false;
	const out = rows.map(row => {
		if (row?.person !== "owner") return row;
		replaced = true;
		return clean;
	});
	return replaced ? out : [...out, clean];
}

export function toggled<T>(list: readonly T[], item: T, order: readonly T[]): T[] {
	const next = list.includes(item) ? list.filter(x => x !== item) : [...list, item];
	return order.filter(x => next.includes(x));
}

/** How the page says a digest reached the owner. */
export function deliveryText(delivery: DigestDelivery | undefined): string {
	if (!delivery) return "Not sent yet";
	switch (delivery.status) {
		case "sent":
			return `Sent by ${delivery.route === "ntfy" ? "ntfy" : "Slack"}`;
		case "fallback":
			return "Sent by ntfy instead of Slack" + (delivery.reason ? `: ${delivery.reason}` : "");
		case "failed":
			return `Not sent${delivery.reason ? `: ${delivery.reason}` : ""}`;
		case "missed":
			return "Not sent: the hub was not ready in time";
		case "sending":
			return "Sending";
		default:
			return delivery.status;
	}
}

/** "2026-11-26" as "Thu 26 Nov 2026" for the date list. */
export function dayLabel(day: string): string {
	const date = new Date(`${day}T12:00:00Z`);
	if (Number.isNaN(date.getTime())) return day;
	return date.toLocaleDateString("en-GB", {
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
}

/** Where a project or session line goes: a session opens on Sessions, a project on the Projects page of its machine. */
export function refHref(ref: DigestRef): string {
	if (ref.kind === "session" && ref.session) return `#/sessions/${encodeURIComponent(ref.session)}`;
	const project = ref.path || ref.label;
	return project ? `#/projects?project=${encodeURIComponent(project)}` : "#/projects";
}

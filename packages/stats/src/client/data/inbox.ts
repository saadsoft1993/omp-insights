/**
 * Inbox items, escalation, alert routing and the scoped digest (slice A3). The people hub keeps the inbox
 * (`GET /api/hub/inbox`); a person sees the items their grants reach, and the alerts they get are their own
 * (`/api/hub/me/alerts`). The owner reads pending digest approvals (`/api/hub/digest/pending`).
 *
 * Every time here is epoch milliseconds, as in the held list.
 */
import { HubError, hubFetch, hubPost } from "./hub";
import { hubPostStepUp } from "./stepup";

export type InboxKind = "plan" | "question" | "input" | "terminal";

export interface InboxPerson {
	id: string;
	name: string;
}

export interface InboxItem {
	id: string;
	machine: string;
	machineName: string;
	session: string;
	project: string;
	sessionName: string | null;
	kind: InboxKind;
	kindLabel: string;
	/** When the session started waiting. */
	since: number;
	openedAt: number;
	assignee: InboxPerson;
	escalated: boolean;
	escalatedAt: number | null;
	/** How many held answers wait for the owner on this item. */
	held: number;
	/** The machine did not answer just now: this is its last known state. */
	stale: boolean;
	/** How the alert about this item went: `deferred` waits out the gap or for room in the queue. Absent from a hub that does not say. */
	alertState?: string | null;
	canAnswer: boolean;
	canReassign: boolean;
	note: string | null;
	/** Who this item can be handed to. */
	assignees: InboxPerson[];
	/** Owner only: the names of who wrote the held answers. */
	heldBy?: string[];
}

export interface InboxNotice {
	machine: string;
	kind: "unreachable" | "not-shown";
	text: string;
}

export interface InboxAnswer {
	items: InboxItem[];
	count: number;
	notices: InboxNotice[];
	now: number;
	/** How often the page asks again, in seconds. */
	refreshS: number | null;
	checkedAt: number | null;
}

const UNREADABLE = "The hub's inbox could not be read.";
export const NOT_KEPT_HERE = "The inbox is kept on the hub that holds the people list. Open this page from that hub.";
export const NOTHING_IN_INBOX = "Nothing is waiting for an answer";
/** Used while the hub has not told us how often to look. */
export const DEFAULT_REFRESH_S = 15;

export async function getInbox(signal?: AbortSignal): Promise<InboxAnswer> {
	const answer = await hubFetch<InboxAnswer | null>("inbox", { signal });
	if (!answer || !Array.isArray(answer.items)) throw new Error(UNREADABLE);
	return { ...answer, notices: Array.isArray(answer.notices) ? answer.notices : [] };
}

/** Poll interval in ms for the hub's `refreshS`; never faster than every 5 seconds. */
export function inboxPollMs(refreshS: number | null | undefined): number {
	const seconds = typeof refreshS === "number" && Number.isFinite(refreshS) ? refreshS : DEFAULT_REFRESH_S;
	return Math.max(5, seconds) * 1000;
}

/** "Waiting 12 min", "Waiting 2h 5m": how long the session has been waiting, on the hub's clock. */
export function waitingFor(since: number, now: number): string {
	const minutes = Math.max(0, Math.floor((now - since) / 60_000));
	if (minutes < 1) return "Waiting less than a minute";
	if (minutes < 60) return `Waiting ${minutes} min`;
	if (minutes < 2880) return `Waiting ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return `Waiting ${Math.floor(minutes / 1440)} days`;
}

export const ALERT_DEFERRED = "The alert about this item is waiting to be sent.";

/**
 * What the owner is told about an item that never got an alert from a route problem. The hub sends `no-route`,
 * `no-route:<channel>`, `type-off` and the queued/removed/covered states to everyone who can see the item, but a person
 * has no use for them: only the owner can fix a route.
 */
export function ownerAlertNote(item: Pick<InboxItem, "alertState">, isOwner: boolean): string | null {
	if (!isOwner) return null;
	const state = item.alertState ?? "";
	if (state === "no-route") return "No alert route: nobody was told about this. Set one in Settings.";
	if (state.startsWith("no-route:"))
		return `No alert route on ${state.slice("no-route:".length)}: nobody was told about this.`;
	if (state === "type-off") return "Alerts for this kind of item are switched off.";
	return null;
}

export const OWNER_ASSIGNEE = "owner";

export const reassignItem = (id: string, person: string) =>
	hubPostStepUp<{ item: InboxItem }>(`inbox/${encodeURIComponent(id)}/reassign`, { person });

/** What a refused reassign says, and whether the list is out of date. */
export function reassignFailure(error: unknown): { text: string; reload: boolean } {
	if (!(error instanceof HubError))
		return { text: error instanceof Error ? error.message : String(error), reload: false };
	return { text: error.message, reload: error.status === 404 };
}

// -- My alerts ------------------------------------------------------------------------------------------------------

export type AlertChannel = "ntfy" | "slack";

export interface AlertDigestState {
	channel: string;
	time: string;
	tz: string;
	days: string[];
	sections: string[];
	enabled: boolean;
	state: "active" | "paused" | "waiting" | "off";
	/** The hub's own sentence for the state. */
	text: string;
}

export interface AlertType {
	id: string;
	label: string;
}

export interface MyAlerts {
	/** Whether this browser is the owner (the owner's own alerts are set in Settings). */
	owner: boolean;
	route: { channel: AlertChannel; types: string[] } | null;
	channels: AlertChannel[];
	types: AlertType[];
	/** Whether a topic is stored. The topic itself never comes back. */
	ntfyTopicSet: boolean;
	slackReady: boolean;
	problem: string | null;
	digest: AlertDigestState[];
	note: string | null;
	saved?: string;
}

export async function getMyAlerts(signal?: AbortSignal): Promise<MyAlerts> {
	const answer = await hubFetch<MyAlerts | null>("me/alerts", { signal });
	if (!answer || !Array.isArray(answer.types) || !Array.isArray(answer.digest))
		throw new Error("Your alert settings could not be read.");
	return answer;
}

export interface AlertsChange {
	channel: AlertChannel;
	types: string[];
	/** Sent only when the person typed one; `null` clears it. Never read back. */
	ntfyTopic?: string | null;
}

export const saveMyAlerts = (change: AlertsChange) => hubPost<MyAlerts>("me/alerts", { ...change });

export const removeMyAlerts = () => hubPost<MyAlerts>("me/alerts", { remove: true });

export const testMyAlert = () => hubPost<{ sent: boolean; channel: AlertChannel }>("me/alerts/test", {});

export const TEST_TOO_SOON = "A test was just sent. Wait half a minute and try again.";
export const TEST_FAILED = "The test did not go through. Check your channel details and try again.";

/** What a test alert that did not send says: 429 is the rate limit, 502 a failed send. */
export function testFailure(error: unknown): string {
	if (error instanceof HubError) {
		if (error.status === 429)
			return error.message && !error.message.startsWith("HTTP error") ? error.message : TEST_TOO_SOON;
		if (error.status === 502)
			return error.message && !error.message.startsWith("HTTP error") ? error.message : TEST_FAILED;
		return error.message;
	}
	return error instanceof Error ? error.message : String(error);
}

export function channelLabel(channel: string): string {
	return channel === "slack" ? "Slack message" : channel === "ntfy" ? "ntfy" : channel;
}

export function digestStateLine(state: AlertDigestState, owner: string): string {
	if (state.text) return state.text;
	if (state.state === "waiting") return `Waiting for ${owner} to approve`;
	if (state.state === "paused") return "Paused: you need access to costs to get the digest.";
	if (state.state === "off") return "Off";
	return `Sent at ${state.time} ${state.tz}`;
}

// -- the owner's lists ----------------------------------------------------------------------------------------------

export interface PendingDigest {
	id: string;
	person: InboxPerson;
	requestedBy: InboxPerson;
	createdAt: number;
	subscription: Record<string, unknown>;
	text: string;
}

export async function getPendingDigests(signal?: AbortSignal): Promise<{ pending: PendingDigest[] }> {
	const answer = await hubFetch<{ pending: PendingDigest[] } | null>("digest/pending", { signal });
	if (!answer || !Array.isArray(answer.pending)) throw new Error("The waiting digest requests could not be read.");
	return answer;
}

export const decidePendingDigest = (id: string, action: "approve" | "reject") =>
	hubPostStepUp<{ approved: boolean }>(`digest/pending/${encodeURIComponent(id)}/${action}`, {});

/** One line about a waiting subscription: where, when, and which days. */
export function pendingLine(sub: Record<string, unknown>): string {
	const parts: string[] = [];
	if (typeof sub.channel === "string") parts.push(channelLabel(sub.channel));
	if (typeof sub.time === "string") parts.push(`at ${sub.time}${typeof sub.tz === "string" ? ` ${sub.tz}` : ""}`);
	if (Array.isArray(sub.days) && sub.days.length > 0) parts.push(sub.days.join(", "));
	if (sub.enabled === false) parts.push("switched off");
	return parts.join(" · ");
}

/** The request is to stop a digest, not start one. */
export const isRemoval = (request: PendingDigest): boolean => request.subscription.remove === true;

export const GONE_FROM_LIST = "That request is not waiting any more. The list has been reloaded.";

// -- People: the Slack member ID -----------------------------------------------------------------------------------

/** The hub checks the shape and answers 400 with `field: "slackMemberId"`. `null` clears the ID. */
export const setSlackMemberId = (personId: string, slackMemberId: string | null) =>
	hubPostStepUp<{ person: { id: string; slackMemberId?: string | null } }>(`people/${encodeURIComponent(personId)}`, {
		slackMemberId,
	});

// -- Settings: who an escalation or assignment can name ---------------------------------------------------------------

/** `GET /api/hub/settings/people-choices`: the people a holder of `edit_settings` may name (the owner-only people list is not theirs to read). */
export async function getPersonChoices(signal?: AbortSignal): Promise<{ people: InboxPerson[] }> {
	const answer = await hubFetch<{ people: InboxPerson[] } | null>("settings/people-choices", { signal });
	if (!answer || !Array.isArray(answer.people)) throw new Error("The list of people could not be read.");
	return answer;
}

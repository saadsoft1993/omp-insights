/**
 * People, roles, grants and project roots (`/api/hub/people`, `/roles`, `/grants`, `/projects/roots`), the audit views
 * (`/audit`, `/me/activity`) and the person's own view (`/me`). Every write goes through `hubPostStepUp`, so a 428
 * opens the step-up dialog and the same body is sent again with the code.
 *
 * The hub's timestamps in these answers are epoch seconds (`createdAt`, `expiresAt`, `pairedAt`); the audit `time` is
 * an ISO string. Times are shown in PKT (the PRD's one clock).
 */
import { listenerScopeOf, setListenerScope } from "./listener-store";
import { HubError, hubFetch } from "./hub";
import { hubPostStepUp } from "./stepup";

export interface PersonDevice {
	id: string;
	label: string;
	/** Epoch seconds. */
	pairedAt: number;
}

export interface PersonGrant {
	id: string;
	personId: string;
	person: string;
	roleId: string;
	role: string;
	permissions: string[];
	/** `all`, `machine:<id>`, `project:<key>` or `session:<machine>/<id>`. */
	scope: string;
	createdAt: number;
	/** Epoch seconds; null: no end. */
	expiresAt: number | null;
	revokedAt: number | null;
	active: boolean;
}

export interface Person {
	id: string;
	name: string;
	login: string;
	status: string;
	createdAt: number;
	devices: PersonDevice[];
	paired: boolean;
	/** The Slack member ID the owner entered for alerts and the digest; null when none. */
	slackMemberId?: string | null;
	grants: PersonGrant[];
}

/** The tailnet policy fragments the hub shows (display only); null when the hub does not know its own name. */
export type AclPolicy = Record<string, unknown>;

export interface PeopleAnswer {
	people: Person[];
	acl: AclPolicy | null;
	peopleHub: boolean;
}

export interface Role {
	id: string;
	name: string;
	permissions: string[];
	template: boolean;
	retired: boolean;
	/** Active grants that use this role. */
	used: number;
}

export interface RolesAnswer {
	roles: Role[];
	grantable: string[];
	instructClass: string[];
	ownerOnlyNote: string;
	instructWarning: string;
}

export interface GrantsAnswer {
	grants: PersonGrant[];
	/** Epoch milliseconds (the grants' own times are seconds). */
	now: number;
	/** Minutes; null: the share form defaults to no end. */
	defaultExpiryMin: number | null;
}

export interface ProjectRoot {
	id: string;
	key: string;
	machine: string;
	path: string;
}

export interface PairingLink {
	url: string | null;
	/** Epoch seconds. */
	expiresAt: number;
	forLogin: string;
}

export interface PairingAnswer {
	pairing: PairingLink;
	acl: AclPolicy | null;
	aclNote: string;
}

export interface AuditLine {
	time?: string;
	action?: string;
	outcome?: string;
	sessionId?: string;
	instanceId?: string;
	machine?: string;
	status?: string | number;
	person?: string;
	role?: string;
	scope?: string;
	grantId?: string;
	via?: string;
	kind?: string;
}

/** One line of the security log (people, role, grant, pairing and setting changes); the hub names the actor. */
export interface SecurityEvent {
	time?: string;
	event: string;
	actor: string;
	actorId: string;
	[field: string]: unknown;
}

export interface AuditAnswer {
	lines: AuditLine[];
	events: SecurityEvent[];
}

export interface MyGrant {
	id: string;
	role: string;
	scope: string;
	permissions: string[];
	expiresAt: number | null;
}

export interface MyEnding {
	scope: string;
	endsInMinutes: number;
	message: string;
}

/** `GET /api/hub/me`: `{owner: true}` for the owner, the person's own view otherwise. */
export type MeAnswer =
	| { owner: true }
	| {
			owner?: false;
			id: string;
			name: string;
			login: string;
			grants: MyGrant[];
			warnMinutes: number;
			ending: MyEnding[];
			empty?: string;
			/** The owner's display name (the hub's `owner_display_name`); absent from an older hub. */
			ownerName?: string;
	  };

export type PersonMe = Exclude<MeAnswer, { owner: true }>;

export function isOwnerAnswer(me: MeAnswer): me is { owner: true } {
	return me.owner === true;
}

// -- reads ------------------------------------------------------------------------------------------------------

export const getPeople = (signal?: AbortSignal) => hubFetch<PeopleAnswer>("people", { signal });
export const getRoles = (signal?: AbortSignal) => hubFetch<RolesAnswer>("roles", { signal });
export const getGrants = (signal?: AbortSignal) => hubFetch<GrantsAnswer>("grants", { signal });
export const getRoots = (signal?: AbortSignal) => hubFetch<{ roots: ProjectRoot[] }>("projects/roots", { signal });
export const getAudit = (signal?: AbortSignal) => hubFetch<AuditAnswer>("audit", { signal });
export const getMyActivity = (signal?: AbortSignal) => hubFetch<AuditAnswer>("me/activity", { signal });
/** Who this browser is. An answer that is not a JSON object is an error, never "nobody in particular". */
export async function getMe(signal?: AbortSignal): Promise<MeAnswer> {
	const answer = await hubFetch<unknown>("me", { signal });
	if (typeof answer !== "object" || answer === null || Array.isArray(answer))
		throw new Error("The hub's answer about who you are could not be read.");
	setListenerScope(listenerScopeOf(answer));
	return answer as MeAnswer;
}

// -- writes (each can answer 428 and open the step-up dialog) ------------------------------------------------------

/** How long a grant lasts. `default`: leave the field out and the hub uses its default; `none`: no end. */
export type ExpiryChoice = "default" | "none" | `${number}`;

/** The `expiry_min` part of a body, or nothing for the default. */
export function expiryField(choice: ExpiryChoice): { expiry_min?: number | null } {
	if (choice === "default") return {};
	if (choice === "none") return { expiry_min: null };
	return { expiry_min: Number(choice) };
}

export interface NewPerson {
	name: string;
	login: string;
	/** A role id; with `scope` it makes the person's first grant. */
	role?: string;
	scope?: string;
	expiry: ExpiryChoice;
}

export interface AddedPerson extends PairingAnswer {
	person: Person;
	grant: PersonGrant | null;
}

export function addPerson(input: NewPerson): Promise<AddedPerson> {
	return hubPostStepUp("people", {
		name: input.name,
		login: input.login,
		...(input.role && input.scope ? { role: input.role, scope: input.scope, ...expiryField(input.expiry) } : {}),
	});
}

export const renamePerson = (id: string, name: string) =>
	hubPostStepUp<{ person: Person }>(`people/${encodeURIComponent(id)}`, { name });

export interface RemovedPerson {
	removed: true;
	name?: string;
	grantsEnded: number;
	devicesUnpaired: number;
	reminder: string;
}

export const removePerson = (id: string) =>
	hubPostStepUp<RemovedPerson>(`people/${encodeURIComponent(id)}/remove`, { confirm: true });

export const makePairingLink = (id: string) =>
	hubPostStepUp<PairingAnswer>(`people/${encodeURIComponent(id)}/pairing-link`, {});

export const createRole = (name: string, permissions: string[]) =>
	hubPostStepUp<{ role: Role }>("roles", { name, permissions });

export const editRole = (id: string, change: { name?: string; permissions?: string[] }) =>
	hubPostStepUp<{ role: Role; added: string[]; removed: string[] }>(`roles/${encodeURIComponent(id)}`, change);

export const retireRole = (id: string) =>
	hubPostStepUp<{ deleted: true }>(`roles/${encodeURIComponent(id)}/delete`, {});

export interface NewGrant {
	person: string;
	role: string;
	scope: string;
	expiry: ExpiryChoice;
}

export const createGrant = (input: NewGrant) =>
	hubPostStepUp<{ grant: PersonGrant }>("grants", {
		person: input.person,
		role: input.role,
		scope: input.scope,
		...expiryField(input.expiry),
	});

/** Change a grant's role and/or end. Leave `expiry` out to keep the end; a wider grant asks for a code. */
export const changeGrant = (id: string, change: { role?: string; expiry?: ExpiryChoice }) =>
	hubPostStepUp<{ grant: PersonGrant }>(`grants/${encodeURIComponent(id)}`, {
		...(change.role ? { role: change.role } : {}),
		...(change.expiry && change.expiry !== "default" ? expiryField(change.expiry) : {}),
	});

export const revokeGrant = (id: string) =>
	hubPostStepUp<{ revoked: true }>(`grants/${encodeURIComponent(id)}/revoke`, {});

export const addRoot = (key: string, machine: string, path: string) =>
	hubPostStepUp<{ root: ProjectRoot }>("projects/roots", { key, machine, path });

export const removeRoot = (id: string) => hubPostStepUp<{ removed: true }>("projects/roots/remove", { id });

// -- copy and formatting -----------------------------------------------------------------------------------------

/** What a refusal says, and the form field the hub tied it to (`field`), when it did. */
export function refusal(error: unknown): { message: string; field: string | null } {
	if (error instanceof HubError) {
		const field = typeof error.details.field === "string" ? error.details.field : null;
		return { message: error.message, field };
	}
	return { message: error instanceof Error ? error.message : String(error), field: null };
}

export const LOGIN_PROBLEM = "Enter a Tailscale login, for example name@example.com.";
export const LOGIN_DUPLICATE = "This Tailscale login is already in the list.";
export const NAME_PROBLEM = "Enter the person's name.";
export const ROLE_NAME_PROBLEM = "Give the role a name.";
export const ROLE_NAME_DUPLICATE = "A role with this name already exists.";
export const PICK_ROLE = "Pick a role.";
export const PICK_SCOPE = "Pick what to share.";
export const NOTHING_SHARED = "Nothing is shared with you right now.";
export const NOT_A_PEOPLE_HUB = "People are kept on the hub that holds the people list. Open this page from that hub.";
export const TAILNET_NOTE =
	"The hub does not change your tailnet. Add these lines in the Tailscale admin console, then send the pairing link to";

const LOGIN_SHAPE = /^[^\s@,;:/\\<>"']{1,64}\x40[^\s@,;:/\\<>"']{1,128}$/;

export function loginProblem(login: string, people: readonly Person[]): string | null {
	const clean = login.trim().toLowerCase();
	if (!LOGIN_SHAPE.test(clean) || clean.includes("*")) return LOGIN_PROBLEM;
	if (people.some(p => p.login.toLowerCase() === clean)) return LOGIN_DUPLICATE;
	return null;
}

export function plural(count: number, noun: string, many = `${noun}s`): string {
	return `${count} ${count === 1 ? noun : many}`;
}

/** "Everything", "Machine: macbook", "Project: sms", "Session: 01a1e593 on macbook". */
export function scopeLabel(scope: string): string {
	if (scope === "all") return "Everything";
	const colon = scope.indexOf(":");
	if (colon < 0) return scope;
	const kind = scope.slice(0, colon);
	const rest = scope.slice(colon + 1);
	if (kind === "machine") return `Machine: ${rest}`;
	if (kind === "project") return `Project: ${rest}`;
	if (kind === "session") {
		const slash = rest.indexOf("/");
		return slash < 0 ? `Session: ${rest}` : `Session: ${rest.slice(slash + 1)} on ${rest.slice(0, slash)}`;
	}
	return scope;
}

export type ScopeKind = "all" | "machine" | "project" | "session";

export function scopeKind(scope: string): ScopeKind {
	const kind = scope.split(":", 1)[0];
	return kind === "machine" || kind === "project" || kind === "session" ? kind : "all";
}

/** "18:42 PKT" for an epoch-seconds time. */
export function pktClock(seconds: number): string {
	return `${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Karachi" }).format(new Date(seconds * 1000))} PKT`;
}

/** "26 Nov, 18:42 PKT". */
export function pktDateTime(seconds: number): string {
	const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Karachi" }).format(
		new Date(seconds * 1000),
	);
	return `${date}, ${pktClock(seconds)}`;
}

/** The audit's ISO time (or an epoch-seconds number) as "26 Nov, 18:42 PKT". */
export function auditTime(time: string | number | undefined): string {
	if (time === undefined) return "";
	const ms = typeof time === "number" ? time * 1000 : Date.parse(time);
	return Number.isNaN(ms) ? String(time) : pktDateTime(ms / 1000);
}

/** How much is left: "ends in 7h 12m", "ends in 3 days", "no end". `nowSeconds` is the hub's clock. */
export function timeLeft(expiresAt: number | null, nowSeconds: number): string {
	if (expiresAt === null) return "no end";
	const minutes = Math.ceil((expiresAt - nowSeconds) / 60);
	if (minutes <= 0) return "ended";
	if (minutes < 60) return `${plural(minutes, "minute")} left`;
	if (minutes < 2880) return `${Math.floor(minutes / 60)}h ${minutes % 60}m left`;
	return `${Math.floor(minutes / 1440)} days left`;
}

/** "Shared with Sam Taylor (Manager) until 18:42 PKT." (AC-5.1) */
export function sharedLine(person: string, role: string, expiresAt: number | null): string {
	return expiresAt === null
		? `Shared with ${person} (${role}) with no end date.`
		: `Shared with ${person} (${role}) until ${pktClock(expiresAt)}.`;
}

/** The expiry banner's text (AC-6.4): "Your access to Project: sms ends in 15 minutes." */
export function endingLine(scope: string, minutes: number): string {
	return `Your access to ${scopeLabel(scope)} ends in ${plural(minutes, "minute")}.`;
}

export interface ExpiryOption {
	value: ExpiryChoice;
	label: string;
}

/** The end-time choices of the share and add-person forms. The hub's default comes first, with its length in words. */
export function expiryOptions(defaultMin: number | null | undefined, keep = false): ExpiryOption[] {
	const fixed: ExpiryOption[] = [
		{ value: "15", label: "15 minutes" },
		{ value: "60", label: "1 hour" },
		{ value: "480", label: "8 hours" },
		{ value: "1440", label: "1 day" },
		{ value: "10080", label: "7 days" },
		{ value: "43200", label: "30 days" },
		{ value: "none", label: "No expiry" },
	];
	const lead: ExpiryOption = keep
		? { value: "default", label: "Keep the current end" }
		: {
				value: "default",
				label:
					defaultMin === undefined || defaultMin === null
						? "Default (no expiry)"
						: `Default (${lengthText(defaultMin)})`,
			};
	return [lead, ...fixed];
}

export function lengthText(minutes: number): string {
	if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
	if (minutes % 60 === 0) return plural(minutes / 60, "hour");
	return plural(minutes, "minute");
}

/** The pick-a-time validation shown before sending: a custom number of minutes. */
export function customMinutesProblem(text: string): string | null {
	if (!/^\d+$/.test(text.trim()) || Number(text) <= 0) return "Pick an end time in the future.";
	if (Number(text) > 525_600) return "Pick an end time in the future, at most a year away.";
	return null;
}

// -- permissions -----------------------------------------------------------------------------------------------

export interface PermissionInfo {
	label: string;
	hint: string;
}

/** What each grantable permission lets a person do. Ids the hub adds later still show, under their own id. */
export const PERMISSIONS: Record<string, PermissionInfo> = {
	see_session: {
		label: "See sessions",
		hint: "State, machine and the Needs you indicators. Implied by every other session permission.",
	},
	watch: { label: "Watch", hint: "Read-only Collab view through the hub." },
	open_and_control: { label: "Open & control", hint: "Full-control Collab view. It can drive the session." },
	answer_choices: { label: "Answer choices", hint: "Read and answer the choices an agent offers." },
	answer_free_text: { label: "Answer in free text", hint: "Answer an agent's open question in their own words." },
	send_messages: { label: "Send messages", hint: "Send a message and read its receipt." },
	approve_plans: { label: "Answer plans", hint: "Read a plan under review and answer it as proposed." },
	plan_refine_notes: { label: "Refine plans", hint: "Approve or refine a plan with notes." },
	stop: { label: "Stop", hint: "Stop the current turn." },
	start: { label: "Start for a ticket", hint: "Start a new session for a ticket, including on another machine." },
	start_without_ticket: {
		label: "Start without a ticket",
		hint: "Start a session with no ticket and create a project.",
	},
	resume: { label: "Resume", hint: "Resume a past session." },
	rename: { label: "Rename", hint: "Rename a session." },
	compact: { label: "Compact", hint: "Run the compact command." },
	session_settings: {
		label: "Session settings",
		hint: "Set model, thinking, mode and advisor. Set mode can take a session out of plan mode.",
	},
	session_info: { label: "Session info", hint: "Session info and instruction files." },
	see_costs: { label: "See costs", hint: "Costs and quota for sessions in scope." },
	search: { label: "Search", hint: "Search transcripts of sessions in scope." },
	queue: { label: "Queue tasks", hint: "Add or cancel their own overnight tasks." },
	push_queued: { label: "Push queued work", hint: "Push a finished queued task's branch." },
	hand_over: { label: "Hand over", hint: "Hand over sessions they started or hold." },
	receive_hand_over: { label: "Receive hand-overs", hint: "Receive a handed-over session." },
	link_tickets: { label: "Link tickets", hint: "Link or unlink a session to a ticket." },
	approve_ticket_comments: { label: "Approve ticket comments", hint: "Post, edit or discard ticket comment drafts." },
	edit_budgets: {
		label: "Edit budgets",
		hint: "Budgets, runaway and stuck thresholds and quota alerts. Everything scope only.",
	},
	resume_paused: { label: "Resume paused runs", hint: "Resume a budget-paused run." },
	inbox_reassign: { label: "Reassign inbox items", hint: "Reassign inbox items within scope." },
	team_view: { label: "Team page", hint: "The team roll-up page. Everything scope only." },
	audit_read: { label: "Read the audit", hint: "Audit lines of everyone, for sessions in scope." },
	edit_settings: { label: "Edit settings", hint: "Settings that are not owner-only. Everything scope only." },
};

export function permissionLabel(id: string): string {
	return PERMISSIONS[id]?.label ?? id;
}

/** Permissions that need an Everything grant (the hub refuses them on a narrower scope). */
export const EVERYTHING_ONLY: Record<string, true> = { edit_settings: true, edit_budgets: true, team_view: true };

export function everythingOnly(permissions: readonly string[]): boolean {
	return permissions.some(p => EVERYTHING_ONLY[p] === true);
}

/** Permissions that let a person read what a session shows (output, search results, plans, hand-overs). */
export const READ_SENSITIVE: Record<string, true> = {
	watch: true,
	search: true,
	session_info: true,
	approve_plans: true,
	hand_over: true,
};

export const ANSWER_WARNING = "This lets the person choose actions the agent offers, including approving its plan.";
export const READ_SENSITIVE_WARNING =
	"This lets the person read what the session shows, which can include secrets, customer data and private code.";
/** Permissions whose text the hub holds for the owner before it reaches a session. */
const WRITES_TEXT: Record<string, true> = {
	send_messages: true,
	answer_free_text: true,
	plan_refine_notes: true,
	compact: true,
	rename: true,
};
export const HELD_WARNING = "Text they write is held for you to read before it reaches the session.";

/** The extra warnings the role and grant forms show next to a permission (AC-5.10 and the PRD's catalogue). */
export function permissionWarnings(
	permissions: readonly string[],
	instruct: readonly string[],
	instructWarning: string,
): string[] {
	const out: string[] = [];
	const instructs = permissions.some(p => instruct.includes(p));
	if (instructWarning && instructs) out.push(instructWarning);
	if (permissions.includes("open_and_control")) out.push("Open & control can drive the session.");
	if (permissions.includes("session_settings")) out.push("Set mode can take a session out of plan mode.");
	if (permissions.includes("answer_choices") || permissions.includes("approve_plans")) out.push(ANSWER_WARNING);
	if (permissions.some(p => READ_SENSITIVE[p] === true)) out.push(READ_SENSITIVE_WARNING);
	if (permissions.some(p => WRITES_TEXT[p] === true)) out.push(HELD_WARNING);
	return out;
}

/** "my audit" lines the person sees as plain sentences. */
export function auditAction(line: AuditLine): string {
	const what = (line.action ?? "").replace(/-/g, " ");
	const outcome = line.outcome && line.outcome !== "ok" ? ` (${line.outcome.replace(/[:_-]/g, " ")})` : "";
	return `${what}${outcome}`;
}

/** The fields of a security event worth a short line: who, what and about whom. */
export function eventDetail(event: SecurityEvent): string {
	const skip: Record<string, true> = {
		time: true,
		event: true,
		actor: true,
		actorId: true,
		personId: true,
		roleId: true,
		grantId: true,
		rootId: true,
		n: true,
	};
	const parts: string[] = [];
	for (const [key, value] of Object.entries(event)) {
		if (skip[key] || value === null || value === undefined || value === "" || value === "-") continue;
		if (Array.isArray(value)) parts.push(`${value.length} ${key}`);
		else if (typeof value === "object") parts.push(`${key}: ${JSON.stringify(value)}`);
		else if (key === "expiresAt" && typeof value === "string") parts.push(`ends ${auditTime(value)}`);
		else parts.push(`${key}: ${String(value)}`);
	}
	return parts.join(" · ");
}

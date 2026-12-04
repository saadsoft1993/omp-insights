import { ApiError } from "../api";
import type { NavVisibility } from "../app/nav";
import { getMe, isOwnerAnswer, type PersonMe } from "./people";
import { useHubStreamLive } from "./hub-stream-state";
import { useQuery } from "./query";

/**
 * Who this browser is to the hub (`GET /api/hub/me`).
 * - `owner`: the hub said so, or it is an older hub that has no such route (404): then there are no people either.
 * - `person`: someone the owner added. The dashboard shows only what their grants can use.
 * - `loading`: not known yet. Nothing that belongs to the owner is mounted or fetched until it is known.
 * - `refused`: the hub refused `me` (403); treated as a person with nothing, never as the owner.
 * - `failed`: the answer did not come or could not be read (network, 5xx, a malformed body). Treated as a person
 *   with nothing too: not knowing who this is never opens the owner's pages. `retry` asks again.
 */
export type Principal =
	| { kind: "loading"; person: null }
	| { kind: "owner"; person: null }
	| { kind: "person"; person: PersonMe }
	| { kind: "refused"; person: null; message: string }
	| { kind: "failed"; person: null; message: string; retry: () => void };

/** Who a person should be told to ask: the owner's display name from the hub, else "the hub owner". Nobody is named in the code. */
export const FALLBACK_OWNER = "the hub owner";

export function ownerNameOf(person: PersonMe | null): string {
	return person?.ownerName?.trim() || FALLBACK_OWNER;
}

/** The same, at the start of a sentence. */
export function upperFirst(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

const POLL_MS = 30_000;
/** The stream tells the list changes; who you are is only re-read this often while it is live. */
const LIVE_POLL_MS = 60_000;

export const IDENTITY_FAILED = "Couldn't reach the hub.";

export function usePrincipal(): Principal {
	const me = useQuery(["hub-me"], ({ signal }) => getMe(signal), {
		scope: "local",
		pollMs: useHubStreamLive() ? LIVE_POLL_MS : POLL_MS,
	});
	if (me.data) {
		if (isOwnerAnswer(me.data)) return { kind: "owner", person: null };
		if (typeof me.data === "object" && Array.isArray(me.data.grants)) return { kind: "person", person: me.data };
		return { kind: "failed", person: null, message: IDENTITY_FAILED, retry: me.refetch };
	}
	if (me.error) {
		if (me.error instanceof ApiError) {
			if (me.error.status === 403) return { kind: "refused", person: null, message: me.error.message };
			// A hub that predates people has no such route; that is the one failure that means "no people here".
			if (me.error.status === 404) return { kind: "owner", person: null };
		}
		return { kind: "failed", person: null, message: IDENTITY_FAILED, retry: me.refetch };
	}
	return { kind: "loading", person: null };
}

/** Which of the Settings screens a person's grants reach (for what to show; the hub decides what is allowed). */
export interface PersonScreens {
	audit: boolean;
	settings: boolean;
	/** A grant lets them answer or reassign what waits in the inbox. */
	inbox: boolean;
}

/** The permissions that put something in a person's inbox. */
const INBOX_PERMISSIONS = [
	"answer_choices",
	"answer_free_text",
	"approve_plans",
	"plan_refine_notes",
	"send_messages",
	"inbox_reassign",
];

/**
 * Audit needs `audit_read`. The settings list needs `edit_settings`, or `edit_budgets` on Everything (the budget
 * settings are the ones that permission reaches, and only an Everything grant reaches them).
 */
export function personScreens(person: PersonMe | null): PersonScreens {
	let audit = false;
	let settings = false;
	let inbox = false;
	for (const grant of person?.grants ?? []) {
		for (const permission of grant.permissions) {
			if (permission === "audit_read") audit = true;
			if (permission === "edit_settings") settings = true;
			if (INBOX_PERMISSIONS.includes(permission)) inbox = true;
			if (permission === "edit_budgets" && grant.scope === "all") settings = true;
		}
	}
	return { audit, settings, inbox };
}

/** Whether the hub treats this browser as a person (or has refused to say): the owner's pages and requests stay off. */
export function isRestricted(principal: Principal): boolean {
	return principal.kind === "person" || principal.kind === "refused" || principal.kind === "failed";
}

/** What the navigation and the route guard need to know about this principal. */
export function principalVisibility(principal: Principal, reports: ReadonlySet<string>): NavVisibility {
	return { reports, person: isRestricted(principal), screens: personScreens(principal.person) };
}

/** Whether this principal holds `permission` on any grant (the owner always). The hub still decides per scope. */
export function hasPermission(principal: Principal, permission: string): boolean {
	if (principal.kind === "owner") return true;
	if (principal.kind !== "person") return false;
	return principal.person.grants.some(grant => grant.permissions.includes(permission));
}

/**
 * Text a person wrote that the owner has to read before it reaches a session (slice A2b-1). The owner's Inbox › Held
 * lists it (`GET /api/hub/held`) and releases or discards it; the person sees only the state and length of their own
 * requests (`GET /api/hub/me/held`), never the text.
 */
import { HubError, hubFetch, hubPost } from "./hub";
import { upperFirst } from "./me";

/**
 * What a release will do, as the hub holds it (`instruct.action_json`). The hash covers all of it, so the owner is shown
 * all of it. Fields a kind does not use are absent.
 */
export interface HeldAction {
	v?: number;
	kind: string;
	session: string;
	/** Who wrote it. */
	person?: string;
	/** The question (`askId`) or plan review (`reviewId`) it answers. */
	ref?: string | null;
	askId?: string;
	reviewId?: string;
	choice?: string;
	role?: string;
	answers?: unknown;
	text?: string;
	instructions?: string;
	name?: string;
}

export interface HeldItem {
	id: string;
	kind: string;
	person: { id: string; name: string };
	machine: string;
	session: string;
	/** The project folder's name. */
	project: string;
	role: string | null;
	scope: string | null;
	/** The held text; the action (when the hub sends one) says what a release does with it. */
	text: string;
	/** The whole action the hash covers; absent from a hub that predates it. */
	action?: HeldAction | null;
	/** A release was cut short and may already have reached the session: the owner decides what happened. */
	uncertain?: boolean;
	/** What the hub says about this row, to be shown as it is. */
	notice?: string | null;
	/** The plan was approved; what is left is its note, which may not have reached the session. */
	approved?: boolean;
	/** The plan was approved and its note is waiting to go out: nothing is left for the owner to do. */
	notePending?: boolean;
	length: number;
	/** The hash of the whole action. Named back on release, so anything that changed since it was read is refused. */
	sha256: string;
	/** Epoch milliseconds. */
	createdAt: number;
	expiresAt: number;
}

export interface HeldAnswer {
	held: HeldItem[];
	count: number;
	now: number;
	/** How long the hub keeps held text. */
	days: number;
}

export interface OwnHeld {
	id: string;
	kind: string;
	state: "waiting" | "sent" | "not sent" | "handled by the owner" | "approved; note on its way";
	length: number;
	createdAt: number;
	decidedAt: number | null;
}

const UNREADABLE = "The hub's list of held messages could not be read.";

export async function getHeld(signal?: AbortSignal): Promise<HeldAnswer> {
	const answer = await hubFetch<HeldAnswer | null>("held", { signal });
	if (!answer || !Array.isArray(answer.held)) throw new Error(UNREADABLE);
	return answer;
}

export async function getMyHeld(signal?: AbortSignal): Promise<{ held: OwnHeld[] }> {
	const answer = await hubFetch<{ held: OwnHeld[] } | null>("me/held", { signal });
	if (!answer || !Array.isArray(answer.held)) throw new Error(UNREADABLE);
	return answer;
}

/** The answer to a release. A held plan approval also carries the sender note's receipt. */
export interface ReleasedAnswer {
	outcome: "released" | "approved";
	state?: string;
	approved?: boolean;
	notes?: "pending" | "sent" | "failed" | "uncertain";
	requestId?: string;
	/** `note_uncertain`: approved, but the note may not have arrived. The row stays on the hub, with its text. */
	code?: string;
	error?: string;
}

/** What the owner is told after a release of a plan approval, kept on screen until dismissed (the row is gone from the hub by then). */
export interface ReleaseResult {
	id: string;
	person: string;
	text: string;
}

export const APPROVED_NOTE_LOST = "The plan was approved, but the note may not have reached the session.";
export const APPROVED_DELIVERED = "Approved and note delivered.";

/** The result of a release whose note was delivered at once, or null. A pending note gets no local notice: the hub's row is the authority. */
export function releaseResult(item: HeldItem, answer: ReleasedAnswer): ReleaseResult | null {
	const base = { id: item.id, person: item.person.name };
	if (answer.notes === "sent") return { ...base, text: APPROVED_DELIVERED };
	return null;
}

/** Send the action to its session as the owner. `sha256` is the hash of the action the owner was shown. `again` is the explicit second send of an uncertain row. */
export const releaseHeld = (id: string, sha256: string, again = false) =>
	hubPost<ReleasedAnswer>(`held/${encodeURIComponent(id)}/release`, {
		sha256,
		...(again ? { again: true } : {}),
	});

/** Nothing is sent: an uncertain row's earlier send did arrive. */
export const markHeldSent = (id: string) =>
	hubPost<{ outcome: "marked-sent" }>(`held/${encodeURIComponent(id)}/mark-sent`, {});

export const discardHeld = (id: string) =>
	hubPost<{ outcome: "discarded" }>(`held/${encodeURIComponent(id)}/discard`, {});

const KIND_LABELS: Record<string, string> = {
	message: "Message",
	"ask-answer": "Answer with text",
	"plan-feedback": "Plan feedback",
	"plan-notes": "Plan approval with notes",
	compact: "Compact instructions",
	rename: "New session name",
};

export function heldKind(kind: string): string {
	return KIND_LABELS[kind] ?? kind;
}

/** One line of what a release does: a label and its value. */
export interface ActionLine {
	label: string;
	value: string;
	/** Shown in a block (several lines, or structured). */
	block?: boolean;
}

const CHOICES: Record<string, string> = {
	execute: "Approve and execute",
	compact: "Approve and compact the context",
	keep: "Approve and keep the context",
	refine: "Refine the plan",
	save: "Save for later",
};

/** What the action does, in a sentence. */
export function heldDoes(action: HeldAction): string {
	switch (action.kind) {
		case "message":
			return "Sends a message to the session.";
		case "ask-answer":
			return "Answers the question the session has open.";
		case "plan-feedback":
			return action.choice === "refine"
				? "Answers the plan under review: refine it with this feedback."
				: `Answers the plan under review: ${(CHOICES[action.choice ?? ""] ?? action.choice ?? "approve").toLowerCase()}.`;
		case "plan-notes":
			return `Approves the plan under review (${(CHOICES[action.choice ?? ""] ?? action.choice ?? "approve").toLowerCase()}) and sends these notes.`;
		case "compact":
			return "Compacts the session with these instructions.";
		case "rename":
			return "Renames the session.";
		default:
			return `Runs a ${action.kind} request on the session.`;
	}
}

/** The parts of the action the owner reads before the text: where it goes, what it answers, and the choice made. */
export function heldActionLines(action: HeldAction): ActionLine[] {
	const lines: ActionLine[] = [{ label: "Does", value: heldDoes(action) }];
	lines.push({ label: "Session", value: action.session });
	const question = action.askId ?? (action.kind === "ask-answer" ? action.ref : null);
	const review = action.reviewId ?? (action.kind.startsWith("plan") ? action.ref : null);
	if (question) lines.push({ label: "Question", value: question });
	if (review) lines.push({ label: "Plan review", value: review });
	if (action.choice) lines.push({ label: "Choice", value: CHOICES[action.choice] ?? action.choice });
	if (action.role) lines.push({ label: "Model role", value: action.role });
	if (action.answers !== undefined && action.answers !== null)
		lines.push({ label: "Answers", value: JSON.stringify(action.answers, null, 2), block: true });
	return lines;
}

export const NO_ACTION =
	"The hub did not send everything this would do, so it can't be released from here. Update the hub, or discard it.";

export const MAYBE_SENT = "This may already have been sent. Mark it as sent, or send it again.";
export const CANT_TELL = "We can't tell if it was sent; choose below.";
export const NOT_UNCERTAIN = "That message is not waiting on a decision about a send. The list has been reloaded.";
export const SEND_AGAIN_WARNING =
	"The session may receive this twice. Send it again only if you know the first one did not arrive.";

export const NOT_WHAT_YOU_READ =
	"This is not what you read, so nothing was sent. The list has been reloaded; read it again.";
export const BEING_DEALT_WITH = "That message is being dealt with. Wait a moment, then look again.";
export const NOT_ACCEPTED = "The session did not take it. It is still held, so you can try again.";
export const EXPIRED = "That held message has expired or is gone. Nothing was sent.";

/** What the owner is told when a release or discard did not go through, and whether the list needs reloading. */
export function heldFailure(error: unknown): { text: string; reload: boolean } {
	if (!(error instanceof HubError))
		return { text: error instanceof Error ? error.message : String(error), reload: false };
	switch (error.code) {
		case "text_changed":
			return { text: NOT_WHAT_YOU_READ, reload: true };
		case "uncertain":
			// 502: this release's outcome is unknown, and the row comes back as uncertain. 409: a plain release of one that already is.
			return { text: error.status === 502 ? CANT_TELL : error.message || MAYBE_SENT, reload: true };
		case "approval_sent":
			return { text: error.message, reload: true };
		case "not_uncertain":
			return { text: NOT_UNCERTAIN, reload: true };
		case "busy":
			return { text: BEING_DEALT_WITH, reload: true };
		case "decided":
			return { text: `${error.message} The list has been reloaded.`, reload: true };
		case "changed":
			return { text: error.message, reload: true };
		case "not_accepted":
			// 502 leaves the row held; a 409 with this code still means the row moved on.
			return {
				text: error.reason ? `${NOT_ACCEPTED} (${error.reason})` : NOT_ACCEPTED,
				reload: error.status === 409,
			};
	}
	// Any other refusal means the row is not what the page thought: read it again.
	if (error.status === 409) return { text: error.message, reload: true };
	// The session itself is gone (404 `gone`, or an older hub's plain "not found"); a 404 with the hub's sentence is the held row.
	if (error.status === 404) {
		return error.code === "gone" || error.message === "not found"
			? { text: SESSION_GONE, reload: false }
			: { text: EXPIRED, reload: true };
	}
	return { text: error.message, reload: false };
}

export const SESSION_GONE =
	"That session is not open any more, so nothing was sent. Discard this message, or ask the person to send it again.";

export const NOTHING_HELD = "Nothing is waiting for you";

/** "Kept until 3 Dec" style line for the retention. */
export function heldKeptLine(days: number): string {
	return `Held text is deleted after ${days} ${days === 1 ? "day" : "days"}, whether you read it or not.`;
}

export function ownHeldNote(owner: string): string {
	return `${upperFirst(owner)} reads these before they go to the session. You don't see the text again here; only whether it was sent.`;
}

/**
 * Step-up confirmation for hub writes. A write the hub wants approved answers 428 with a plain summary; the owner
 * gets a 6-digit code on their phone (or reads it on the hub host with `serve.py --confirm <id>`); the same request
 * is sent again with `stepUpId` and `code` (and `typed` when the summary asks for it).
 *
 * `hubPostStepUp` is the one call to use for any hub POST that can need a code. It opens the dialog (`StepUpDialog`,
 * mounted once in the shell) through the small store below and resolves with the hub's answer, or rejects with
 * `StepUpCancelledError` when the person closes the dialog.
 */
import { HubError, hubPost, type StepUpChallenge, StepUpRequiredError } from "./hub";

/** The person closed the step-up dialog without confirming. Callers treat it as "never mind", not as a failure. */
export class StepUpCancelledError extends Error {
	constructor() {
		super("Cancelled.");
		this.name = "StepUpCancelledError";
	}
}

/** Why the code can no longer be tried: it ran out, it was locked after wrong tries, or the hourly limit is used up. */
export type StepUpEnd = "expired" | "locked" | "limit";

export interface StepUpSession {
	challenge: StepUpChallenge;
	/** When the code stops working, in this browser's clock. */
	expiresAt: number;
	busy: boolean;
	/** The last refusal, in the hub's words; the dialog shows it next to the code field. */
	error: string | null;
	/** Set when typing another code cannot help; the dialog offers Start again (or only Close for `limit`). */
	end: StepUpEnd | null;
	/** Bumped on every refusal so the dialog can clear the field and refocus it. */
	attempt: number;
}

interface Active {
	session: StepUpSession;
	/** Sends the original request again with the code. */
	confirm: (code: string, typed: string | null) => Promise<unknown>;
	/** Sends the original request again without a code, which opens a fresh challenge. */
	restart: () => Promise<unknown>;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
}

let active: Active | null = null;
/** A second step-up asked while the dialog is open waits its turn. */
let queue: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

function publish(next: Active | null): void {
	active = next;
	for (const listener of listeners) listener();
}

function update(patch: Partial<StepUpSession>): void {
	if (active) publish({ ...active, session: { ...active.session, ...patch } });
}

export function subscribeStepUp(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function getStepUpSession(): StepUpSession | null {
	return active?.session ?? null;
}

const EXPIRED_TEXT = "That code has expired. Start again to get a new one.";

/** A challenge that waited in the queue past its deadline is shown as expired straight away. */
function sessionFor(challenge: StepUpChallenge): StepUpSession {
	const expired = Date.now() >= challenge.expiresAt;
	return {
		challenge,
		expiresAt: challenge.expiresAt,
		busy: false,
		error: expired ? EXPIRED_TEXT : null,
		end: expired ? "expired" : null,
		attempt: 0,
	};
}

/**
 * What a settled request leaves behind. The deadline is checked again here, because the countdown cannot end a
 * session while a request is in flight: a code that ran out meanwhile is an expired one, whatever the answer was.
 */
function settled(current: Active, end: StepUpEnd | null, message: string): Partial<StepUpSession> {
	const lapsed = end === null && Date.now() >= current.session.expiresAt;
	return {
		busy: false,
		end: lapsed ? "expired" : end,
		error: lapsed ? EXPIRED_TEXT : message,
		attempt: current.session.attempt + 1,
	};
}

/**
 * How the hub's refusal of a code reads, from its machine-readable `reason` (the text is the hub's, for display):
 * - `wrong_code` stays open (`tries_left` is in the text), `locked`, `expired` and `rate_limited` end the code;
 * - `missing_code`, `code_used` (the app's code was spent on another change: wait for the next one), the unspecific `refused`, a refusal with no reason, and errors that are not the hub's (network)
 *   stay open;
 * - every other named refusal (`stale_version`, `extra_keys`, the protected-change refusals, `unknown_person`, ...) is
 *   about the request, not the code, so no code can help: `fatal` closes the dialog and rejects the caller with it.
 */
export function classifyRefusal(error: unknown): { end: StepUpEnd | null; message: string; fatal: boolean } {
	if (!(error instanceof HubError)) {
		const text = error instanceof Error ? error.message : String(error);
		return { end: null, message: `Could not reach the hub: ${text}. Try again.`, fatal: false };
	}
	const message = error.message;
	switch (error.reason) {
		case "wrong_code":
			return { end: error.details.tries_left === 0 ? "locked" : null, message, fatal: false };
		case "locked":
			return { end: "locked", message, fatal: false };
		case "expired":
			return { end: "expired", message, fatal: false };
		case "rate_limited":
			return { end: "limit", message, fatal: false };
		case "missing_code":
		case "code_used": // right, but already spent on another change: the challenge stays, wait for the next code
		case "refused": // the hub's unspecific refusal: show the text, keep the dialog
		case null:
			return { end: null, message, fatal: false };
		default:
			// Any other named refusal is about the request itself (stale form, a protected save or subject change the hub
			// will not make, a person who is gone): the code was fine, so no code can help. Settle and reject it.
			return { end: null, message, fatal: true };
	}
}

function present<T>(first: StepUpChallenge, confirm: Active["confirm"], restart: Active["restart"]): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	publish({ session: sessionFor(first), confirm, restart, resolve: resolve as Active["resolve"], reject });
	return promise;
}

/** Send the code the person typed. Wrong, expired, locked and rate-limited answers stay in the dialog. */
export async function submitStepUp(code: string, typed: string | null): Promise<void> {
	const current = active;
	if (!current || current.session.busy || current.session.end) return;
	update({ busy: true, error: null });
	try {
		const value = await current.confirm(code.trim(), current.session.challenge.typed ? typed : null);
		if (active?.resolve !== current.resolve) return;
		publish(null);
		current.resolve(value);
	} catch (error) {
		if (active?.resolve !== current.resolve) return;
		if (error instanceof StepUpRequiredError) {
			publish({ ...current, session: sessionFor(error.challenge) });
			return;
		}
		const { end, message, fatal } = classifyRefusal(error);
		if (fatal) {
			publish(null);
			current.reject(error);
			return;
		}
		update(settled(current, end, message));
	}
}

/** After an end state: ask the hub again and show the new challenge. */
export async function restartStepUp(): Promise<void> {
	const current = active;
	if (!current || current.session.busy || current.session.end === "limit") return;
	update({ busy: true, error: null });
	try {
		const value = await current.restart();
		// No code was needed this time: the write went through.
		if (active?.resolve !== current.resolve) return;
		publish(null);
		current.resolve(value);
	} catch (error) {
		if (active?.resolve !== current.resolve) return;
		if (error instanceof StepUpRequiredError) {
			publish({ ...current, session: sessionFor(error.challenge) });
			return;
		}
		const { end, message, fatal } = classifyRefusal(error);
		if (fatal) {
			publish(null);
			current.reject(error);
			return;
		}
		update(settled(current, end ?? current.session.end, message));
	}
}

/**
 * The countdown reached zero in this browser: stop accepting the code and offer Start again. While a request is in
 * flight this waits; the answer settles the session (see `settled`) and the countdown keeps checking meanwhile.
 */
export function expireStepUp(): void {
	if (!active || active.session.end || active.session.busy) return;
	if (Date.now() < active.session.expiresAt) return;
	update({ end: "expired", error: EXPIRED_TEXT });
}

export function cancelStepUp(): void {
	const current = active;
	if (!current || current.session.busy) return;
	publish(null);
	current.reject(new StepUpCancelledError());
}

/**
 * POST to the hub; when it answers 428, ask for the code in the step-up dialog and send the same body again.
 * Rejects with `StepUpCancelledError` when the dialog is closed.
 */
export async function hubPostStepUp<T>(name: string, body: Record<string, unknown>, machine?: string): Promise<T> {
	const send = (extra: Record<string, unknown>) => hubPost<T>(name, { ...body, ...extra }, machine);
	let challenge: StepUpChallenge;
	try {
		return await send({});
	} catch (error) {
		if (!(error instanceof StepUpRequiredError)) throw error;
		challenge = error.challenge;
	}
	const turn = queue.then(() => {
		let current = challenge;
		return present<T>(
			current,
			(code, typed) => {
				current = getStepUpSession()?.challenge ?? current;
				return send({ stepUpId: current.id, code, ...(typed !== null ? { typed } : {}) });
			},
			() => send({}),
		);
	});
	queue = turn.catch(() => undefined);
	return turn;
}

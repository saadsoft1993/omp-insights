/**
 * The owner's authenticator app for step-up codes (`/api/hub/authenticator`). The status read answers 404 on a hub
 * that has no such card (or for anyone but the owner); `start` and `remove` go through the step-up dialog.
 */
import { HubError, hubFetch, hubPost } from "./hub";
import { hubPostStepUp } from "./stepup";

export interface AuthenticatorStatus {
	enrolled: boolean;
	enrolledAt: number | null;
	lastChange: { at: number; kind: string } | null;
	lockedLast24h: number;
	appLockedUntil: number | null;
	/** False when the hub has switched step-up codes off. Absent on older hubs, which means true. */
	stepUp?: boolean;
}

/** A secret waiting for its first code. Never stored beyond the component that asked for it. */
export interface AuthenticatorEnrollment {
	uri: string;
	secret: string;
}

/**
 * The confirm was refused in a way the person can read: `wrong_code` (`triesLeft` more tries), `locked` (the fifth
 * wrong try: the pending secret is gone) or `no_pending` (nothing to confirm; setup must start again).
 */
export class ConfirmRefusedError extends HubError {
	triesLeft: number | null;

	constructor(cause: HubError) {
		super(cause.status, cause.endpoint, cause.message, cause.code, cause.reason);
		this.details = cause.details;
		this.triesLeft = typeof cause.details.tries_left === "number" ? cause.details.tries_left : null;
	}

	/** Typing another code cannot help: the setup has to start again. */
	get restart(): boolean {
		return this.reason === "locked" || this.reason === "no_pending";
	}
}

export function getAuthenticator(signal?: AbortSignal): Promise<AuthenticatorStatus> {
	return hubFetch("authenticator", { signal });
}

export function startAuthenticator(): Promise<AuthenticatorEnrollment> {
	return hubPostStepUp("authenticator/start", {});
}

export async function confirmAuthenticator(code: string): Promise<{ enrolled: boolean; kind?: string }> {
	try {
		return await hubPost("authenticator/confirm", { code });
	} catch (error) {
		if (error instanceof HubError && ["wrong_code", "locked", "no_pending"].includes(error.reason ?? ""))
			throw new ConfirmRefusedError(error);
		throw error;
	}
}

export function removeAuthenticator(): Promise<unknown> {
	return hubPostStepUp("authenticator/remove", {});
}

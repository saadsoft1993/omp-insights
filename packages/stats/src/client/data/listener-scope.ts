import { useFleet, type FleetMachine } from "../app/machine";
import { useListenerScope } from "./listener-store";

export { listenerScopeOf, type ListenerScope, useListenerScope } from "./listener-store";
import type { AskField } from "./session-ask";

/** Said in place of a form or control the Cloudflare path may not offer: answers that unblock a session work there, instructions do not. */
export const TAILNET_NOTE = "Answer this from the tailnet.";

/** Whether the session runs on another machine than the hub this page talks to (its answers would be `/m/<machine>/` POSTs). */
export function isRemoteSession(session: { machine?: string }, fleet: FleetMachine[] | null): boolean {
	if (!fleet || !session.machine) return false;
	const self = fleet.find(machine => machine.self);
	return self !== undefined && session.machine !== self.id;
}

/** True on the Cloudflare listener for a session on another machine: nothing can be sent to it from here. */
export function useCfRemote(session: { machine?: string }): boolean {
	const scope = useListenerScope();
	const fleet = useFleet();
	return scope === "cf" && isRemoteSession(session, fleet);
}

/**
 * The fields of a question as the Cloudflare path can answer them: choices stay (without their free-text "other"), free-text
 * fields go. `blocked` when a dropped field is required, so no answer could be complete: the form gives way to the note.
 */
export function cfAskFields(fields: AskField[]): { fields: AskField[]; blocked: boolean } {
	const kept: AskField[] = [];
	let blocked = false;
	for (const field of fields) {
		if (field.type === "text" || field.type === "textarea") {
			if (field.required) blocked = true;
			continue;
		}
		kept.push(field.allowOther ? { ...field, allowOther: false } : field);
	}
	return { fields: kept, blocked };
}

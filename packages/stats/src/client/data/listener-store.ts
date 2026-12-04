import { useSyncExternalStore } from "react";

/**
 * Which hub listener this page came through (`me.listenerScope`): the tailnet, a local port, or Cloudflare. The one place
 * that sets it is `getMe` (the `/me` read the identity already polls); everything else only reads it, so `/me` has one
 * polling owner. An older hub names none: null, and the page behaves as before.
 */
export type ListenerScope = "tailnet" | "local" | "cf";

const SCOPES: readonly string[] = ["tailnet", "local", "cf"];

export function listenerScopeOf(me: unknown): ListenerScope | null {
	const scope = typeof me === "object" && me !== null ? (me as { listenerScope?: unknown }).listenerScope : undefined;
	return typeof scope === "string" && SCOPES.includes(scope) ? (scope as ListenerScope) : null;
}

let current: ListenerScope | null = null;
const listeners = new Set<() => void>();

export function setListenerScope(scope: ListenerScope | null): void {
	if (scope === current) return;
	current = scope;
	for (const listener of listeners) listener();
}

export function getListenerScope(): ListenerScope | null {
	return current;
}

export function resetListenerScopeForTests(): void {
	setListenerScope(null);
}

export function useListenerScope(): ListenerScope | null {
	return useSyncExternalStore(
		listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
	);
}

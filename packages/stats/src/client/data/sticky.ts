import { useEffect, useReducer, useRef } from "react";

/** How long a row stays pinned after it stops needing the owner. */
export const STICKY_PIN_MS = 6000;

/**
 * A pin that outlives its reason by {@link STICKY_PIN_MS}: a question answered in the terminal stops pinning its row
 * six seconds later, not at once, so the row does not jump the moment the answer lands. Returns the predicate for
 * `Table`'s `pinned`. A row that leaves the list is forgotten.
 */
export function useStickyPins<T>(
	rows: readonly T[],
	key: (row: T) => string,
	needs: (row: T) => boolean,
	holdMs: number = STICKY_PIN_MS,
	clock: () => number = Date.now,
): (row: T) => boolean {
	/** key → the moment the row stopped needing the owner; null while it needs. */
	const lost = useRef(new Map<string, number | null>());
	const [, tick] = useReducer((n: number) => n + 1, 0);
	const now = clock();
	const held = lost.current;
	const present = new Set<string>();
	let nextExpiry = Number.POSITIVE_INFINITY;
	for (const row of rows) {
		const k = key(row);
		present.add(k);
		if (needs(row)) {
			held.set(k, null);
			continue;
		}
		const since = held.get(k);
		if (since === undefined) continue;
		if (since === null) held.set(k, now);
		const stopped = held.get(k) ?? now;
		if (now - stopped >= holdMs) held.delete(k);
		else nextExpiry = Math.min(nextExpiry, stopped + holdMs);
	}
	for (const k of held.keys()) if (!present.has(k)) held.delete(k);
	useEffect(() => {
		if (!Number.isFinite(nextExpiry)) return;
		const timer = setTimeout(tick, Math.max(0, nextExpiry - clock()) + 20);
		return () => clearTimeout(timer);
	}, [nextExpiry, clock]);
	return row => needs(row) || held.has(key(row));
}

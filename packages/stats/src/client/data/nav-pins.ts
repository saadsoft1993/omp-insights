import { useCallback, useMemo, useRef, useState } from "react";
import { ApiError } from "../api";
import { type DashboardSection, parsePinned } from "../app/nav";
import { hubFetch, hubPost } from "./hub";
import { useQuery } from "./query";

export const PIN_SAVE_FAILED = "Couldn't save your pins. Try again.";

/** `{ pinned: null }` when this hub keeps no preferences (404: a node, an older hub, no people list). */
export async function getPinnedPages(signal?: AbortSignal): Promise<{ pinned: string[] | null }> {
	try {
		return await hubFetch<{ pinned: string[] }>("me/prefs", { signal });
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return { pinned: null };
		throw error;
	}
}

export function savePinnedPages(pinned: readonly DashboardSection[]): Promise<{ pinned: string[] }> {
	return hubPost("me/prefs", { pinned: [...pinned] });
}

export interface PinnedPages {
	pinned: DashboardSection[];
	/** The hub keeps pins for this browser (false while loading, on a node, or an older hub: pin buttons are hidden). */
	available: boolean;
	/** The saved list has been answered (or none is asked for): safe to act on `pinned`. */
	ready: boolean;
	/** A save is queued or in flight. */
	saving: boolean;
	error: string | null;
	toggle: (section: DashboardSection) => void;
}

export function usePinnedPages(enabled: boolean): PinnedPages {
	const query = useQuery(["hub-prefs"], ({ signal }) => getPinnedPages(signal), {
		enabled,
		scope: "local",
		countsAsPagePolling: false,
	});
	const [override, setOverride] = useState<DashboardSection[] | null>(null);
	const [saving, setSaving] = useState(false);
	const inFlight = useRef(0);
	const [error, setError] = useState<string | null>(null);
	const pinned = useMemo(() => override ?? parsePinned(query.data?.pinned), [override, query.data]);
	const available = enabled && Array.isArray(query.data?.pinned);
	const ready = !enabled || !query.loading;
	const latest = useRef<DashboardSection[]>(pinned);
	const confirmed = useRef<DashboardSection[] | null>(null);
	const chain = useRef<Promise<void>>(Promise.resolve());
	if (override === null) latest.current = pinned;
	const refetch = query.refetch;
	const toggle = useCallback(
		(section: DashboardSection) => {
			const next = latest.current.includes(section)
				? latest.current.filter(id => id !== section)
				: [...latest.current, section];
			latest.current = next;
			setOverride(next);
			setError(null);
			inFlight.current += 1;
			setSaving(true);
			chain.current = chain.current
				.then(() => savePinnedPages(next))
				.then(
					saved => {
						confirmed.current = parsePinned(saved.pinned);
						if (latest.current === next) setOverride(confirmed.current);
						setSaving(--inFlight.current > 0);
					},
					() => {
						setSaving(--inFlight.current > 0);
						if (latest.current !== next) return; // a newer save carries the whole list
						const back = confirmed.current;
						latest.current = back ?? latest.current;
						setOverride(back);
						setError(PIN_SAVE_FAILED);
						refetch();
					},
				);
		},
		[refetch],
	);
	return { pinned, available, ready, saving, error, toggle };
}

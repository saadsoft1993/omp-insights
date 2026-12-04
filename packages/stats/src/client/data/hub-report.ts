import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { getHubReport, getHubReports } from "./hub";
import { type QueryResult, useQuery } from "./query";
import { forgetSavedReport, readSavedReport, type SavedReport, saveReport } from "./saved-reports";

const generations = new WeakMap<object, number>();
let nextGeneration = 1;
/** A token that changes whenever a report is fetched anew: parts keyed by it never mix with another generation. */
export function reportGeneration(data: object): number {
	let g = generations.get(data);
	if (g === undefined) {
		g = nextGeneration++;
		generations.set(data, g);
	}
	return g;
}

/**
 * A hub report with the last saved copy shown until the latest one arrives, and refetched when the hub's file
 * changes. `savedAt` is set only while the shown data is the saved copy; `savedFailed` says the latest could
 * not be loaded.
 */
export function useHubReport<T>(
	id: "delivery" | "aws" | "sms",
	active: boolean,
): QueryResult<T> & { savedAt: number | null; savedFailed: boolean } {
	const query = useQuery<T>(["hub-report", id], ({ signal }) => getHubReport<T>(id, signal), {
		enabled: active,
		scope: "local",
		live: false,
	});
	const listing = useQuery(["hub-reports"], ({ signal }) => getHubReports(signal), {
		enabled: active,
		scope: "local",
		live: false,
		pollMs: 60000,
	});
	const stamp = listing.data?.reports.find(r => r.id === id)?.mtime ?? null;
	const stampRef = useRef(stamp);
	stampRef.current = stamp;
	const [saved, setSaved] = useState<SavedReport | null>(null);
	const [refused, setRefused] = useState(false);
	const refusedRef = useRef(false);
	refusedRef.current = refused;
	const noData = query.data === null;

	useEffect(() => {
		if (!active || !noData || refused) return;
		let gone = false;
		readSavedReport(id).then(value => {
			if (!gone && value && !refusedRef.current) setSaved(value);
		});
		return () => {
			gone = true;
		};
	}, [id, active, noData, refused]);

	useEffect(() => {
		if (query.data === null) return;
		setRefused(false);
		setSaved(null);
		if (stampRef.current !== null) saveReport(id, query.data, stampRef.current);
	}, [id, query.data]);
	// Data that arrived before the listing did: the identity check keeps this from saving anything twice.
	const firstStamp = stamp !== null;
	useEffect(() => {
		if (firstStamp && query.data !== null && stampRef.current !== null) saveReport(id, query.data, stampRef.current);
	}, [id, firstStamp, query.data]);

	const previousStamp = useRef<number | null>(null);
	useEffect(() => {
		if (stamp === null) return;
		if (previousStamp.current !== null && stamp !== previousStamp.current) query.refetch();
		previousStamp.current = stamp;
	}, [stamp, query.refetch]);

	useEffect(() => {
		if (query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)) {
			refusedRef.current = true;
			setRefused(true);
			forgetSavedReport(id);
			setSaved(null);
		}
	}, [id, query.error]);

	if (query.data !== null || saved === null || refused) return { ...query, savedAt: null, savedFailed: false };
	return {
		...query,
		data: saved.data as T,
		loading: false,
		savedAt: saved.savedAt,
		savedFailed: query.error !== null,
	};
}

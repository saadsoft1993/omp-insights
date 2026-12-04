/**
 * A stream that opens with `?crew=refs` gets each crew run's summary once: member rows keep `crew.summaryRef` and the
 * summaries sit in a top-level `crewSummaries` map. This puts them back, so the rows are exactly what
 * `GET /api/hub/sessions` answers and nothing below the stream layer sees the difference. A frame without
 * `crewSummaries` (an older hub, or a stream that did not ask) passes through untouched.
 */

type Row = Record<string, unknown> & { crew?: Record<string, unknown> | null };

/** The rows as the plain GET has them, or `null` when a row names a summary the frame did not carry. */
export function expandCrewSummaries(frame: unknown): unknown | null {
	if (!frame || typeof frame !== "object") return frame;
	const view = frame as { sessions?: unknown; crewSummaries?: unknown } & Record<string, unknown>;
	if (!("crewSummaries" in view)) return frame;
	const summaries = view.crewSummaries;
	if (!summaries || typeof summaries !== "object" || !Array.isArray(view.sessions)) return null;
	const rows: unknown[] = [];
	for (const row of view.sessions as Row[]) {
		const crew = row?.crew;
		if (crew && typeof crew === "object" && "summaryRef" in crew) {
			const ref = crew.summaryRef;
			if (typeof ref !== "string" || !Object.hasOwn(summaries, ref)) return null;
			const { summaryRef: _ref, ...rest } = crew;
			rows.push({ ...row, crew: { ...rest, summary: (summaries as Record<string, unknown>)[ref] } });
		} else rows.push(row);
	}
	const { crewSummaries: _summaries, ...rest } = view;
	return { ...rest, sessions: rows };
}

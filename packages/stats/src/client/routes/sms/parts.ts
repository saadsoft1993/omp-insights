import { ApiError } from "../../api";
import { getHubReportPart } from "../../data/hub";

/**
 * One on-demand part of the SMS report, for the generation the page's main report names.
 *
 * The hub keeps only the newest published generations, so a page left open across a sync can ask for
 * one that is gone (404). The part is then not available to this report: the main report is refreshed
 * through its own query (`refreshReport`) and the original error is returned to this query. If the
 * refresh brings a new generation, the page keys fresh part queries to it, so a part is only ever
 * shown under the report that named it. "Try again" repeats the refresh.
 */
export async function getSmsPart<T>(
	part: string,
	signal: AbortSignal,
	generation: string | undefined,
	refreshReport: () => void,
): Promise<T> {
	try {
		return await getHubReportPart<T>("sms", part, signal, generation);
	} catch (error) {
		if (generation && error instanceof ApiError && error.status === 404) refreshReport();
		throw error;
	}
}

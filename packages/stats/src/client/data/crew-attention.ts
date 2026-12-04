/** Crew runs that need the owner on the Sessions page (pure, so it is tested without a DOM). */
import type { HubCrewAttentionRun, HubSession } from "./hub";
import { MAX_CREW_ANSWER_CHARS } from "./session-ask";

/** The hub's run list, keyed by machine and run; a run a machine shares with no supervisor row is listed here. */
function runKey(machine: string | undefined, run: string): string {
	return `${machine ?? "local"}:${run}`;
}

/**
 * One pinned row per run that needs the owner while no supervisor session of it is listed (`supervisorLive` false: it
 * died or was never started). The hub's list is read as it is: an absent or malformed list means an older hub, so no rows.
 */
export function attentionRows(
	sessions: readonly HubSession[],
	runs: readonly HubCrewAttentionRun[] | undefined,
): HubSession[] {
	if (!Array.isArray(runs)) return [];
	const listed = new Set<string>();
	for (const s of sessions) if (s.crew?.role === "supervisor") listed.add(runKey(s.machine, s.crew.run));
	const out: HubSession[] = [];
	for (const r of runs) {
		if (!r || typeof r.run !== "string") continue;
		const decisions = r.decisions ?? [];
		const alerts = r.alerts ?? [];
		const trouble = r.trouble ?? [];
		if (decisions.length + alerts.length + trouble.length === 0) continue;
		// A listed supervisor row carries the same decisions, alerts and trouble in its own summary and is pinned itself.
		if (listed.has(runKey(r.machine, r.run))) continue;
		out.push({
			instanceId: `attention:${r.run}`,
			sessionName: `${r.run}: supervisor not running`,
			machine: r.machine,
			attentionOnly: true,
			crew: {
				run: r.run,
				project: r.project ?? "",
				role: "supervisor",
				name: "supervisor",
				title: "Supervisor",
				duty: "",
				kind: "ship",
				state: "down",
				repo: null,
				branch: null,
				mr: null,
				status: null,
				summary: {
					supervisorSessionId: r.supervisorSessionId ?? null,
					lanes: [],
					queued: [],
					decisions,
					alerts,
					trouble,
					lastWork: r.lastWork ?? null,
				},
			},
		});
	}
	return out;
}

/** The key the typed answer is kept under: it outlives the 5-second refetch of the rows. */
export function answerKey(machine: string | undefined, run: string, key: string): string {
	return `${machine ?? "local"}/${run}/${key}`;
}

/** The reason while nothing is typed yet: the disabled button says it, the page does not repeat it. */
export const EMPTY_ANSWER = "Type an answer.";

/** Why an answer can't be sent right now, or null. `locked` is the machine's own reason when it is unreachable. */
export function answerProblem(
	row: Pick<HubSession, "sessionId" | "control" | "attentionOnly">,
	text: string,
	locked: string | null,
): string | null {
	if (row.attentionOnly || !row.sessionId)
		return "No supervisor session is running for this run, so nobody can take an answer. Start it again first.";
	if (row.control === false) return "This session was started without remote control. Answer it in its terminal.";
	if (locked) return locked;
	if (text.trim() === "") return EMPTY_ANSWER;
	if (text.length > MAX_CREW_ANSWER_CHARS)
		return `An answer can be at most ${MAX_CREW_ANSWER_CHARS} characters (an emoji counts as 2).`;
	return null;
}

/** Every `answerKey` the rows still list as an open decision. */
export function openDecisionKeys(sessions: readonly HubSession[]): Set<string> {
	const keys = new Set<string>();
	for (const s of sessions) {
		const crew = s.crew;
		if (crew?.role !== "supervisor") continue;
		for (const d of crew.summary.decisions ?? []) keys.add(answerKey(s.machine, crew.run, d.key));
	}
	return keys;
}

/** Drops what was typed or sent for decisions that are no longer open (the supervisor recorded the answer). */
export function pruneAnswers<T>(state: Record<string, T>, open: ReadonlySet<string>): Record<string, T> {
	const stale = Object.keys(state).filter(k => !open.has(k));
	if (stale.length === 0) return state;
	const next = { ...state };
	for (const k of stale) delete next[k];
	return next;
}

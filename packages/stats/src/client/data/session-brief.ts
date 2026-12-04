/** What a session is doing, read from its transcript by the machine's stats server and passed on by the hub. */
import { ApiError } from "../api";
import { hubFetch, type HubSession } from "./hub";
import { terminalWaiting } from "./plan-review";

export type BriefTaskStatus = "pending" | "in_progress" | "completed" | "abandoned" | "blocked";

export interface BriefText {
	text: string;
	at: number;
	truncated: boolean;
}

export interface BriefStep {
	tool: string;
	intent: string | null;
	at: number;
	done: boolean;
}

export interface BriefTask {
	content: string;
	status: BriefTaskStatus;
	blocker: string | null;
}

export interface BriefPhase {
	name: string;
	tasks: BriefTask[];
}

export interface SessionBrief {
	v: 1;
	updatedAt: number | null;
	turn: "working" | "ended" | "unknown";
	now: { tool: string; intent: string | null; since: number } | null;
	recent: BriefStep[];
	lastMessage: BriefText | null;
	todo: { at: number; phases: BriefPhase[] } | null;
	openAsk: { askId: string; intent: string | null; lead: BriefText | null } | null;
	partial: boolean;
}

export type HubBrief = { available: false; reason: string } | ({ available: true } & SessionBrief);

const STATUSES: readonly string[] = ["pending", "in_progress", "completed", "abandoned", "blocked"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function text(v: unknown): BriefText | null {
	if (!isObj(v)) return null;
	const t = str(v.text);
	const at = num(v.at);
	if (t === null || at === null) return null;
	return { text: t, at, truncated: v.truncated === true };
}

export function parseBrief(raw: unknown): HubBrief | null {
	if (!isObj(raw)) return null;
	if (raw.available === false) return { available: false, reason: str(raw.reason) ?? "unknown" };
	if (raw.available !== true) return null;
	const now =
		isObj(raw.now) && str(raw.now.tool) !== null && num(raw.now.since) !== null
			? { tool: raw.now.tool as string, intent: str(raw.now.intent), since: raw.now.since as number }
			: null;
	const recent: BriefStep[] = [];
	for (const item of Array.isArray(raw.recent) ? raw.recent : []) {
		if (!isObj(item) || str(item.tool) === null || num(item.at) === null) continue;
		recent.push({
			tool: item.tool as string,
			intent: str(item.intent),
			at: item.at as number,
			done: item.done === true,
		});
	}
	let todo: SessionBrief["todo"] = null;
	if (isObj(raw.todo) && Array.isArray(raw.todo.phases)) {
		const phases: BriefPhase[] = [];
		for (const p of raw.todo.phases) {
			if (!isObj(p) || str(p.name) === null || !Array.isArray(p.tasks)) continue;
			const tasks: BriefTask[] = [];
			for (const t of p.tasks) {
				if (!isObj(t) || str(t.content) === null) continue;
				tasks.push({
					content: t.content as string,
					status: (STATUSES.includes(String(t.status)) ? t.status : "pending") as BriefTaskStatus,
					blocker: str(t.blocker),
				});
			}
			phases.push({ name: p.name as string, tasks });
		}
		todo = { at: num(raw.todo.at) ?? 0, phases };
	}
	let openAsk: SessionBrief["openAsk"] = null;
	if (isObj(raw.openAsk) && str(raw.openAsk.askId)) {
		openAsk = { askId: raw.openAsk.askId as string, intent: str(raw.openAsk.intent), lead: text(raw.openAsk.lead) };
	}
	const turn = raw.turn === "working" || raw.turn === "ended" ? raw.turn : "unknown";
	return {
		available: true,
		v: 1,
		updatedAt: num(raw.updatedAt),
		turn,
		now,
		recent,
		lastMessage: text(raw.lastMessage),
		todo,
		openAsk,
		partial: raw.partial === true,
	};
}

export async function getSessionBrief(
	sessionId: string,
	machine: string | undefined,
	signal?: AbortSignal,
): Promise<HubBrief> {
	const raw = await hubFetch<unknown>(`sessions/${encodeURIComponent(sessionId)}/brief`, { signal }, machine);
	const brief = parseBrief(raw);
	if (!brief) throw new Error("The hub sent a summary this page cannot read.");
	return brief;
}

/** The hub refused this person the transcript text (their grants do not include watching). */
export function isForbidden(error: unknown): boolean {
	return error instanceof ApiError && error.status === 403;
}

/** The headline and the agent's message before it asked, only when the brief's open ask is this very question. */
export function askContext(
	brief: HubBrief | null,
	askId: string,
): { headline: string | null; lead: BriefText | null } | null {
	if (!brief?.available || brief.openAsk?.askId !== askId) return null;
	return { headline: brief.openAsk.intent, lead: brief.openAsk.lead };
}

export function blockedTasks(brief: HubBrief | null): { phase: string; content: string; blocker: string | null }[] {
	if (!brief?.available || !brief.todo) return [];
	return brief.todo.phases.flatMap(p =>
		p.tasks.filter(t => t.status === "blocked").map(t => ({ phase: p.name, content: t.content, blocker: t.blocker })),
	);
}

export function currentPhase(
	brief: HubBrief | null,
): { name: string; done: number; total: number; tasks: BriefTask[] } | null {
	if (!brief?.available || !brief.todo || brief.todo.phases.length === 0) return null;
	const phases = brief.todo.phases;
	const phase =
		phases.find(p => p.tasks.some(t => t.status === "in_progress" || t.status === "pending")) ??
		phases[phases.length - 1];
	if (!phase) return null;
	return {
		name: phase.name,
		done: phase.tasks.filter(t => t.status === "completed").length,
		total: phase.tasks.length,
		tasks: phase.tasks,
	};
}

export interface Standing {
	tone: "accent" | "ok" | "neutral" | "bad";
	headline: string;
	detail: string | null;
	since: number | null;
	blocking: boolean;
}

export function standing(s: HubSession, brief: HubBrief | null, down: boolean): Standing {
	const b = brief?.available ? brief : null;
	if (down)
		return {
			tone: "bad",
			headline: "Machine unreachable: last known state",
			detail: null,
			since: null,
			blocking: false,
		};
	if (s.planReview)
		return {
			tone: "accent",
			headline: "Waiting for you to approve a plan",
			detail: s.planReview.title,
			since: null,
			blocking: true,
		};
	if (s.inputRequired)
		return {
			tone: "accent",
			headline: "Waiting for your answer",
			detail: b?.openAsk?.intent ?? null,
			since: null,
			blocking: true,
		};
	const waiting = terminalWaiting(s);
	if (waiting)
		return {
			tone: "accent",
			headline: "Waiting at a terminal prompt",
			detail: waiting.line,
			since: null,
			blocking: true,
		};
	if (s.busy === true || (s.agentsRunning ?? 0) > 0)
		return {
			tone: "ok",
			headline: "Working: it does not need you",
			detail: b?.now ? (b.now.intent ?? b.now.tool) : null,
			since: b?.now?.since ?? null,
			blocking: false,
		};
	if (s.busy === false || b?.turn === "ended")
		return {
			tone: "neutral",
			headline: "Finished its turn: idle until you send a message",
			detail: "Its latest message is below.",
			since: null,
			blocking: false,
		};
	return { tone: "neutral", headline: "State not known yet", detail: null, since: null, blocking: false };
}

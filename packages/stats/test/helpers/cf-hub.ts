/**
 * A hub stub for the Cloudflare path: it answers what the Sessions, Inbox and Summary pages ask for, records every request
 * as "METHOD path", and (when `allowed` is given) answers 403 to any hub route outside that set, as the hub's CfHandler does.
 */
import { vi } from "bun:test";

export const NOW = 1_796_000_000_000;

export const FLEET = [
	{
		id: "server",
		name: "Ada Server",
		self: true,
		ok: true,
		latencyMs: 1,
		version: null,
		lastOkAt: NOW,
		dashboardUrl: null,
	},
	{
		id: "macbook",
		name: "Ada MacBook",
		self: false,
		ok: true,
		latencyMs: 20,
		version: null,
		lastOkAt: NOW,
		dashboardUrl: null,
	},
];

export const CAPS = {
	askAnswer: true,
	sessionMessage: true,
	planNotes: true,
	sessionGoal: true,
	sessionInstructions: true,
	liveCost: true,
	sessionBrief: true,
};

export const ASK_FIELDS = [
	{
		name: "choice",
		type: "radio",
		label: "Which plan?",
		required: true,
		options: [
			{ value: "a", label: "Replace it" },
			{ value: "b", label: "Keep the original" },
		],
		default: null,
		multiple: false,
		allowOther: false,
	},
];

export function session(machine: string, id: string, over: Record<string, unknown> = {}) {
	return {
		instanceId: `inst-${id}`,
		sessionId: `sess-${id}`,
		sessionName: `Session ${id}`,
		cwd: `/Users/me/projects/${id}`,
		busy: false,
		relay: "tailnet",
		control: true,
		pid: 100,
		startedAt: NOW - 3_600_000,
		machine,
		costSoFar: 1.5,
		lastActivityAt: NOW - 60_000,
		...over,
	};
}

export const SESSIONS = [
	session("server", "ask", { inputRequired: { askId: "ask-1", openedAt: "2026-11-29T09:00:00Z" } }),
	session("server", "plan", {
		planReview: { reviewId: "rev-1", title: "Add retry", openedAt: "2026-11-29T09:00:00Z" },
		planControl: "supported",
	}),
	session("macbook", "mac", { inputRequired: { askId: "ask-2", openedAt: "2026-11-29T09:00:00Z" } }),
];

export const INBOX_ITEM = (over: Record<string, unknown> = {}) => ({
	id: "i0123456789ab",
	machine: "server",
	machineName: "Ada Server",
	session: "sess-ask",
	project: "sms",
	sessionName: "Session ask",
	kind: "question",
	kindLabel: "Question",
	since: NOW - 12 * 60_000,
	openedAt: NOW - 12 * 60_000,
	assignee: { id: "owner", name: "Casey" },
	escalated: false,
	escalatedAt: null,
	held: 0,
	stale: false,
	canAnswer: true,
	canReassign: false,
	note: null,
	assignees: [{ id: "owner", name: "Casey" }],
	...over,
});

export const BRIEF = {
	available: true,
	v: 1,
	updatedAt: NOW - 1000,
	turn: "working",
	now: { tool: "ask", intent: "Asking which plan", since: NOW - 60_000 },
	recent: [],
	lastMessage: { text: "I have two plans.", at: NOW - 70_000, truncated: false },
	todo: null,
	openAsk: {
		askId: "ask-1",
		intent: "Asking which plan",
		lead: { text: "I have two plans.", at: NOW - 70_000, truncated: false },
	},
	partial: false,
};

export const PLAN_REVIEW = {
	open: true,
	reviewId: "rev-1",
	title: "Add retry",
	planFilePath: "/tmp/p.md",
	options: [
		{ id: "execute", label: "Approve and execute", disabled: false },
		{ id: "keep", label: "Approve and keep context", disabled: false },
		{ id: "refine", label: "Refine plan", disabled: false },
	],
	tiers: null,
	planContent: "# Plan\n\nAdd retry.",
	truncated: false,
};

export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export interface CfHubOptions {
	/** Hub path prefixes (after any /m/<machine>) that answer; every other `/api/hub/...` path gets 403. Omit to answer all. */
	allow?: (method: string, path: string) => boolean;
	me?: unknown;
	sessions?: unknown[];
	inbox?: unknown[];
	/** An answer given before the defaults. */
	handle?: (method: string, path: string, body: Record<string, unknown> | null) => Response | undefined;
}

/** Install the stub; the returned array holds "METHOD /path" for every request, in order. */
export function installCfHub(options: CfHubOptions = {}): {
	requests: string[];
	calls: { method: string; path: string; body: Record<string, unknown> | null }[];
} {
	const requests: string[] = [];
	const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://hub.test");
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
		requests.push(`${method} ${url.pathname}`);
		calls.push({ method, path: url.pathname, body });
		const hubPath = url.pathname.replace(/^\/m\/[a-z][a-z0-9-]*/, "");
		if (options.allow && !options.allow(method, url.pathname)) return json({ error: "forbidden" }, 403);
		const own = options.handle?.(method, url.pathname, body);
		if (own) return own;
		const path = hubPath;
		if (path === "/api/hub/me") return json(options.me ?? { owner: true, listenerScope: "tailnet" });
		if (path === "/api/hub/machines") return json(FLEET);
		if (path === "/api/hub/version")
			return json({ hub: { commit: "abc", dirty: false, startedAt: 0 }, ui: null, capabilities: CAPS });
		if (path === "/api/hub/sessions")
			return json({
				sessions: options.sessions ?? SESSIONS,
				machines: FLEET.map(m => ({ id: m.id, name: m.name, ok: true })),
				now: NOW,
			});
		if (path === "/api/hub/inbox")
			return json({
				items: options.inbox ?? [],
				count: (options.inbox ?? []).length,
				notices: [],
				now: NOW,
				refreshS: 15,
				checkedAt: NOW,
			});
		if (path.endsWith("/session-info"))
			return json({ interruptMode: "immediate", mode: { plan: false, goal: false, loop: false, vibe: false } });
		if (path.endsWith("/ask")) return json({ open: true, askId: "ask-1", fields: ASK_FIELDS, layout: null });
		if (path.endsWith("/brief")) return json(BRIEF);
		if (path.endsWith("/plan-review")) return json(PLAN_REVIEW);
		if (path === "/api/hub/crew-attention") return json({ items: [] });
		if (path.startsWith("/api/hub/")) return json({});
		if (path === "/api/sessions") return json([]);
		return json({});
	}) as typeof fetch);
	return { requests, calls };
}

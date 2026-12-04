/** A fetch stub for the hub's `/api/hub/*` calls: each request is recorded and answered by one handler. */
import { vi } from "bun:test";

export interface HubCall {
	method: string;
	url: string;
	body: Record<string, unknown>;
}

export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A step-up challenge as the hub sends it on a 428. */
export function challengeBody(summary: string, over: Record<string, unknown> = {}) {
	return {
		error: "Confirm this on your phone.",
		reason: "step_up_required",
		stepUp: {
			id: "a1b2c3d4e5f60718",
			summary,
			expiresInS: 120,
			typed: null,
			...over,
		},
	};
}

/**
 * Answer every request with `handler`. It returns a Response, or any JSON value (sent as 200), or `undefined` for
 * "no such route" (404). The returned array is the requests so far, in order.
 */
export function mockHub(handler: (call: HubCall) => Response | unknown): HubCall[] {
	const calls: HubCall[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		const call: HubCall = {
			method: init?.method ?? "GET",
			url: String(input),
			body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
		};
		calls.push(call);
		const answer = handler(call);
		if (answer instanceof Response) return answer;
		if (answer === undefined) return json({ error: "not found" }, 404);
		return json(answer);
	}) as typeof fetch);
	return calls;
}

export const posts = (calls: HubCall[], url?: string) =>
	calls.filter(c => c.method === "POST" && (url === undefined || c.url === url));

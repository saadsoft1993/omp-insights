import type { HubCrew, HubCrewLane } from "../../src/client/data/hub";

/** A crew lane as the hub summarises it, for the Sessions page tests. */
export function lane(name: string, over: Partial<HubCrewLane> = {}): HubCrewLane {
	return {
		name,
		title: "Developer",
		duty: `${name} duty`,
		kind: "ship",
		state: "live",
		sessionId: `sess-${name}`,
		repo: "api",
		branch: `feat/${name}`,
		mr: null,
		status: null,
		finished: false,
		...over,
	};
}

export function crewOf(run: string, role: "supervisor" | "member", name: string, over: Partial<HubCrew> = {}): HubCrew {
	return {
		run,
		project: "sms",
		role,
		name,
		title: role === "supervisor" ? "Supervisor" : "Developer",
		duty: "",
		kind: "ship",
		state: "live",
		repo: null,
		branch: null,
		mr: null,
		status: null,
		summary: { supervisorSessionId: "sess-sup", lanes: [], queued: [] },
		...over,
	};
}

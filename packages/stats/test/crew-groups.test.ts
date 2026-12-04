import { describe, expect, it } from "bun:test";
import {
	arrangeCrews,
	crewKey,
	crewSupervisorLine,
	readCrewOpen,
	statusTime,
	writeCrewOpen,
} from "../src/client/data/crew-groups";
import type { HubCrew, HubSession } from "../src/client/data/hub";
import { crewOf, lane } from "./helpers/crew";
import { matchesFilter, rowKey, sessionsSubtitle } from "../src/client/data/session-view";

function session(id: string, machine: string | undefined, crew?: HubCrew, over: Partial<HubSession> = {}): HubSession {
	return {
		instanceId: `inst-${id}`,
		sessionId: `sess-${id}`,
		sessionName: id,
		machine,
		busy: false,
		...over,
		...(crew ? { crew } : {}),
	};
}

describe("arrangeCrews", () => {
	it("nests members under their supervisor and keeps the input order", () => {
		const rows = [
			session("a", "m"),
			session("m1", "m", crewOf("r1", "member", "m1")),
			session("sup", "m", crewOf("r1", "supervisor", "supervisor")),
			session("m2", "m", crewOf("r1", "member", "m2")),
		];
		const out = arrangeCrews(rows);
		expect(out.rows.map(s => s.sessionName)).toEqual(["a", "sup"]);
		const sup = rowKey(rows[2]);
		expect(out.childrenOf.get(sup)?.map(s => s.sessionName)).toEqual(["m1", "m2"]);
		expect(out.groupOf.get(rowKey(rows[1]))).toBe(sup);
	});

	it("keeps a member that needs you top-level, stale or not, and also lists it under its supervisor", () => {
		const rows = [
			session("sup", "m", crewOf("r1", "supervisor", "supervisor")),
			session("m1", "m", crewOf("r1", "member", "m1"), { inputRequired: true }),
			session("m2", "m", crewOf("r1", "member", "m2"), { inputRequired: true, stale: true }),
		];
		const out = arrangeCrews(rows);
		expect(out.rows.map(s => s.sessionName)).toEqual(["sup", "m1", "m2"]);
		expect(out.childrenOf.get(rowKey(rows[0]))?.map(s => s.sessionName)).toEqual(["m1", "m2"]);
	});

	it("keeps a member without a supervisor row top-level and out of any group", () => {
		const rows = [session("m1", "m", crewOf("r1", "member", "m1"))];
		const out = arrangeCrews(rows);
		expect(out.rows).toEqual(rows);
		expect(out.groupOf.size).toBe(0);
		expect(out.childrenOf.size).toBe(0);
	});

	it("gives the same run name on two machines two groups", () => {
		const rows = [
			session("supA", "a", crewOf("r1", "supervisor", "supervisor")),
			session("supB", "b", crewOf("r1", "supervisor", "supervisor")),
			session("mB", "b", crewOf("r1", "member", "m")),
			session("mA", "a", crewOf("r1", "member", "m")),
		];
		const out = arrangeCrews(rows);
		expect(out.rows.map(s => s.sessionName)).toEqual(["supA", "supB"]);
		expect(out.childrenOf.get(rowKey(rows[0]))?.map(s => s.sessionName)).toEqual(["mA"]);
		expect(out.childrenOf.get(rowKey(rows[1]))?.map(s => s.sessionName)).toEqual(["mB"]);
		expect(crewKey(rows[0] as HubSession & { crew: HubCrew })).toBe("a:r1");
		expect(crewKey({ crew: { run: "r1" } })).toBe("local:r1");
	});

	it("never drops a session (generated inputs)", () => {
		let seed = 7;
		const next = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % n;
		};
		for (let round = 0; round < 200; round++) {
			const rows: HubSession[] = [];
			for (let i = 0; i < next(12); i++) {
				const kind = next(3);
				const run = `r${next(3)}`;
				const machine = ["a", "b", undefined][next(3)];
				const crew = kind === 0 ? undefined : crewOf(run, kind === 1 ? "supervisor" : "member", `n${i}`);
				rows.push({ ...session(`s${i}`, machine, crew), inputRequired: next(4) === 0, stale: next(5) === 0 });
			}
			const out = arrangeCrews(rows);
			const seen = new Set([...out.rows, ...[...out.childrenOf.values()].flat()].map(rowKey));
			expect([...seen].sort()).toEqual(rows.map(rowKey).sort());
			// Every row is top-level unless it is a member nested under a present supervisor.
			for (const s of rows) expect(out.rows.includes(s) || out.groupOf.has(rowKey(s))).toBe(true);
			// Top-level order follows the input order.
			expect(out.rows.map(rowKey)).toEqual(rows.filter(s => out.rows.includes(s)).map(rowKey));
		}
	});
});

describe("crew text and filter", () => {
	const crew = crewOf("sms-mvp1", "supervisor", "supervisor", {
		summary: {
			supervisorSessionId: "sess-sup",
			lanes: [
				lane("a", { title: "Backend developer", duty: "Owns the API" }),
				lane("b", { state: "down" }),
				lane("c", { state: "parked" }),
				lane("d", { state: "landed", finished: true }),
			],
			queued: [{ id: "q1", title: "Docs writer", duty: "Writes the guide", blockedBy: ["a"], notBefore: null }],
		},
	});

	it("counts lanes by state and leaves out finished ones", () => {
		expect(crewSupervisorLine(crew)).toBe("crew sms-mvp1 · sms · 3 lanes (1 live, 1 parked, 1 down, 1 queued)");
		expect(crewSupervisorLine(crewOf("r", "supervisor", "s"))).toBe("crew r · sms · 0 lanes");
	});

	it("searches crew fields, and a supervisor's lanes and queued tasks", () => {
		const sup = session("sup", "m", crew);
		expect(matchesFilter(sup, "backend developer", "M")).toBe(true);
		expect(matchesFilter(sup, "owns the api", "M")).toBe(true);
		expect(matchesFilter(sup, "writes the guide", "M")).toBe(true);
		expect(matchesFilter(sup, "sms-mvp1", "M")).toBe(true);
		expect(matchesFilter(sup, "nothing like it", "M")).toBe(false);
		const member = session("a", "m", crewOf("sms-mvp1", "member", "a", { title: "QA engineer", duty: "Checks it" }));
		expect(matchesFilter(member, "qa engineer", "M")).toBe(true);
		expect(matchesFilter(member, "checks it", "M")).toBe(true);
		expect(matchesFilter(session("plain", "m"), "qa engineer", "M")).toBe(false);
	});

	it("adds the number of sessions in crews to the subtitle, and nothing without crews", () => {
		const rows = [session("sup", "m", crew), session("a", "m", crewOf("sms-mvp1", "member", "a")), session("x", "m")];
		expect(sessionsSubtitle(rows, [])).toContain("0 working · 3 idle · 2 in crews.");
		expect(sessionsSubtitle([session("x", "m")], [])).not.toContain("in crews");
	});

	it("reads and writes the open choices defensively", () => {
		const store = new Map<string, string>();
		const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => void store.set(k, v),
			},
		});
		try {
			expect(readCrewOpen()).toEqual({});
			writeCrewOpen({ "m:r1": false });
			expect(store.get("sessions.crewOpen")).toBe('{"m:r1":false}');
			expect(readCrewOpen()).toEqual({ "m:r1": false });
			store.set("sessions.crewOpen", '{"a":1,"b":true}');
			expect(readCrewOpen()).toEqual({ b: true });
			store.set("sessions.crewOpen", "not json");
			expect(readCrewOpen()).toEqual({});
		} finally {
			if (original) Object.defineProperty(globalThis, "localStorage", original);
			else delete (globalThis as Record<string, unknown>).localStorage;
		}
	});

	it("reads a status time from ISO text or a number", () => {
		expect(statusTime("2026-11-28T10:00:00Z")).toBe(Date.parse("2026-11-28T10:00:00Z"));
		expect(statusTime(5)).toBe(5);
		expect(statusTime("garbage")).toBeNull();
		expect(statusTime(null)).toBeNull();
	});
});

import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../src/client/data/useHashRoute";

describe("projects hash", () => {
	it("carries the project filter through parse and build", () => {
		const route = parseHash("#/projects?project=%2Fp%2Fsms&range=7d");
		expect(route.section).toBe("projects");
		expect(route.params).toEqual({ project: "/p/sms" });
		expect(buildHash(route)).toBe("#/projects?range=7d&project=%2Fp%2Fsms");
	});
});

import { describe, expect, it } from "bun:test";
import {
	type AddFields,
	buildAddCommand,
	buildMigrateCommand,
	buildRemoveCommand,
	type FleetManifestOk,
	isMachineId,
	machineRole,
	pickerDevices,
	removeBlockReason,
	shellQuote,
	suggestId,
	suggestName,
	validateAddFields,
} from "../src/client/routes/machines/fleetCommand";

const PREFIX = "fleetctl";

const manifest: FleetManifestOk = {
	generation: 7,
	parent: "server",
	standby: "box2",
	machines: [
		{ id: "server", name: "Fleet server", os: "linux", dns: "server-one", extras: ["herdr"] },
		{ id: "box2", name: "Box two", os: "linux", dns: "box-two", extras: [] },
		{ id: "laptop", name: "Laptop", os: "macos", dns: "my-laptop", extras: [] },
	],
};

const fields = (over: Partial<AddFields> = {}): AddFields => ({
	id: "desk",
	name: "Desk",
	dns: "my-desk",
	os: "macos",
	extras: [],
	...over,
});

describe("shellQuote", () => {
	it("leaves safe words alone and quotes the rest", () => {
		expect(shellQuote("abc-1.2/x_y")).toBe("abc-1.2/x_y");
		expect(shellQuote("My laptop")).toBe("'My laptop'");
		expect(shellQuote("")).toBe("''");
	});
	it("escapes quotes, dollars and backticks safely", () => {
		expect(shellQuote("it's")).toBe(`'it'\\''s'`);
		expect(shellQuote("$HOME")).toBe("'$HOME'");
		expect(shellQuote("`id`")).toBe("'`id`'");
	});
});

describe("buildAddCommand", () => {
	it("builds a plain command without extras", () => {
		expect(buildAddCommand(fields())).toBe(`${PREFIX} add desk --name=Desk --os macos --dns my-desk`);
	});
	it("joins extras into one token in a fixed order", () => {
		expect(buildAddCommand(fields({ extras: ["host-backup", "herdr"] }))).toBe(
			`${PREFIX} add desk --name=Desk --os macos --dns my-desk --extras herdr,host-backup`,
		);
		expect(buildAddCommand(fields({ extras: ["herdr"] }))).toContain("--extras herdr");
	});
	it("quotes and trims names", () => {
		expect(buildAddCommand(fields({ name: "  My laptop " }))).toContain("--name='My laptop' ");
		expect(buildAddCommand(fields({ name: "-rf" }))).toContain("--name=-rf ");
		expect(buildAddCommand(fields({ name: "Bob's $x `y`" }))).toContain(`--name='Bob'\\''s $x \`y\`' `);
	});
});

describe("validateAddFields", () => {
	const errors = (over: Partial<AddFields>) => validateAddFields(fields(over), manifest.machines);
	it("accepts valid fields", () => {
		expect(errors({})).toEqual({});
	});
	it("requires every field", () => {
		const e = validateAddFields({ id: "", name: " ", dns: "", os: "", extras: [] }, manifest.machines);
		expect(Object.keys(e).sort()).toEqual(["dns", "id", "name", "os"]);
		expect(e.id).toBe("Enter an ID.");
		expect(e.os).toBe("Choose an operating system.");
	});
	it("applies the id rules", () => {
		expect(isMachineId("a".repeat(32))).toBe(true);
		expect(isMachineId("a".repeat(33))).toBe(false);
		expect(errors({ id: "a--b" }).id).toBeDefined();
		expect(errors({ id: "ab-" }).id).toBeDefined();
		expect(errors({ id: "1ab" }).id).toBeDefined();
		expect(errors({ id: "Ab" }).id).toBeDefined();
		expect(errors({ id: "a-b" }).id).toBeUndefined();
		expect(errors({ id: "laptop" }).id).toBe("A machine with the ID laptop already exists.");
	});
	it("counts the name in code points and rejects control characters", () => {
		expect(errors({ name: "x".repeat(80) }).name).toBeUndefined();
		expect(errors({ name: "x".repeat(81) }).name).toBe("Keep the name to 80 characters or fewer. It is 81 now.");
		expect(errors({ name: "😀".repeat(80) }).name).toBeUndefined();
		expect(errors({ name: "a\nb" }).name).toBeDefined();
		expect(errors({ name: "a\u0000b" }).name).toBeDefined();
	});
	it("applies the tailnet name rules", () => {
		expect(errors({ dns: "My-Desk" }).dns).toBeDefined();
		expect(errors({ dns: "-desk" }).dns).toBeDefined();
		expect(errors({ dns: "desk-" }).dns).toBeDefined();
		expect(errors({ dns: "12345" }).dns).toBeDefined();
		expect(errors({ dns: "a.b" }).dns).toBeDefined();
		expect(errors({ dns: "a".repeat(63) }).dns).toBeUndefined();
		expect(errors({ dns: "a".repeat(64) }).dns).toBeDefined();
		expect(errors({ dns: "my-laptop" }).dns).toBe("my-laptop is already in the manifest as Laptop.");
	});
});

describe("suggestions and picker", () => {
	it("suggests ids that satisfy the id rule", () => {
		expect(suggestId("My--Desk_1")).toBe("my-desk-1");
		expect(suggestId("1box")).toBe("m-1box");
		expect(suggestId("-x-")).toBe("x");
		expect(suggestId("a".repeat(40))).toBe("a".repeat(32));
		expect(suggestId("a".repeat(31) + "-b")).toBe("a".repeat(31));
		for (const dns of ["My--Desk_1", "1box", "-x-", "a".repeat(40)]) expect(isMachineId(suggestId(dns))).toBe(true);
		expect(suggestId("___")).toBe("");
	});
	it("trims the suggested name", () => {
		expect(suggestName(`  ${"x".repeat(90)} `)).toBe("x".repeat(80));
	});
	it("lists devices not in the manifest, online first", () => {
		const list = pickerDevices([
			{ dns: "zz", name: "Z", os: "linux", online: false, inManifest: false },
			{ dns: "aa", name: "A", os: "linux", online: false, inManifest: false },
			{ dns: "mm", name: "M", os: "macos", online: true, inManifest: false },
			{ dns: "in", name: "I", os: "macos", online: true, inManifest: true },
		]);
		expect(list.map(d => d.dns)).toEqual(["mm", "aa", "zz"]);
	});
});

describe("roles and remove", () => {
	it("derives roles", () => {
		expect(machineRole("server", manifest)).toBe("hub");
		expect(machineRole("box2", manifest)).toBe("standby");
		expect(machineRole("laptop", manifest)).toBe("node");
		expect(machineRole("ghost", manifest)).toBe("not-in-manifest");
		expect(machineRole("server", null)).toBe("unknown");
	});
	it("builds the remove command, with and without keys", () => {
		expect(buildRemoveCommand("laptop", manifest, false)).toEqual({ ok: true, command: `${PREFIX} remove laptop` });
		expect(buildRemoveCommand("laptop", manifest, true)).toEqual({
			ok: true,
			command: `${PREFIX} remove laptop --delete-keys`,
		});
	});
	it("refuses the parent, the standby and unknown machines", () => {
		const parent = buildRemoveCommand("server", manifest, false);
		const standby = buildRemoveCommand("box2", manifest, true);
		expect(parent.ok).toBe(false);
		expect(standby.ok).toBe(false);
		expect(removeBlockReason("server", manifest)).toContain("hub");
		expect(removeBlockReason("box2", manifest)).toContain("standby");
		expect(buildRemoveCommand("ghost", manifest, false).ok).toBe(false);
		expect(removeBlockReason("laptop", manifest)).toBeNull();
	});
});

describe("buildMigrateCommand", () => {
	it("targets the standby", () => {
		expect(buildMigrateCommand(manifest)).toEqual({ ok: true, command: `${PREFIX} migrate --to box2` });
	});
	it("refuses without a usable standby", () => {
		expect(buildMigrateCommand({ ...manifest, standby: null }).ok).toBe(false);
		expect(buildMigrateCommand({ ...manifest, standby: "ghost" }).ok).toBe(false);
	});
});

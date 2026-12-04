import { afterEach, describe, expect, it } from "bun:test";
import { AddMachineDialog, MakeHubDialog, RemoveMachineDialog } from "../src/client/routes/machines/FleetDialogs";
import type { FleetManifestOk, TailnetDevice } from "../src/client/routes/machines/fleetCommand";
import { act } from "react";
import { byText, click, mount, text, type, unmount, valueOf } from "./helpers/memory-dom";

afterEach(unmount);

const PREFIX = "fleetctl";
const manifest: FleetManifestOk = {
	generation: 7,
	parent: "server",
	standby: "box2",
	machines: [
		{ id: "server", name: "Fleet server", os: "linux", dns: "server-one", extras: [] },
		{ id: "box2", name: "Box two", os: "linux", dns: "box-two", extras: [] },
		{ id: "laptop", name: "Laptop", os: "macos", dns: "my-laptop", extras: [] },
	],
};
const devices: TailnetDevice[] = [
	{ dns: "my-desk", name: "My desk", os: "macos", online: true, inManifest: false },
	{ dns: "my-laptop", name: "Laptop", os: "macos", online: true, inManifest: true },
];
const noop = () => {};

/** Call after `mount()`: the harness installs a fresh `navigator`. */
function setClipboard(writeText: (value: string) => Promise<void>) {
	Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText } });
}

/**
 * The light DOM has no Range or Selection. Install a minimal pair after `mount()`: `selectNodeContents` records the
 * node, and the selection's text is that node's text, which is what the real API reports for a whole-node range.
 */
function installSelection() {
	let node: Node | null = null;
	const range = {
		selectNodeContents(n: Node) {
			node = n;
		},
	};
	const selection = {
		removeAllRanges() {
			node = null;
		},
		addRange() {},
		toString: () => node?.textContent ?? "",
	};
	Object.defineProperty(window, "getSelection", { configurable: true, value: () => selection });
	Object.defineProperty(document, "createRange", { configurable: true, value: () => range });
}

describe("AddMachineDialog", () => {
	it("renders nothing when closed", async () => {
		const h = mount();
		await h.render(
			<AddMachineDialog open={false} onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />,
		);
		expect(text(h.body)).toBe("");
	});

	it("lists only devices outside the manifest and fills fields from a pick", async () => {
		const h = mount();
		await h.render(<AddMachineDialog open onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />);
		const options = [...h.body.querySelectorAll("option")].map(o => o.textContent);
		expect(options).toContain("my-desk · macOS · Online");
		expect(options.some(o => o?.startsWith("my-laptop"))).toBe(false);
		await type(h.body.querySelector("select"), "my-desk");
		const inputs = [...h.body.querySelectorAll("input[type=text]")];
		expect(inputs.map(valueOf)).toEqual(["my-desk", "my-desk", "My desk"]);
		expect(text(h.body)).toContain("Filled in from the device.");
		expect(text(h.body)).toContain(`${PREFIX} add my-desk --name='My desk' --os macos --dns my-desk`);
	});

	it("disables the picker when the tailnet is unavailable", async () => {
		const h = mount();
		await h.render(
			<AddMachineDialog open onClose={noop} manifest={manifest} devices={[]} tailnetAvailable={false} />,
		);
		expect(h.body.querySelector("select")?.hasAttribute("disabled")).toBe(true);
		expect(text(h.body)).toContain("Couldn't read the tailnet; type the name below");
	});

	it("validates on copy, announces the count and never writes the clipboard", async () => {
		let written: string | null = null;
		const h = mount();
		setClipboard(async v => {
			written = v;
		});
		await h.render(<AddMachineDialog open onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />);
		expect(text(h.body)).toContain("Fix the highlighted fields to see the command.");
		await click(byText(h.body, "button", "Copy command"));
		expect(text(h.body)).toContain("Fix 4 fields before copying.");
		expect(text(h.body)).toContain("Error: Enter an ID.");
		expect(h.body.querySelector("[aria-invalid=true]")).not.toBeNull();
		expect(written).toBeNull();
	});

	it("copies a valid command and reports a blocked clipboard", async () => {
		let written = "";
		const h = mount();
		setClipboard(async v => {
			written = v;
		});
		await h.render(<AddMachineDialog open onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />);
		await type(h.body.querySelector("select"), "my-desk");
		await click(byText(h.body, "button", "Copy command"));
		expect(written).toBe(`${PREFIX} add my-desk --name='My desk' --os macos --dns my-desk`);
		expect(text(h.body)).toContain("Command copied.");

		setClipboard(async () => {
			throw new Error("blocked");
		});
		installSelection();
		await click(byText(h.body, "button", "Copy command"));
		expect(text(h.body)).toContain("Couldn't copy: the browser blocked the clipboard.");
		expect(h.body.querySelector("[role=alert]")).not.toBeNull();
		const pre = h.body.querySelector("pre") as HTMLElement;
		const selected = () => window.getSelection()?.toString().replace(/\s+/g, " ").trim();
		expect(selected()).toBe(`${PREFIX} add my-desk --name='My desk' --os macos --dns my-desk`);

		// Ctrl+A inside the command selects only the command.
		window.getSelection()?.removeAllRanges();
		let prevented = false;
		await act(async () => {
			const event = new window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(event, { key: "a", ctrlKey: true, preventDefault: () => (prevented = true) });
			pre.dispatchEvent(event);
		});
		expect(prevented).toBe(true);
		expect(selected()).toBe(`${PREFIX} add my-desk --name='My desk' --os macos --dns my-desk`);
	});

	it("flags a duplicate id", async () => {
		const h = mount();
		await h.render(<AddMachineDialog open onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />);
		await type(h.body.querySelectorAll("input[type=text]")[1], "laptop");
		await click(byText(h.body, "button", "Copy command"));
		expect(text(h.body)).toContain("A machine with the ID laptop already exists.");
	});
});

describe("manifest disappears while open", () => {
	it("keeps the Add form, hides the command and blocks copy", async () => {
		let written = "";
		const h = mount();
		setClipboard(async v => {
			written = v;
		});
		await h.render(<AddMachineDialog open onClose={noop} manifest={manifest} devices={devices} tailnetAvailable />);
		await type(h.body.querySelector("select"), "my-desk");
		expect(text(h.body)).toContain("fleetctl add my-desk");
		await h.render(
			<AddMachineDialog
				open
				onClose={noop}
				manifest={manifest}
				devices={devices}
				tailnetAvailable
				manifestMissing
			/>,
		);
		expect(text(h.body)).toContain("The fleet manifest no longer exists.");
		expect(text(h.body)).not.toContain("fleetctl add");
		expect([...h.body.querySelectorAll("input[type=text]")].map(valueOf)).toEqual(["my-desk", "my-desk", "My desk"]);
		const copy = byText(h.body, "button", "Copy command");
		expect(copy?.getAttribute("aria-disabled")).toBe("true");
		await click(copy);
		expect(written).toBe("");
	});

	it("hides the Make hub command and blocks copy", async () => {
		const h = mount();
		await h.render(<MakeHubDialog open onClose={noop} manifest={manifest} />);
		expect(text(h.body)).toContain("migrate --to box2");
		await h.render(<MakeHubDialog open onClose={noop} manifest={manifest} manifestMissing />);
		expect(text(h.body)).toContain("The fleet manifest no longer exists.");
		expect(text(h.body)).not.toContain("migrate --to");
		expect(byText(h.body, "button", "Copy command")?.getAttribute("aria-disabled")).toBe("true");
	});
});

describe("RemoveMachineDialog", () => {
	it("builds the command and appends --delete-keys with a warning", async () => {
		let written = "";
		const h = mount();
		setClipboard(async v => {
			written = v;
		});
		await h.render(<RemoveMachineDialog open onClose={noop} machineId="laptop" manifest={manifest} />);
		expect(text(h.body)).toContain(`${PREFIX} remove laptop`);
		expect(text(h.body)).not.toContain("--delete-keys");
		await click(h.body.querySelector("input[type=checkbox]"));
		expect(text(h.body)).toContain(`${PREFIX} remove laptop --delete-keys`);
		expect(text(h.body)).toContain("Warning: The keys can't be recovered.");
		await click(byText(h.body, "button", "Copy command"));
		expect(written).toBe(`${PREFIX} remove laptop --delete-keys`);
	});

	it("explains when the machine is the standby or has left the manifest", async () => {
		const h = mount();
		await h.render(<RemoveMachineDialog open onClose={noop} machineId="box2" manifest={manifest} />);
		expect(text(h.body)).toContain("Box two is the standby, so it can't be removed.");
		expect(text(h.body)).not.toContain("fleetctl remove");
		await h.render(<RemoveMachineDialog open onClose={noop} machineId="laptop" manifest={manifest} />);
		const without = { ...manifest, machines: manifest.machines.filter(m => m.id !== "laptop") };
		await h.render(<RemoveMachineDialog open onClose={noop} machineId="laptop" manifest={without} />);
		expect(text(h.body)).toContain("Laptop is no longer in the manifest.");
	});
});

describe("MakeHubDialog", () => {
	it("builds the migrate command for the standby", async () => {
		const h = mount();
		await h.render(<MakeHubDialog open onClose={noop} manifest={manifest} />);
		expect(text(h.body)).toContain("Make Box two the hub");
		expect(text(h.body)).toContain(`${PREFIX} migrate --to box2`);
		expect(text(h.body)).toContain("Warning:");
	});

	it("blocks the command when the standby changes while open", async () => {
		const h = mount();
		await h.render(<MakeHubDialog open onClose={noop} manifest={manifest} />);
		await h.render(<MakeHubDialog open onClose={noop} manifest={{ ...manifest, standby: "laptop" }} />);
		expect(text(h.body)).toContain("The standby changed to Laptop while this dialog was open.");
		expect(text(h.body)).not.toContain("migrate --to");
		await h.render(<MakeHubDialog open onClose={noop} manifest={{ ...manifest, standby: null }} />);
		expect(text(h.body)).toContain("The standby was cleared");
	});
});

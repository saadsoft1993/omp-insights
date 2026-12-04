/**
 * Pure helpers for the Machines page dialogs. The dashboard never changes the fleet: it builds a
 * `fleetctl` command for the admin machine. Validation mirrors `fleetctl.validate_machine`; the
 * command itself stays the authority and re-validates.
 */

/** The fleet tool's command; one constant, not a setting. */
export const FLEET_COMMAND_PREFIX = "fleetctl";

export type FleetOs = "linux" | "macos";
export type FleetExtra = "herdr" | "host-backup";

/** Extras in the order they appear in the command. */
export const FLEET_EXTRAS: readonly FleetExtra[] = ["herdr", "host-backup"];

export interface FleetMachineEntry {
	id: string;
	name: string;
	os: FleetOs;
	dns: string;
	extras: string[];
}

export interface FleetManifestOk {
	generation: number;
	parent: string;
	standby: string | null;
	machines: FleetMachineEntry[];
}

export interface TailnetDevice {
	dns: string;
	name: string;
	os: FleetOs | "other";
	online: boolean;
	inManifest: boolean;
}

export type MachineRole = "hub" | "standby" | "node" | "not-in-manifest" | "unknown";

/** The role of a machine id. `unknown` when the manifest couldn't be read: never guessed. */
export function machineRole(id: string, manifest: FleetManifestOk | null): MachineRole {
	if (!manifest) return "unknown";
	if (id === manifest.parent) return "hub";
	if (id === manifest.standby) return "standby";
	return manifest.machines.some(m => m.id === id) ? "node" : "not-in-manifest";
}

// --- Shell quoting --------------------------------------------------------

const SAFE_WORD = /^[A-Za-z0-9._/-]+$/;

/** Single-quote a value unless it only holds safe characters; `'` becomes `'\''`. */
export function shellQuote(value: string): string {
	if (SAFE_WORD.test(value)) return value;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

// --- Validation -----------------------------------------------------------

export const NAME_MAX = 80;
export const ID_MAX = 32;

const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const DNS_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Length in code points, matching how the server counts. */
export function codePointLength(value: string): number {
	let n = 0;
	for (const _ of value) n++;
	return n;
}

/** Machine id rule: `fleet_ids.is_machine_id`: no `--` and no trailing `-`. */
export function isMachineId(id: string): boolean {
	return ID_PATTERN.test(id) && !id.includes("--") && !id.endsWith("-");
}

export interface AddFields {
	id: string;
	name: string;
	dns: string;
	os: FleetOs | "";
	extras: readonly FleetExtra[];
}

export interface AddFieldErrors {
	id?: string;
	name?: string;
	dns?: string;
	os?: string;
}

/** Field errors for the Add dialog; an empty object means the fields are valid. */
export function validateAddFields(fields: AddFields, machines: readonly FleetMachineEntry[]): AddFieldErrors {
	const errors: AddFieldErrors = {};

	if (fields.id === "") errors.id = "Enter an ID.";
	else if (!isMachineId(fields.id))
		errors.id =
			"Use lowercase letters, digits and single dashes, start with a letter, don't end with a dash, and keep it to 32 characters.";
	else if (machines.some(m => m.id === fields.id)) errors.id = `A machine with the ID ${fields.id} already exists.`;

	const name = fields.name.trim();
	if (name === "") errors.name = "Enter a name.";
	else if (CONTROL_CHARS.test(name)) errors.name = "Don't use control characters in the name.";
	else if (codePointLength(name) > NAME_MAX)
		errors.name = `Keep the name to ${NAME_MAX} characters or fewer. It is ${codePointLength(name)} now.`;

	if (fields.dns === "") errors.dns = "Enter the machine's Tailnet name.";
	else if (!DNS_PATTERN.test(fields.dns) || /^[0-9-]+$/.test(fields.dns))
		errors.dns = "Use only lowercase letters, digits and dashes, for example my-laptop. Don't use an address.";
	else {
		const taken = machines.find(m => m.dns === fields.dns);
		if (taken) errors.dns = `${fields.dns} is already in the manifest as ${taken.name}.`;
	}

	if (fields.os === "") errors.os = "Choose an operating system.";
	return errors;
}

/** Number of invalid fields, for the "Fix {n} fields" announcement. */
export function errorCount(errors: AddFieldErrors): number {
	return Object.keys(errors).length;
}

// --- Suggestions from a tailnet device -------------------------------------

/** A machine id from a tailnet label: lowercased, other characters become dashes, collapsed and trimmed. */
export function suggestId(dns: string): string {
	let id = dns
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "");
	if (id === "") return "";
	if (!/^[a-z]/.test(id)) id = `m-${id}`;
	id = id.slice(0, ID_MAX).replace(/-+$/g, "");
	return id;
}

/** A display name from the device's host name, trimmed to the limit in code points. */
export function suggestName(hostName: string): string {
	return [...hostName.trim()].slice(0, NAME_MAX).join("").trim();
}

/** Devices the picker offers: not already in the manifest, online first, then by label. */
export function pickerDevices(devices: readonly TailnetDevice[]): TailnetDevice[] {
	return devices
		.filter(d => !d.inManifest)
		.sort((a, b) => Number(b.online) - Number(a.online) || a.dns.localeCompare(b.dns));
}

// --- Commands -------------------------------------------------------------

/** The add command; call only with fields that passed `validateAddFields`. */
export function buildAddCommand(fields: AddFields): string {
	const parts = [
		FLEET_COMMAND_PREFIX,
		"add",
		fields.id,
		`--name=${shellQuote(fields.name.trim())}`,
		`--os ${fields.os}`,
		`--dns ${fields.dns}`,
	];
	const extras = FLEET_EXTRAS.filter(e => fields.extras.includes(e));
	if (extras.length > 0) parts.push(`--extras ${extras.join(",")}`);
	return parts.join(" ");
}

export type CommandResult = { ok: true; command: string } | { ok: false; reason: string };

/** Why a machine can't be removed, or null when it can. */
export function removeBlockReason(id: string, manifest: FleetManifestOk): string | null {
	const machine = manifest.machines.find(m => m.id === id);
	if (!machine) return `${id} is not in the manifest.`;
	if (id === manifest.parent)
		return `${machine.name} is the hub, so it can't be removed. Make the standby the hub first.`;
	if (id === manifest.standby)
		return `${machine.name} is the standby, so it can't be removed. Clear or change the standby first.`;
	return null;
}

/** The remove command, refused for the hub, the standby and machines not in the manifest. */
export function buildRemoveCommand(id: string, manifest: FleetManifestOk, deleteKeys: boolean): CommandResult {
	const reason = removeBlockReason(id, manifest);
	if (reason) return { ok: false, reason };
	return { ok: true, command: `${FLEET_COMMAND_PREFIX} remove ${id}${deleteKeys ? " --delete-keys" : ""}` };
}

/** The migrate command; only `--to <standby>` is offered. Resume, abort and rollback stay in the terminal. */
export function buildMigrateCommand(manifest: FleetManifestOk): CommandResult {
	if (!manifest.standby) return { ok: false, reason: "No standby is set." };
	if (!manifest.machines.some(m => m.id === manifest.standby))
		return { ok: false, reason: "The standby is not in the manifest." };
	return { ok: true, command: `${FLEET_COMMAND_PREFIX} migrate --to ${manifest.standby}` };
}

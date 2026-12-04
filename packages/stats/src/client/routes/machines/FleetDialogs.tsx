import type React from "react";
import { useId, useRef, useState } from "react";
import { Modal } from "../../ui/Modal";
import {
	type AddFieldErrors,
	type AddFields,
	buildAddCommand,
	buildMigrateCommand,
	buildRemoveCommand,
	codePointLength,
	errorCount,
	FLEET_EXTRAS,
	type FleetExtra,
	type FleetManifestOk,
	type FleetOs,
	NAME_MAX,
	pickerDevices,
	removeBlockReason,
	suggestId,
	suggestName,
	type TailnetDevice,
	validateAddFields,
} from "./fleetCommand";
import "./fleet-dialogs.css";

const RUN_NOTE =
	"Run this on the admin machine, the only one that can write the fleet manifest. It needs the admin credentials and ssh to the hub. After it finishes, this page picks up the change on its next 15-second refresh.";
const STALE_NOTE = "Couldn't refresh the manifest. This command may be out of date.";
const MISSING_NOTE = "The fleet manifest no longer exists.";
const PLACEHOLDER = "Fix the highlighted fields to see the command.";

interface Notice {
	tone: "ok" | "bad";
	text: string;
}

/** Select just the command's text, so Ctrl/Cmd+C copies it and nothing else on the page. */
function selectCommand(pre: HTMLElement | null) {
	if (!pre) return;
	const selection = window.getSelection();
	if (!selection) return;
	selection.removeAllRanges();
	const range = document.createRange();
	range.selectNodeContents(pre);
	selection.addRange(range);
}

/** Copy to the clipboard, reporting the outcome as the dialog's inline notice. */
function useCopy() {
	const [notice, setNotice] = useState<Notice | null>(null);
	const commandRef = useRef<HTMLPreElement>(null);
	const copy = async (command: string) => {
		try {
			await navigator.clipboard.writeText(command);
			setNotice({ tone: "ok", text: "Command copied. Paste it into a terminal on the admin machine." });
		} catch {
			setNotice({
				tone: "bad",
				text: "Couldn't copy: the browser blocked the clipboard. Select the command above and copy it by hand.",
			});
			commandRef.current?.focus();
			selectCommand(commandRef.current);
		}
	};
	return { notice, setNotice, copy, commandRef };
}

function NoticeLine({ notice }: { notice: Notice | null }) {
	if (!notice) return null;
	return (
		<p className="fd-notice" data-tone={notice.tone} role={notice.tone === "bad" ? "alert" : "status"}>
			{notice.text}
		</p>
	);
}

function StaleLine({ stale }: { stale?: boolean }) {
	if (!stale) return null;
	return (
		<p className="fd-notice" data-tone="warn" role="status">
			{STALE_NOTE}
		</p>
	);
}

function CommandBox({
	command,
	commandRef,
	placeholder = PLACEHOLDER,
}: {
	command: string | null;
	commandRef: React.RefObject<HTMLPreElement | null>;
	placeholder?: string;
}) {
	return (
		<div role="group" aria-label="Command to run" className="fd-command">
			<pre
				ref={commandRef}
				className="mono"
				tabIndex={0}
				aria-live="off"
				data-placeholder={command === null}
				onKeyDown={e => {
					// Ctrl/Cmd+A inside the command selects only the command, not the whole dialog.
					if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
						e.preventDefault();
						selectCommand(e.currentTarget);
					}
				}}
			>
				{command ?? placeholder}
			</pre>
		</div>
	);
}

function Warning({ children }: { children: React.ReactNode }) {
	return (
		<p className="fd-warning" role="note">
			<strong>Warning:</strong> {children}
		</p>
	);
}

interface DialogProps {
	open: boolean;
	onClose: () => void;
	/** The fleet query is failing now; the dialog keeps its last data and says so. */
	stale?: boolean;
}

/** The refresh reported the manifest gone: dialogs keep their last data but give no command. */
interface MissingProps {
	manifestMissing?: boolean;
}

// --- Add -------------------------------------------------------------------

export interface AddMachineDialogProps extends DialogProps, MissingProps {
	manifest: FleetManifestOk;
	devices: readonly TailnetDevice[];
	tailnetAvailable: boolean;
	/** The hub is still reading the tailnet; the picker is off until it answers. */
	tailnetPending?: boolean;
}

const OS_LABEL: Record<TailnetDevice["os"], string> = { linux: "Linux", macos: "macOS", other: "Other" };

export function AddMachineDialog(props: AddMachineDialogProps) {
	if (!props.open) return null;
	return <AddMachineForm {...props} />;
}

type FieldKey = keyof AddFieldErrors;

function AddMachineForm({
	onClose,
	stale,
	manifest,
	devices,
	tailnetAvailable,
	tailnetPending = false,
	manifestMissing,
}: AddMachineDialogProps) {
	const uid = useId();
	const { notice, setNotice, copy, commandRef } = useCopy();
	const openedGeneration = useRef(manifest.generation);
	const options = pickerDevices(devices);
	const pickerOff = tailnetPending || !tailnetAvailable || options.length === 0;

	const [fields, setFields] = useState<AddFields>({ id: "", name: "", dns: "", os: "", extras: [] });
	const [picked, setPicked] = useState("");
	const [osFromDevice, setOsFromDevice] = useState(false);
	// Whether id and name still hold what the picker suggested, so a new pick may replace them.
	const [idAuto, setIdAuto] = useState(true);
	const [nameAuto, setNameAuto] = useState(true);
	const [touched, setTouched] = useState<Partial<Record<FieldKey, boolean>>>({});
	const [submitted, setSubmitted] = useState(false);

	const selectRef = useRef<HTMLSelectElement>(null);
	const dnsRef = useRef<HTMLInputElement>(null);
	const idRef = useRef<HTMLInputElement>(null);
	const nameRef = useRef<HTMLInputElement>(null);
	const osRef = useRef<HTMLInputElement>(null);

	const errors = validateAddFields(fields, manifest.machines);
	const invalid = errorCount(errors) > 0;
	const command = invalid || manifestMissing ? null : buildAddCommand(fields);
	const err = (key: FieldKey) => (submitted || touched[key] ? errors[key] : undefined);
	const manifestChanged = manifest.generation !== openedGeneration.current && invalid;

	const change = (patch: Partial<AddFields>) => {
		setFields(f => ({ ...f, ...patch }));
		setNotice(null);
	};
	const blur = (key: FieldKey) => setTouched(t => ({ ...t, [key]: true }));

	const pick = (dns: string) => {
		setPicked(dns);
		const device = options.find(d => d.dns === dns);
		if (!device) return;
		const patch: Partial<AddFields> = { dns: device.dns };
		if (device.os === "linux" || device.os === "macos") {
			patch.os = device.os as FleetOs;
			setOsFromDevice(true);
		} else {
			patch.os = "";
			setOsFromDevice(false);
		}
		if (idAuto || fields.id === "") {
			patch.id = suggestId(device.dns);
			setIdAuto(true);
		}
		if (nameAuto || fields.name === "") {
			patch.name = suggestName(device.name);
			setNameAuto(true);
		}
		change(patch);
	};

	const toggleExtra = (extra: FleetExtra) =>
		change({
			extras: fields.extras.includes(extra) ? fields.extras.filter(e => e !== extra) : [...fields.extras, extra],
		});

	const onCopy = () => {
		if (manifestMissing) return;
		setSubmitted(true);
		if (command) {
			void copy(command);
			return;
		}
		const order: [FieldKey, React.RefObject<HTMLElement | null>][] = [
			["dns", dnsRef],
			["id", idRef],
			["name", nameRef],
			["os", osRef],
		];
		order.find(([key]) => errors[key])?.[1].current?.focus();
		const n = errorCount(errors);
		setNotice({ tone: "bad", text: `Fix ${n} ${n === 1 ? "field" : "fields"} before copying.` });
	};

	const nameLength = codePointLength(fields.name.trim());
	const hintId = (key: string) => `${uid}-${key}-hint`;
	const errorId = (key: string) => `${uid}-${key}-error`;
	const describe = (key: FieldKey, hasHint = true) =>
		[hasHint ? hintId(key) : null, err(key) ? errorId(key) : null].filter(Boolean).join(" ") || undefined;
	const fieldError = (key: FieldKey) =>
		err(key) ? (
			<p id={errorId(key)} className="fd-error">
				Error: {err(key)}
			</p>
		) : null;

	const selectFirst = tailnetPending
		? "Checking the tailnet…"
		: !tailnetAvailable
			? "Couldn't read the tailnet; type the name below"
			: options.length === 0
				? "Every tailnet device is already in the manifest"
				: "Choose a device, or type a name below";

	return (
		<Modal
			open
			title="Add a machine"
			onClose={onClose}
			describedBy={`${uid}-intro`}
			cancelLabel="Close"
			initialFocusRef={pickerOff ? dnsRef : selectRef}
			primaryAction={{
				label: "Copy command",
				onClick: onCopy,
				ariaDisabled: manifestMissing || (submitted && invalid),
			}}
		>
			<div className="fd-form">
				<StaleLine stale={stale} />
				<p id={`${uid}-intro`}>
					Fill in the details, then run the command below on the admin machine. Nothing changes until you run it.
				</p>

				<div className="fd-field">
					<label htmlFor={`${uid}-picker`}>Pick a tailnet device</label>
					<select
						id={`${uid}-picker`}
						ref={selectRef}
						value={picked}
						disabled={pickerOff}
						onChange={e => pick(e.target.value)}
					>
						<option value="">{selectFirst}</option>
						{options.map(d => (
							<option key={d.dns} value={d.dns}>
								{`${d.dns} · ${OS_LABEL[d.os]} · ${d.online ? "Online" : "Offline"}`}
							</option>
						))}
					</select>
				</div>

				<div className="fd-field">
					<label htmlFor={`${uid}-dns`}>Tailnet name</label>
					<input
						id={`${uid}-dns`}
						ref={dnsRef}
						type="text"
						className="mono"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						value={fields.dns}
						aria-invalid={err("dns") ? true : undefined}
						aria-describedby={describe("dns")}
						onChange={e => change({ dns: e.target.value })}
						onBlur={() => blur("dns")}
					/>
					<p id={hintId("dns")} className="fd-hint">
						The first part of the machine's Tailscale name, for example my-laptop. Not the display name.
					</p>
					{fieldError("dns")}
				</div>

				<div className="fd-field">
					<label htmlFor={`${uid}-id`}>ID</label>
					<input
						id={`${uid}-id`}
						ref={idRef}
						type="text"
						className="mono"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						value={fields.id}
						aria-invalid={err("id") ? true : undefined}
						aria-describedby={describe("id")}
						onChange={e => {
							setIdAuto(false);
							change({ id: e.target.value });
						}}
						onBlur={() => blur("id")}
					/>
					<p id={hintId("id")} className="fd-hint">
						Short and permanent. Lowercase letters, digits and dashes; starts with a letter; up to 32 characters.
					</p>
					{fieldError("id")}
				</div>

				<div className="fd-field">
					<label htmlFor={`${uid}-name`}>Display name</label>
					<input
						id={`${uid}-name`}
						ref={nameRef}
						type="text"
						autoComplete="off"
						value={fields.name}
						aria-invalid={err("name") ? true : undefined}
						aria-describedby={describe("name")}
						onChange={e => {
							setNameAuto(false);
							change({ name: e.target.value });
						}}
						onBlur={() => blur("name")}
					/>
					<p id={hintId("name")} className="fd-hint">
						Shown in the dashboard. Up to {NAME_MAX} characters.
						{nameLength > NAME_MAX ? ` It is ${nameLength} now.` : ""}
					</p>
					{fieldError("name")}
				</div>

				<fieldset className="fd-field" aria-describedby={describe("os", osFromDevice)}>
					<legend>Operating system</legend>
					<div className="fd-choices">
						{(["linux", "macos"] as const).map((os, i) => (
							<label key={os} className="fd-choice">
								<input
									ref={i === 0 ? osRef : undefined}
									type="radio"
									name={`${uid}-os`}
									value={os}
									checked={fields.os === os}
									onChange={() => {
										setOsFromDevice(false);
										change({ os });
									}}
									onBlur={() => blur("os")}
								/>
								{os === "linux" ? "Linux" : "macOS"}
							</label>
						))}
					</div>
					{osFromDevice && (
						<p id={hintId("os")} className="fd-hint">
							Filled in from the device.
						</p>
					)}
					{fieldError("os")}
				</fieldset>

				<fieldset className="fd-field">
					<legend>Extras</legend>
					{FLEET_EXTRAS.map(extra => (
						<div key={extra} className="fd-choice-block">
							<label className="fd-choice">
								<input
									type="checkbox"
									checked={fields.extras.includes(extra)}
									aria-describedby={hintId(extra)}
									onChange={() => toggleExtra(extra)}
								/>
								{extra === "herdr" ? "Herdr" : "Host backup"}
							</label>
							<p id={hintId(extra)} className="fd-hint">
								{extra === "herdr"
									? "Terminal workspace manager (herdr)."
									: "Nightly backup of this machine's data (host-backup)."}
							</p>
						</div>
					))}
				</fieldset>

				{manifestChanged && (
					<p className="fd-notice" data-tone="warn" role="status">
						The manifest changed while this dialog was open.
					</p>
				)}
				{manifestMissing && (
					<p className="fd-notice" data-tone="bad" role="status">
						{MISSING_NOTE}
					</p>
				)}
				<CommandBox
					command={command}
					commandRef={commandRef}
					placeholder={manifestMissing ? MISSING_NOTE : PLACEHOLDER}
				/>
				<p className="fd-hint">{RUN_NOTE}</p>
				<NoticeLine notice={notice} />
			</div>
		</Modal>
	);
}

// --- Remove ----------------------------------------------------------------

export interface RemoveMachineDialogProps extends DialogProps {
	machineId: string;
	manifest: FleetManifestOk | null;
}

export function RemoveMachineDialog(props: RemoveMachineDialogProps) {
	if (!props.open) return null;
	return <RemoveMachineBody {...props} />;
}

function RemoveMachineBody({ onClose, stale, machineId, manifest }: RemoveMachineDialogProps) {
	const uid = useId();
	const { notice, setNotice, copy, commandRef } = useCopy();
	const [deleteKeys, setDeleteKeys] = useState(false);
	const lastName = useRef(machineId);
	const machine = manifest?.machines.find(m => m.id === machineId);
	if (machine) lastName.current = machine.name;
	const name = lastName.current;

	const built = manifest ? buildRemoveCommand(machineId, manifest, deleteKeys) : null;
	const gone = manifest !== null && !machine;
	const blockReason = manifest && machine ? removeBlockReason(machineId, manifest) : null;
	const command = built?.ok ? built.command : null;

	return (
		<Modal
			open
			title={`Remove ${name}`}
			onClose={onClose}
			cancelLabel="Close"
			primaryAction={{
				label: "Copy command",
				onClick: () => command && void copy(command),
				ariaDisabled: command === null,
			}}
		>
			<div className="fd-form">
				<StaleLine stale={stale} />
				{gone ? (
					<p role="status">{name} is no longer in the manifest.</p>
				) : !manifest ? (
					<p role="status">The fleet manifest couldn't be read, so there is no command to copy.</p>
				) : blockReason ? (
					<p role="status">{blockReason}</p>
				) : (
					<>
						<p>
							{name} ({machineId}) will be removed from the fleet manifest, and the hub will restart so it stops
							listing the machine. The machine itself isn't touched: its files and any software on it stay.
						</p>
						<div className="fd-field">
							<label className="fd-choice">
								<input
									type="checkbox"
									checked={deleteKeys}
									aria-describedby={`${uid}-keys-hint`}
									onChange={() => {
										setDeleteKeys(v => !v);
										setNotice(null);
									}}
								/>
								Also delete its keys
							</label>
							<p id={`${uid}-keys-hint`} className="fd-hint">
								Deletes this machine's keys from the secret store. Choose this if the machine is retired or
								lost. Leave it off if you may add the machine back later.
							</p>
						</div>
						{deleteKeys && (
							<Warning>The keys can't be recovered. Adding {machineId} back later creates new keys.</Warning>
						)}
						<CommandBox command={command} commandRef={commandRef} />
						<p className="fd-hint">{RUN_NOTE}</p>
					</>
				)}
				<NoticeLine notice={notice} />
			</div>
		</Modal>
	);
}

// --- Make hub --------------------------------------------------------------

export interface MakeHubDialogProps extends DialogProps, MissingProps {
	manifest: FleetManifestOk;
}

export function MakeHubDialog(props: MakeHubDialogProps) {
	if (!props.open) return null;
	return <MakeHubBody {...props} />;
}

function MakeHubBody({ onClose, stale, manifest, manifestMissing }: MakeHubDialogProps) {
	const { notice, copy, commandRef } = useCopy();
	const openedStandby = useRef(manifest.standby);
	const nameOf = (id: string | null) => manifest.machines.find(m => m.id === id)?.name ?? id ?? "";
	const openedName = useRef(nameOf(manifest.standby));
	const parentName = nameOf(manifest.parent);

	// The command is only built for the standby the dialog opened for; if it changed, copying is blocked.
	const changed = manifest.standby !== openedStandby.current;
	const built = changed || manifestMissing ? null : buildMigrateCommand(manifest);
	const command = built?.ok ? built.command : null;

	return (
		<Modal
			open
			title={`Make ${openedName.current} the hub`}
			onClose={onClose}
			cancelLabel="Close"
			primaryAction={{
				label: "Copy command",
				onClick: () => command && void copy(command),
				ariaDisabled: command === null,
			}}
		>
			<div className="fd-form">
				<StaleLine stale={stale} />
				{manifestMissing ? (
					<p role="status">{MISSING_NOTE} There is no command to copy.</p>
				) : changed ? (
					<p role="status">
						{manifest.standby
							? `The standby changed to ${nameOf(manifest.standby)} while this dialog was open. Close it and open Make hub again.`
							: "The standby was cleared while this dialog was open, so there is no command to copy."}
					</p>
				) : built && !built.ok ? (
					<p role="status">{built.reason}</p>
				) : (
					<>
						<p>
							This moves the hub, and with it the dashboard, from {parentName} to {openedName.current}.{" "}
							{parentName} stops serving as the hub, and its data stays.
						</p>
						<Warning>
							The dashboard pauses while the move runs, for a few minutes. Sessions that are running on other
							machines keep running. Don't start it in the middle of important work.
						</Warning>
						<CommandBox command={command} commandRef={commandRef} />
						<p className="fd-hint">
							If the run stops part-way, fleetctl prints the exact resume, abort and rollback commands. Use
							those; don't start a second migration.
						</p>
						<p className="fd-hint">
							Run this on the admin machine. This page will lose the hub for a while, and it may need a refresh
							afterwards.
						</p>
					</>
				)}
				<NoticeLine notice={notice} />
			</div>
		</Modal>
	);
}

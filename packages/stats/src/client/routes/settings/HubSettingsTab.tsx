import { useMemo, useState } from "react";
import { useFleet } from "../../app/machine";
import {
	getSettingsList,
	type HubSetting,
	resetHubSetting,
	saveHubSetting,
	StaleSettingError,
} from "../../data/hub-settings";
import { ownerNameOf, usePrincipal } from "../../data/me";
import { useQuery } from "../../data/query";
import { EmptyState, SearchInput } from "../../ui";
import { AuthenticatorCard } from "./AuthenticatorCard";
import { AssignmentEditor, EscalationEditor } from "./InboxRulesEditors";
import { CANCELLED, failureText, isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./access-common";

/** A setting's value as the text of its field. */
export function valueToDraft(setting: HubSetting, value: unknown = setting.value): string {
	if (setting.secret) return "";
	if (value === null || value === undefined) return "";
	switch (setting.kind) {
		case "bool":
			return value === true ? "true" : "false";
		case "str_list":
			return Array.isArray(value) ? value.join("\n") : "";
		case "int_list":
			return Array.isArray(value) ? value.join(", ") : "";
		case "int":
		case "float":
		case "str":
		case "machine":
		case "every_or_int":
			return String(value);
		case "machines":
		case "choice_list":
		// Their editors write compact JSON, so an untouched row compares equal to the hub's value.
		case "escalation_rules":
		case "assignment_rule":
			return JSON.stringify(value);
		default:
			return JSON.stringify(value, null, 2);
	}
}

export function rangeText(setting: HubSetting): string | null {
	const { low, high } = setting;
	const unit = setting.unit ? ` ${setting.unit}` : "";
	if (low !== null && high !== null) return `${setting.label} must be between ${low} and ${high}${unit}.`;
	if (low !== null) return `${setting.label} must be at least ${low}${unit}.`;
	return null;
}

/** The value to send for the text in the field, or the problem in the hub's words. */
export function parseDraft(setting: HubSetting, draft: string): { value: unknown } | { error: string } {
	const text = draft.trim();
	switch (setting.kind) {
		case "bool":
			return { value: text === "true" };
		case "int":
		case "float": {
			if (text === "")
				return setting.default === null
					? { value: null }
					: { error: rangeText(setting) ?? `${setting.label} needs a number.` };
			const number = Number(text);
			const wholeProblem = setting.kind === "int" && !Number.isInteger(number);
			const outside =
				(setting.low !== null && number < setting.low) || (setting.high !== null && number > setting.high);
			if (!Number.isFinite(number) || wholeProblem || outside)
				return {
					error: rangeText(setting) ?? `${setting.label} needs a${setting.kind === "int" ? " whole" : ""} number.`,
				};
			return { value: number };
		}
		case "str":
		case "machine":
			return text === "" ? { error: `${setting.label} can't be empty.` } : { value: text };
		case "str_list":
			return {
				value: draft
					.split("\n")
					.map(line => line.trim())
					.filter(Boolean),
			};
		case "int_list": {
			const parts = text === "" ? [] : text.split(/[\s,]+/);
			const numbers = parts.map(Number);
			return numbers.every(Number.isInteger)
				? { value: numbers }
				: { error: `${setting.label} is a list of whole numbers.` };
		}
		case "every_or_int":
			return text === "every"
				? { value: "every" }
				: /^\d+$/.test(text)
					? { value: Number(text) }
					: { error: `${setting.label} is "every" or a number.` };
		default:
			try {
				return { value: JSON.parse(text) };
			} catch {
				return { error: `${setting.label} must be valid JSON.` };
			}
	}
}

function sameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function Editor({
	setting,
	draft,
	onChange,
	disabled,
}: {
	setting: HubSetting;
	draft: string;
	onChange: (text: string) => void;
	disabled: boolean;
}) {
	const fleet = useFleet();
	const id = `setting-${setting.name}`;
	if (setting.kind === "bool")
		return (
			<label className="ops-check" htmlFor={id}>
				<input
					id={id}
					type="checkbox"
					checked={draft === "true"}
					disabled={disabled}
					onChange={e => onChange(e.target.checked ? "true" : "false")}
				/>
				<span>{draft === "true" ? "On" : "Off"}</span>
			</label>
		);
	if (setting.kind === "machine")
		return (
			<select id={id} className="input" value={draft} disabled={disabled} onChange={e => onChange(e.target.value)}>
				{!fleet?.some(m => m.id === draft) && <option value={draft}>{draft || "Pick a machine"}</option>}
				{(fleet ?? []).map(m => (
					<option key={m.id} value={m.id}>
						{m.name}
					</option>
				))}
			</select>
		);
	if (setting.kind === "choice_list" || setting.kind === "machines") {
		const options = setting.kind === "machines" ? (fleet ?? []).map(m => m.id) : setting.choices;
		let picked: string[] = [];
		try {
			picked = JSON.parse(draft || "[]") as string[];
		} catch {
			picked = [];
		}
		return (
			<fieldset id={id} className="access-choices" disabled={disabled}>
				{options.map(option => (
					<label key={option} className="ops-check">
						<input
							type="checkbox"
							checked={picked.includes(option)}
							onChange={() =>
								onChange(
									JSON.stringify(
										options.filter(o => (o === option ? !picked.includes(o) : picked.includes(o))),
									),
								)
							}
						/>
						<span>{option}</span>
					</label>
				))}
			</fieldset>
		);
	}
	if (setting.kind === "escalation_rules")
		return <EscalationEditor id={id} draft={draft} onChange={onChange} disabled={disabled} />;
	if (setting.kind === "assignment_rule")
		return <AssignmentEditor id={id} draft={draft} onChange={onChange} disabled={disabled} />;
	if (setting.secret)
		return (
			<input
				id={id}
				className="input"
				type="password"
				autoComplete="new-password"
				placeholder={(setting.value as { set?: boolean } | null)?.set ? "set (type to replace)" : "not set"}
				value={draft}
				disabled={disabled}
				onChange={e => onChange(e.target.value)}
			/>
		);
	if (setting.kind === "str_list" || !["int", "float", "str", "int_list", "every_or_int"].includes(setting.kind))
		return (
			<textarea
				id={id}
				className="input access-textarea"
				rows={Math.min(8, Math.max(2, draft.split("\n").length))}
				value={draft}
				disabled={disabled}
				spellCheck={false}
				onChange={e => onChange(e.target.value)}
			/>
		);
	return (
		<input
			id={id}
			className="input"
			type="text"
			inputMode={setting.kind === "int" || setting.kind === "float" ? "decimal" : undefined}
			value={draft}
			disabled={disabled}
			placeholder={setting.default === null ? "none" : undefined}
			onChange={e => onChange(e.target.value)}
		/>
	);
}

function SettingRowView({ setting, onChanged }: { setting: HubSetting; onChanged: () => void }) {
	const owner = ownerNameOf(usePrincipal().person);
	const [draft, setDraft] = useState(() => valueToDraft(setting));
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState<"save" | "reset" | null>(null);
	const current = valueToDraft(setting);
	const [seen, setSeen] = useState(setting.version);
	// The hub's value moved on (a save here, or a refresh): the field follows unless it is being edited.
	if (seen !== setting.version) {
		setSeen(setting.version);
		setDraft(current);
	}
	const changed = setting.secret ? draft !== "" : draft !== current;
	const atDefault = !setting.secret && sameValue(setting.value, setting.default);

	const run = async (kind: "save" | "reset") => {
		setNotice(null);
		let value: unknown;
		if (kind === "save") {
			const parsed = parseDraft(setting, draft);
			if ("error" in parsed) return setNotice({ tone: "bad", text: parsed.error });
			value = parsed.value;
		}
		setBusy(kind);
		try {
			const saved =
				kind === "save"
					? await saveHubSetting(setting.name, value, setting.version)
					: await resetHubSetting(setting.name, setting.version);
			// 202: the owner has to approve a digest change for somebody else; what is stored is unchanged.
			if (saved.pending && saved.pending.length > 0)
				setNotice({ tone: "warn", text: `Waiting for ${owner} to approve. Nothing changes until they do.` });
			else setNotice({ tone: "ok", text: saved.saved });
			onChanged();
		} catch (error) {
			if (isCancelled(error)) setNotice(CANCELLED);
			else if (error instanceof StaleSettingError) {
				setNotice({
					tone: "bad",
					text: "This setting changed while you were editing. The latest value is shown; try again.",
				});
				onChanged();
			} else setNotice({ tone: "bad", text: failureText(error) });
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="access-setting" data-name={setting.name}>
			<div className="access-setting-head">
				<label htmlFor={`setting-${setting.name}`} className="access-setting-label">
					{setting.label}
				</label>
				{setting.ownerOnly && (
					<span className="badge" data-tone="accent">
						Owner only
					</span>
				)}
			</div>
			{setting.help && <p className="ops-dim">{setting.help}</p>}
			<Editor setting={setting} draft={draft} onChange={setDraft} disabled={busy !== null} />
			<div className="access-setting-foot">
				<span className="ops-dim">
					{setting.secret
						? "The value is never shown."
						: `Starting value: ${setting.default === null ? "none" : valueToDraft(setting, setting.default).replace(/\n/g, ", ") || "none"}${setting.low !== null && setting.high !== null ? ` · ${setting.low}–${setting.high}${setting.unit ? ` ${setting.unit}` : ""}` : ""}`}
				</span>
				<span className="ops-actions">
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="primary"
						disabled={!changed || busy !== null}
						onClick={() => void run("save")}
					>
						{busy === "save" ? "Saving…" : "Save"}
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						disabled={atDefault || busy !== null}
						onClick={() => void run("reset")}
					>
						{busy === "reset" ? "Resetting…" : "Reset"}
					</button>
				</span>
			</div>
			<NoticeLine notice={notice} />
		</div>
	);
}

/** Settings › Settings: every value the hub lets this person change, with Save and Reset. A save that loosens a safeguard asks for a code. */
export function HubSettingsTab({ active }: { active: boolean }) {
	const owner = ownerNameOf(usePrincipal().person);
	const list = useQuery(["hub-settings-list"], ({ signal }) => getSettingsList(signal), {
		enabled: active,
		scope: "local",
	});
	useRevalidate(list, active);
	const [filter, setFilter] = useState("");
	const groups = useMemo(() => {
		const needle = filter.trim().toLowerCase();
		const out = new Map<string, HubSetting[]>();
		for (const setting of list.data?.settings ?? []) {
			if (needle && !`${setting.label} ${setting.name}`.toLowerCase().includes(needle)) continue;
			out.set(setting.page, [...(out.get(setting.page) ?? []), setting]);
		}
		return [...out.entries()];
	}, [list.data, filter]);

	return (
		<section aria-label="Settings" className="access-tab">
			<div className="access-toolbar">
				<p className="ops-dim">
					Changes take effect at once, with no restart. Every change is written to the audit with the old and new
					value.
				</p>
				<SearchInput value={filter} onChange={setFilter} placeholder="Filter settings" label="Filter settings" />
			</div>
			<AuthenticatorCard active={active} />
			<Loaded query={list} what="the settings">
				{data =>
					data.settings.length === 0 ? (
						<EmptyState title="Nothing to change" hint={`Ask ${owner} if you need to change a setting.`} />
					) : groups.length === 0 ? (
						<EmptyState title="No setting matches" hint={`Nothing matches “${filter}”.`} />
					) : (
						groups.map(([page, rows]) => (
							<details key={page} className="access-group" open={filter !== "" || page === groups[0]?.[0]}>
								<summary>
									{page} <span className="ops-dim">({rows.length})</span>
								</summary>
								{rows.map(setting => (
									<SettingRowView key={setting.name} setting={setting} onChanged={list.refetch} />
								))}
							</details>
						))
					)
				}
			</Loaded>
		</section>
	);
}

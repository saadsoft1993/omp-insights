import { Plus, Trash2 } from "lucide-react";
import { getPersonChoices, OWNER_ASSIGNEE } from "../../data/inbox";
import { useQuery } from "../../data/query";
import { failureText } from "./access-common";

/** Who an escalation or an assignment can name: the owner, the people the hub lists, and anyone already in the value. `error` says why the list is incomplete. */
function usePersonChoices(current: readonly string[]): {
	choices: { id: string; name: string }[];
	error: string | null;
} {
	const people = useQuery(["hub-person-choices"], ({ signal }) => getPersonChoices(signal), { scope: "local" });
	const out = new Map<string, string>([[OWNER_ASSIGNEE, "Owner"]]);
	for (const person of people.data?.people ?? []) out.set(person.id, person.name);
	for (const id of current) if (!out.has(id)) out.set(id, id);
	const choices = [...out].map(([id, name]) => ({ id, name }));
	return { choices, error: people.error ? `Could not load the people: ${failureText(people.error)}` : null };
}

function ChoicesError({ error }: { error: string | null }) {
	return error ? (
		<p className="access-error" role="alert">
			{error}
		</p>
	) : null;
}

interface EscalationRule {
	scope: string;
	minutes: number;
	people: string[];
}

function parse<T>(draft: string, fallback: T): T {
	try {
		return JSON.parse(draft || "null") ?? fallback;
	} catch {
		return fallback;
	}
}

export const SCOPE_HINT = "all, machine:<id>, project:<key> or session:<machine>/<id>";

/** Settings › Escalation: after how long an unanswered item is also told to more people, per scope. */
export function EscalationEditor({
	id,
	draft,
	onChange,
	disabled,
}: {
	id: string;
	draft: string;
	onChange: (text: string) => void;
	disabled: boolean;
}) {
	const rules = parse<EscalationRule[]>(draft, []);
	const { choices, error } = usePersonChoices(rules.flatMap(rule => rule.people));
	const set = (next: EscalationRule[]) => onChange(JSON.stringify(next));
	const patch = (index: number, change: Partial<EscalationRule>) =>
		set(rules.map((rule, i) => (i === index ? { ...rule, ...change } : rule)));
	return (
		<div id={id} className="access-rules">
			<ChoicesError error={error} />
			{rules.length === 0 && <p className="ops-dim">No escalation: nobody else is told when an item waits.</p>}
			{rules.map((rule, index) => (
				<fieldset
					key={index}
					className="access-choices"
					disabled={disabled}
					aria-label={`Escalation rule ${index + 1}`}
				>
					<label>
						Scope{" "}
						<input
							className="input"
							type="text"
							value={rule.scope}
							placeholder={SCOPE_HINT}
							aria-label={`Scope of rule ${index + 1}`}
							onChange={e => patch(index, { scope: e.target.value.trim() })}
						/>
					</label>
					<label>
						After{" "}
						<input
							className="input"
							type="number"
							min={1}
							max={1440}
							value={rule.minutes}
							aria-label={`Minutes before rule ${index + 1} fires`}
							onChange={e => patch(index, { minutes: Number(e.target.value) })}
						/>{" "}
						minutes
					</label>
					<span className="ops-dim">Tell</span>
					{choices.map(person => (
						<label key={person.id} className="ops-check">
							<input
								type="checkbox"
								checked={rule.people.includes(person.id)}
								onChange={() =>
									patch(index, {
										people: rule.people.includes(person.id)
											? rule.people.filter(p => p !== person.id)
											: [...rule.people, person.id],
									})
								}
							/>
							<span>{person.name}</span>
						</label>
					))}
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						aria-label={`Remove rule ${index + 1}`}
						onClick={() => set(rules.filter((_, i) => i !== index))}
					>
						<Trash2 size={13} /> Remove
					</button>
				</fieldset>
			))}
			<button
				type="button"
				className="btn"
				data-size="sm"
				disabled={disabled}
				onClick={() => set([...rules, { scope: "all", minutes: 15, people: [OWNER_ASSIGNEE] }])}
			>
				<Plus size={13} /> Add a rule
			</button>
			<p className="ops-dim">One rule per scope; the most specific scope wins. {SCOPE_HINT}.</p>
		</div>
	);
}

interface Assignment {
	mode: "default" | "named";
	named: { scope: string; person: string }[];
}

/** Settings › Assignment: who a new inbox item goes to by default, or a named person per scope. */
export function AssignmentEditor({
	id,
	draft,
	onChange,
	disabled,
}: {
	id: string;
	draft: string;
	onChange: (text: string) => void;
	disabled: boolean;
}) {
	const value = parse<Assignment>(draft, { mode: "default", named: [] });
	const { choices, error } = usePersonChoices(value.named.map(row => row.person));
	const set = (next: Assignment) => onChange(JSON.stringify(next));
	return (
		<div id={id} className="access-rules">
			<ChoicesError error={error} />
			<fieldset className="access-choices" disabled={disabled}>
				<legend>New items go to</legend>
				{(
					[
						["default", "Whoever can answer them by default"],
						["named", "A named person per scope"],
					] as const
				).map(([mode, label]) => (
					<label key={mode} className="ops-check">
						<input
							type="radio"
							name={`${id}-mode`}
							checked={value.mode === mode}
							onChange={() => set({ ...value, mode })}
						/>
						<span>{label}</span>
					</label>
				))}
			</fieldset>
			{value.mode === "named" && (
				<>
					{value.named.length === 0 && <p className="ops-dim">Add a scope and the person who gets its items.</p>}
					{value.named.map((row, index) => (
						<fieldset
							key={index}
							className="access-choices"
							disabled={disabled}
							aria-label={`Assignment ${index + 1}`}
						>
							<input
								className="input"
								type="text"
								value={row.scope}
								placeholder={SCOPE_HINT}
								aria-label={`Scope of assignment ${index + 1}`}
								onChange={e =>
									set({
										...value,
										named: value.named.map((r, i) =>
											i === index ? { ...r, scope: e.target.value.trim() } : r,
										),
									})
								}
							/>
							<select
								className="input"
								value={row.person}
								aria-label={`Person for assignment ${index + 1}`}
								onChange={e =>
									set({
										...value,
										named: value.named.map((r, i) => (i === index ? { ...r, person: e.target.value } : r)),
									})
								}
							>
								{choices.map(person => (
									<option key={person.id} value={person.id}>
										{person.name}
									</option>
								))}
							</select>
							<button
								type="button"
								className="btn"
								data-size="sm"
								data-variant="danger"
								aria-label={`Remove assignment ${index + 1}`}
								onClick={() => set({ ...value, named: value.named.filter((_, i) => i !== index) })}
							>
								<Trash2 size={13} /> Remove
							</button>
						</fieldset>
					))}
					<button
						type="button"
						className="btn"
						data-size="sm"
						disabled={disabled}
						onClick={() => set({ ...value, named: [...value.named, { scope: "all", person: OWNER_ASSIGNEE }] })}
					>
						<Plus size={13} /> Add an assignment
					</button>
				</>
			)}
			<p className="ops-dim">Terminal dialogs always go to the owner. {SCOPE_HINT}.</p>
		</div>
	);
}

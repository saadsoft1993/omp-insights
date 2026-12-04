import { useEffect, useMemo } from "react";
import { useFleet } from "../../app/machine";
import { getHubSessions } from "../../data/hub";
import { PICK_SCOPE, type ProjectRoot, type ScopeKind, scopeKind } from "../../data/people";
import { useQuery } from "../../data/query";
import { Field } from "./access-common";

const KINDS: { value: ScopeKind; label: string }[] = [
	{ value: "all", label: "Everything" },
	{ value: "machine", label: "A machine" },
	{ value: "project", label: "A project" },
	{ value: "session", label: "One session" },
];

/** What the picker holds, as the hub's scope text: `all`, `machine:<id>`, `project:<key>`, `session:<machine>/<id>`. */
export interface ScopePickerProps {
	value: string;
	onChange: (scope: string) => void;
	/** Defined project folders: a project grant can only name a key that has folders. */
	roots: readonly ProjectRoot[];
	error?: string | null;
	/** Only these kinds are offered (a grant that needs Everything). */
	only?: readonly ScopeKind[];
}

function machineOf(scope: string): string {
	return scope.startsWith("machine:")
		? scope.slice(8)
		: scope.startsWith("session:")
			? scope.slice(8).split("/")[0]
			: "";
}

/** Everything / a machine / a project / one session, each with its own list to pick from. */
export function ScopePicker({ value, onChange, roots, error, only }: ScopePickerProps) {
	const fleet = useFleet();
	const kind = scopeKind(value);
	const kinds = KINDS.filter(k => !only || only.includes(k.value));
	const sessions = useQuery(["hub-sessions"], ({ signal }) => getHubSessions(signal), {
		enabled: kind === "session",
		scope: "local",
		streamed: true,
	});
	const projects = useMemo(() => [...new Set(roots.map(root => root.key))].sort(), [roots]);
	const rows = useMemo(
		() =>
			(sessions.data?.sessions ?? []).flatMap(session => {
				const machine = session.machine ?? fleet?.find(m => m.self)?.id ?? "";
				return session.sessionId && machine
					? [
							{
								scope: `session:${machine}/${session.sessionId}`,
								label: `${session.sessionName || session.sessionId.slice(0, 8)} on ${machine}`,
							},
						]
					: [];
			}),
		[sessions.data, fleet],
	);

	// A kind with a single possible choice picks it, so the form is never left with a scope nobody chose.
	useEffect(() => {
		if (kind === "machine" && value === "machine:" && fleet?.length === 1) onChange(`machine:${fleet[0]!.id}`);
	}, [kind, value, fleet, onChange]);

	const setKind = (next: ScopeKind) => onChange(next === "all" ? "all" : `${next}:`);

	return (
		<fieldset className="access-scope">
			<legend>What to share</legend>
			<Field label="Share" error={kind === "all" ? error : null}>
				{props => (
					<select
						{...props}
						className="input"
						value={kind}
						onChange={event => setKind(event.target.value as ScopeKind)}
					>
						{kinds.map(k => (
							<option key={k.value} value={k.value}>
								{k.label}
							</option>
						))}
					</select>
				)}
			</Field>
			{kind === "machine" && (
				<Field label="Machine" error={error}>
					{props =>
						fleet ? (
							<select
								{...props}
								className="input"
								value={machineOf(value)}
								onChange={event => onChange(event.target.value ? `machine:${event.target.value}` : "machine:")}
							>
								<option value="">{PICK_SCOPE}</option>
								{fleet.map(m => (
									<option key={m.id} value={m.id}>
										{m.name}
									</option>
								))}
							</select>
						) : (
							<input
								{...props}
								type="text"
								className="input"
								value={machineOf(value)}
								placeholder="machine id"
								onChange={event => onChange(`machine:${event.target.value.trim()}`)}
							/>
						)
					}
				</Field>
			)}
			{kind === "project" && (
				<Field
					label="Project"
					error={error}
					hint={projects.length === 0 ? "No project has folders yet. Add them under Projects first." : undefined}
				>
					{props => (
						<select
							{...props}
							className="input"
							value={value.slice(8)}
							onChange={event => onChange(event.target.value ? `project:${event.target.value}` : "project:")}
						>
							<option value="">{PICK_SCOPE}</option>
							{projects.map(key => (
								<option key={key} value={key}>
									{key}
								</option>
							))}
						</select>
					)}
				</Field>
			)}
			{kind === "session" && (
				<Field
					label="Session"
					error={error}
					hint={
						sessions.error
							? `Could not load the sessions: ${sessions.error.message}`
							: rows.length === 0 && sessions.data
								? "No live sessions to share right now."
								: undefined
					}
				>
					{props => (
						<select
							{...props}
							className="input"
							value={rows.some(r => r.scope === value) ? value : ""}
							onChange={event => onChange(event.target.value || "session:")}
						>
							<option value="">{sessions.data || sessions.error ? PICK_SCOPE : "Loading sessions…"}</option>
							{rows.map(row => (
								<option key={row.scope} value={row.scope}>
									{row.label}
								</option>
							))}
						</select>
					)}
				</Field>
			)}
		</fieldset>
	);
}

/** True when the scope text names something (a kind with no choice yet, like `project:`, does not). */
export function scopeChosen(scope: string): boolean {
	return scope === "all" || /^(machine|project):.+/.test(scope) || /^session:[^/]+\/.+/.test(scope);
}

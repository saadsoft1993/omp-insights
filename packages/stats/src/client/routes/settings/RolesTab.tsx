import { Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
	createRole,
	editRole,
	EVERYTHING_ONLY,
	getRoles,
	PERMISSIONS,
	permissionLabel,
	permissionWarnings,
	plural,
	refusal,
	retireRole,
	ROLE_NAME_PROBLEM,
	type Role,
	type RolesAnswer,
} from "../../data/people";
import { useQuery } from "../../data/query";
import { type Column, EmptyState, Modal, Table } from "../../ui";
import { Field, isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./access-common";

/** Grantable permission ids in the PRD's order; one the hub adds later follows, under its own id. */
function orderedPermissions(grantable: readonly string[]): string[] {
	const known = Object.keys(PERMISSIONS).filter(id => grantable.includes(id));
	return [...known, ...grantable.filter(id => !(id in PERMISSIONS)).sort()];
}

type Dialog = { kind: "edit"; role: Role | null } | { kind: "retire"; role: Role } | null;

export function RolesTab({ active }: { active: boolean }) {
	const roles = useQuery(["hub-roles"], ({ signal }) => getRoles(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(roles, active);
	const [dialog, setDialog] = useState<Dialog>(null);
	const [notice, setNotice] = useState<Notice | null>(null);

	const columns: Column<Role>[] = [
		{
			key: "name",
			header: "Role",
			sort: r => r.name.toLowerCase(),
			render: r => (
				<span className="ops-pc-text">
					<span className="ops-pc-title">
						{r.name}
						{r.template && (
							<span className="badge ops-this" data-tone="accent">
								Template
							</span>
						)}
					</span>
				</span>
			),
		},
		{
			key: "permissions",
			header: "Can do",
			wrap: true,
			render: r =>
				r.permissions.length === 0 ? (
					<span className="ops-dim">Nothing yet</span>
				) : (
					<span className="access-chips">
						{r.permissions.map(id => (
							<span key={id} className="badge" data-tone="neutral">
								{permissionLabel(id)}
							</span>
						))}
					</span>
				),
		},
		{
			key: "used",
			header: "In use",
			kind: "number",
			width: 100,
			sort: r => r.used,
			render: r => plural(r.used, "grant"),
		},
		{
			key: "actions",
			header: "",
			kind: "actions",
			render: r => (
				<span className="ops-actions">
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => setDialog({ kind: "edit", role: r })}
						aria-label={`Edit ${r.name}`}
					>
						<Pencil size={13} /> Edit
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						onClick={() => setDialog({ kind: "retire", role: r })}
						aria-label={`Retire ${r.name}`}
					>
						<Trash2 size={13} /> Retire
					</button>
				</span>
			),
		},
	];

	return (
		<section aria-label="Roles" className="access-tab">
			<div className="access-toolbar">
				<p className="ops-dim">
					{roles.data?.ownerOnlyNote ?? "Some actions are owner-only and can't be given to anyone."} A change to a
					role reaches everyone who holds it on their next request.
				</p>
				<button
					type="button"
					className="btn"
					data-variant="primary"
					onClick={() => setDialog({ kind: "edit", role: null })}
				>
					<Plus size={14} /> New role
				</button>
			</div>
			<NoticeLine notice={notice} />
			<Loaded query={roles} what="the roles">
				{data => (
					<Table
						columns={columns}
						rows={data.roles}
						rowKey={r => r.id}
						dense
						empty={
							<EmptyState
								title="No roles yet"
								hint="Create a role to say what a person may do on what you share with them."
							/>
						}
					/>
				)}
			</Loaded>
			{dialog?.kind === "edit" && roles.data && (
				<RoleDialog
					role={dialog.role}
					answer={roles.data}
					onClose={() => setDialog(null)}
					onDone={text => {
						roles.refetch();
						setDialog(null);
						setNotice({ tone: "ok", text });
					}}
				/>
			)}
			{dialog?.kind === "retire" && (
				<RetireDialog
					role={dialog.role}
					onClose={() => setDialog(null)}
					onDone={text => {
						roles.refetch();
						setDialog(null);
						setNotice({ tone: "ok", text });
					}}
				/>
			)}
		</section>
	);
}

function RoleDialog({
	role,
	answer,
	onClose,
	onDone,
}: {
	role: Role | null;
	answer: RolesAnswer;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const [name, setName] = useState(role?.name ?? "");
	const [picked, setPicked] = useState<string[]>(role?.permissions ?? []);
	const [error, setError] = useState<{ field: string | null; message: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const warnings = permissionWarnings(picked, answer.instructClass, answer.instructWarning);

	const toggle = (id: string) => setPicked(list => (list.includes(id) ? list.filter(x => x !== id) : [...list, id]));
	const submit = async () => {
		if (name.trim() === "") return setError({ field: "name", message: ROLE_NAME_PROBLEM });
		setBusy(true);
		setError(null);
		try {
			if (role === null) {
				const created = await createRole(name.trim(), picked);
				onDone(`Created ${created.role.name}. It can be shared right away.`);
			} else {
				const change: { name?: string; permissions?: string[] } = {};
				if (name.trim() !== role.name) change.name = name.trim();
				const same = picked.length === role.permissions.length && picked.every(id => role.permissions.includes(id));
				if (!same) change.permissions = picked;
				const saved = await editRole(role.id, change);
				const parts = [
					saved.added.length > 0 ? `added ${saved.added.map(permissionLabel).join(", ")}` : "",
					saved.removed.length > 0 ? `removed ${saved.removed.map(permissionLabel).join(", ")}` : "",
				].filter(Boolean);
				onDone(`Saved ${saved.role.name}${parts.length > 0 ? `: ${parts.join("; ")}` : ""}. In effect now.`);
			}
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal
			open
			title={role ? `Edit ${role.name}` : "New role"}
			onClose={onClose}
			primaryAction={{ label: busy ? "Saving…" : "Save", onClick: () => void submit(), disabled: busy }}
		>
			<div className="access-form">
				<Field label="Role name" error={error?.field === "name" ? error.message : null}>
					{props => (
						<input
							{...props}
							type="text"
							className="input"
							value={name}
							onChange={e => setName(e.target.value)}
							autoComplete="off"
						/>
					)}
				</Field>
				<fieldset className="access-perms">
					<legend>What this role may do</legend>
					{orderedPermissions(answer.grantable).map(id => (
						<label key={id} className="ops-check" title={PERMISSIONS[id]?.hint}>
							<input type="checkbox" checked={picked.includes(id)} onChange={() => toggle(id)} />
							<span>
								{permissionLabel(id)}
								{EVERYTHING_ONLY[id] && <span className="ops-dim"> · Everything only</span>}
								{PERMISSIONS[id] && <span className="ops-dim access-perm-hint">{PERMISSIONS[id].hint}</span>}
							</span>
						</label>
					))}
				</fieldset>
				<p className="ops-dim">{answer.ownerOnlyNote}</p>
				{warnings.map(text => (
					<p key={text} className="hub-notice" data-tone="warn">
						{text}
					</p>
				))}
				{error && error.field !== "name" && (
					<p className="access-error" role="alert">
						{error.message}
					</p>
				)}
			</div>
		</Modal>
	);
}

function RetireDialog({ role, onClose, onDone }: { role: Role; onClose: () => void; onDone: (text: string) => void }) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		if (role.used > 0)
			return setError(`This role is used by ${plural(role.used, "grant")}. Change or revoke them first.`);
		setBusy(true);
		setError(null);
		try {
			await retireRole(role.id);
			onDone(`Retired ${role.name}.`);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Retire ${role.name}?`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Retiring…" : "Retire", onClick: () => void submit(), disabled: busy }}
		>
			<p>The role is hidden and can't be given again. What it allowed in past grants stays in the audit.</p>
			{error && (
				<p className="access-error" role="alert">
					{error}
				</p>
			)}
		</Modal>
	);
}

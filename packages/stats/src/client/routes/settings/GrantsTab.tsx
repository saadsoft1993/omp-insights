import { Pencil, Plus, Undo2 } from "lucide-react";
import { useState } from "react";
import {
	changeGrant,
	createGrant,
	type ExpiryChoice,
	expiryOptions,
	getGrants,
	getPeople,
	getRoles,
	getRoots,
	PICK_ROLE,
	PICK_SCOPE,
	type PersonGrant,
	permissionWarnings,
	pktDateTime,
	refusal,
	revokeGrant,
	scopeLabel,
	sharedLine,
	timeLeft,
} from "../../data/people";
import { useQuery } from "../../data/query";
import { type Column, EmptyState, Modal, Table } from "../../ui";
import { Field, isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./access-common";
import { ScopePicker, scopeChosen } from "./ScopePicker";

type Dialog = { kind: "share" } | { kind: "edit"; grant: PersonGrant } | { kind: "revoke"; grant: PersonGrant } | null;

export function GrantsTab({ active }: { active: boolean }) {
	const grants = useQuery(["hub-grants"], ({ signal }) => getGrants(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(grants, active);
	const [dialog, setDialog] = useState<Dialog>(null);
	const [notice, setNotice] = useState<Notice | null>(null);

	const done = (text: string) => {
		grants.refetch();
		setDialog(null);
		setNotice({ tone: "ok", text });
	};
	const nowSeconds = (grants.data?.now ?? Date.now()) / 1000;

	const columns: Column<PersonGrant>[] = [
		{
			key: "person",
			header: "Person",
			sort: g => g.person.toLowerCase(),
			render: g => g.person,
		},
		{ key: "role", header: "Role", sort: g => g.role.toLowerCase(), render: g => g.role },
		{ key: "scope", header: "Scope", wrap: true, sort: g => scopeLabel(g.scope), render: g => scopeLabel(g.scope) },
		{
			key: "ends",
			header: "Ends",
			kind: "date",
			sort: g => g.expiresAt ?? Number.MAX_SAFE_INTEGER,
			render: g => (g.expiresAt === null ? <span className="ops-dim">No expiry</span> : pktDateTime(g.expiresAt)),
		},
		{
			key: "left",
			header: "Time left",
			width: 120,
			render: g => <span className="ops-dim">{timeLeft(g.expiresAt, nowSeconds)}</span>,
		},
		{
			key: "actions",
			header: "",
			kind: "actions",
			render: g => (
				<span className="ops-actions">
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => setDialog({ kind: "edit", grant: g })}
						aria-label={`Edit ${g.person}'s ${g.role} grant on ${scopeLabel(g.scope)}`}
					>
						<Pencil size={13} /> Edit
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						onClick={() => setDialog({ kind: "revoke", grant: g })}
						aria-label={`Revoke ${g.person}'s ${g.role} grant on ${scopeLabel(g.scope)}`}
					>
						<Undo2 size={13} /> Revoke
					</button>
				</span>
			),
		},
	];

	return (
		<section aria-label="Grants" className="access-tab">
			<div className="access-toolbar">
				<p className="ops-dim">
					A grant gives one person one role on everything, a machine, a project or a session. The most specific
					grant wins. Newest first.
				</p>
				<button type="button" className="btn" data-variant="primary" onClick={() => setDialog({ kind: "share" })}>
					<Plus size={14} /> Share
				</button>
			</div>
			<NoticeLine notice={notice} />
			<Loaded query={grants} what="the grants">
				{data => (
					<Table
						columns={columns}
						rows={data.grants}
						rowKey={g => g.id}
						dense
						empty={
							<EmptyState
								title="No active grants"
								hint="Share a session, a project or a machine with someone you added."
							/>
						}
					/>
				)}
			</Loaded>
			{dialog?.kind === "share" && (
				<ShareDialog
					defaultExpiryMin={grants.data?.defaultExpiryMin}
					onClose={() => setDialog(null)}
					onDone={done}
				/>
			)}
			{dialog?.kind === "edit" && (
				<EditGrantDialog
					grant={dialog.grant}
					defaultExpiryMin={grants.data?.defaultExpiryMin}
					onClose={() => setDialog(null)}
					onDone={done}
				/>
			)}
			{dialog?.kind === "revoke" && (
				<RevokeDialog grant={dialog.grant} onClose={() => setDialog(null)} onDone={done} />
			)}
		</section>
	);
}

/** The share form: person, role, scope, end. Used by Settings › Grants and, with a scope given, from a session. */
export function ShareDialog({
	scope: initialScope,
	person: initialPerson,
	defaultExpiryMin,
	onClose,
	onDone,
}: {
	scope?: string;
	person?: string;
	defaultExpiryMin?: number | null;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const people = useQuery(["hub-people"], ({ signal }) => getPeople(signal), { scope: "local" });
	useRevalidate(people);
	const roles = useQuery(["hub-roles"], ({ signal }) => getRoles(signal), { scope: "local" });
	useRevalidate(roles);
	const roots = useQuery(["hub-roots"], ({ signal }) => getRoots(signal), { scope: "local" });
	useRevalidate(roots);
	// Opened from a session there is no grants page to take the default end from.
	const defaults = useQuery(["hub-grants"], ({ signal }) => getGrants(signal), { scope: "local" });
	const [person, setPerson] = useState(initialPerson ?? "");
	const [role, setRole] = useState("");
	const [scope, setScope] = useState(initialScope ?? "all");
	const [expiry, setExpiry] = useState<ExpiryChoice>("default");
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);
	const chosenRole = roles.data?.roles.find(r => r.id === role);

	const submit = async () => {
		const found: Record<string, string> = {};
		if (!person) found.person = "Pick a person.";
		if (!role) found.role = PICK_ROLE;
		if (!scopeChosen(scope)) found.scope = PICK_SCOPE;
		setErrors(found);
		setFailure(null);
		if (Object.keys(found).length > 0) return;
		setBusy(true);
		try {
			const made = await createGrant({ person, role, scope, expiry });
			onDone(sharedLine(made.grant.person, made.grant.role, made.grant.expiresAt));
		} catch (e) {
			if (isCancelled(e)) return;
			const { message, field } = refusal(e);
			if (field && ["person", "role", "scope", "expiry"].includes(field)) setErrors({ [field]: message });
			else setFailure(message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal
			open
			title="Share"
			onClose={onClose}
			primaryAction={{ label: busy ? "Sharing…" : "Share", onClick: () => void submit(), disabled: busy }}
		>
			<div className="access-form">
				<Field
					label="Person"
					error={errors.person}
					hint={
						people.data && people.data.people.length === 0
							? "No one has been added yet. Add a person first."
							: undefined
					}
				>
					{props => (
						<select {...props} className="input" value={person} onChange={e => setPerson(e.target.value)}>
							<option value="">Pick a person</option>
							{(people.data?.people ?? []).map(p => (
								<option key={p.id} value={p.id}>
									{p.name}
								</option>
							))}
						</select>
					)}
				</Field>
				<Field label="Role" error={errors.role}>
					{props => (
						<select {...props} className="input" value={role} onChange={e => setRole(e.target.value)}>
							<option value="">Pick a role</option>
							{(roles.data?.roles ?? []).map(r => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</select>
					)}
				</Field>
				<ScopePicker value={scope} onChange={setScope} roots={roots.data?.roots ?? []} error={errors.scope} />
				<Field label="Access ends" error={errors.expiry}>
					{props => (
						<select
							{...props}
							className="input"
							value={expiry}
							onChange={e => setExpiry(e.target.value as ExpiryChoice)}
						>
							{expiryOptions(defaultExpiryMin ?? defaults.data?.defaultExpiryMin).map(o => (
								<option key={o.value} value={o.value}>
									{o.label}
								</option>
							))}
						</select>
					)}
				</Field>
				{permissionWarnings(
					chosenRole?.permissions ?? [],
					roles.data?.instructClass ?? [],
					roles.data?.instructWarning ?? "",
				).map(text => (
					<p key={text} className="hub-notice" data-tone="warn">
						{text}
					</p>
				))}
				{failure && (
					<p className="access-error" role="alert">
						{failure}
					</p>
				)}
			</div>
		</Modal>
	);
}

function EditGrantDialog({
	grant,
	defaultExpiryMin,
	onClose,
	onDone,
}: {
	grant: PersonGrant;
	defaultExpiryMin?: number | null;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const roles = useQuery(["hub-roles"], ({ signal }) => getRoles(signal), { scope: "local" });
	useRevalidate(roles);
	const [role, setRole] = useState(grant.roleId);
	const [expiry, setExpiry] = useState<ExpiryChoice>("default");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const chosen = roles.data?.roles.find(r => r.id === role);

	const submit = async () => {
		const change: { role?: string; expiry?: ExpiryChoice } = {};
		if (role !== grant.roleId) change.role = role;
		if (expiry !== "default") change.expiry = expiry;
		if (!change.role && !change.expiry) return setError("Change the role or the end time, or close this.");
		setBusy(true);
		setError(null);
		try {
			const saved = await changeGrant(grant.id, change);
			onDone(`${sharedLine(saved.grant.person, saved.grant.role, saved.grant.expiresAt)} In effect now.`);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Edit ${grant.person}'s access`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Saving…" : "Save", onClick: () => void submit(), disabled: busy }}
		>
			<div className="access-form">
				<p className="ops-dim">{scopeLabel(grant.scope)}. Giving more access, or a longer end, asks for a code.</p>
				<Field label="Role">
					{props => (
						<select {...props} className="input" value={role} onChange={e => setRole(e.target.value)}>
							{(roles.data?.roles ?? [{ id: grant.roleId, name: grant.role, permissions: [] }]).map(r => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</select>
					)}
				</Field>
				<Field
					label="Access ends"
					hint={grant.expiresAt === null ? "Now: no expiry." : `Now: until ${pktDateTime(grant.expiresAt)}.`}
				>
					{props => (
						<select
							{...props}
							className="input"
							value={expiry}
							onChange={e => setExpiry(e.target.value as ExpiryChoice)}
						>
							{expiryOptions(defaultExpiryMin, true).map(o => (
								<option key={o.value} value={o.value}>
									{o.label}
								</option>
							))}
						</select>
					)}
				</Field>
				{permissionWarnings(
					chosen?.permissions ?? [],
					roles.data?.instructClass ?? [],
					roles.data?.instructWarning ?? "",
				).map(text => (
					<p key={text} className="hub-notice" data-tone="warn">
						{text}
					</p>
				))}
				{error && (
					<p className="access-error" role="alert">
						{error}
					</p>
				)}
			</div>
		</Modal>
	);
}

function RevokeDialog({
	grant,
	onClose,
	onDone,
}: {
	grant: PersonGrant;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		setBusy(true);
		setError(null);
		try {
			await revokeGrant(grant.id);
			onDone(`Revoked ${grant.person}'s ${grant.role} access to ${scopeLabel(grant.scope)}.`);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Revoke ${grant.person}'s access?`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Revoking…" : "Revoke", onClick: () => void submit(), disabled: busy }}
		>
			<p>
				{grant.role} on {scopeLabel(grant.scope)} ends now. Their next request there is refused, and a Watch tab
				they have open closes within seconds.
			</p>
			{error && (
				<p className="access-error" role="alert">
					{error}
				</p>
			)}
		</Modal>
	);
}

import { AtSign, Link2, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { setSlackMemberId } from "../../data/inbox";
import {
	type AclPolicy,
	addPerson,
	expiryOptions,
	type ExpiryChoice,
	getGrants,
	getPeople,
	getRoles,
	getRoots,
	type Person,
	type PairingLink,
	loginProblem,
	makePairingLink,
	NAME_PROBLEM,
	permissionWarnings,
	PICK_SCOPE,
	pktClock,
	pktDateTime,
	plural,
	refusal,
	removePerson,
	renamePerson,
	scopeLabel,
	TAILNET_NOTE,
	timeLeft,
} from "../../data/people";
import { useQuery } from "../../data/query";
import { type Column, EmptyState, Modal, Table } from "../../ui";
import {
	CANCELLED,
	CopyBlock,
	Field,
	isCancelled,
	Loaded,
	type Notice,
	NoticeLine,
	useRevalidate,
} from "./access-common";
import { ScopePicker, scopeChosen } from "./ScopePicker";

interface Issued {
	name: string;
	link: PairingLink;
	acl: AclPolicy | null;
	note: string;
	/** What was saved with the person, for the line above the link. */
	saved: string | null;
}

/** The pairing link and the tailnet lines, shown once after adding a person or making a new link (AC-1.1, AC-1.2). */
function IssuedView({ issued }: { issued: Issued }) {
	return (
		<div className="access-issued">
			{issued.saved && <p role="status">{issued.saved}</p>}
			<h3 className="access-subhead">Pairing link for {issued.name}</h3>
			{issued.link.url ? (
				<>
					<CopyBlock text={issued.link.url} label="Pairing link" />
					<p className="ops-dim">
						Works once, for {issued.name}'s Tailscale login only. Valid until {pktClock(issued.link.expiresAt)}.
					</p>
				</>
			) : (
				<p className="ops-warn" role="alert">
					The hub does not know its own tailnet address, so it can't build the link. Open it from the hub's own
					address and try again.
				</p>
			)}
			<h3 className="access-subhead">Tailnet policy lines</h3>
			{issued.acl ? (
				<CopyBlock text={JSON.stringify(issued.acl, null, 2)} label="Tailnet policy lines" />
			) : (
				<p className="ops-dim">The hub could not work out the lines for its own address.</p>
			)}
			<p className="hub-notice" data-tone="warn">
				{issued.note || `${TAILNET_NOTE} ${issued.name}.`}
			</p>
		</div>
	);
}

type Dialog =
	| { kind: "add" }
	| { kind: "issued"; issued: Issued }
	| { kind: "rename"; person: Person }
	| { kind: "slack"; person: Person }
	| { kind: "remove"; person: Person }
	| null;

export function PeopleTab({ active }: { active: boolean }) {
	const people = useQuery(["hub-people"], ({ signal }) => getPeople(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(people, active);
	const [dialog, setDialog] = useState<Dialog>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);

	const newLink = async (person: Person) => {
		setBusyId(person.id);
		setNotice(null);
		try {
			const made = await makePairingLink(person.id);
			setDialog({
				kind: "issued",
				issued: { name: person.name, link: made.pairing, acl: made.acl, note: made.aclNote, saved: null },
			});
		} catch (error) {
			setNotice(
				isCancelled(error)
					? CANCELLED
					: { tone: "bad", text: `Could not make the pairing link: ${refusal(error).message}` },
			);
		} finally {
			setBusyId(null);
		}
	};

	const columns: Column<Person>[] = [
		{
			key: "person",
			header: "Person",
			sort: p => p.name.toLowerCase(),
			render: p => (
				<span className="ops-pc-text">
					<span className="ops-pc-title">{p.name}</span>
					<span className="ops-pc-sub ops-mono">{p.login}</span>
				</span>
			),
		},
		{
			key: "paired",
			header: "Browser",
			kind: "status",
			render: p =>
				p.paired ? (
					<span className="ops-pc-text">
						<span className="badge" data-tone="ok">
							Paired
						</span>
						<span className="ops-pc-sub">
							{p.devices.map(d => `${d.label || "browser"} · ${pktDateTime(d.pairedAt)}`).join("; ")}
						</span>
					</span>
				) : (
					<span className="badge" data-tone="neutral">
						Not paired yet
					</span>
				),
		},
		{
			key: "slack",
			header: "Slack",
			render: p =>
				p.slackMemberId ? (
					<span className="ops-mono">{p.slackMemberId}</span>
				) : (
					<span className="ops-dim">Not set</span>
				),
		},
		{
			key: "access",
			header: "Access",
			wrap: true,
			render: p =>
				p.grants.length === 0 ? (
					<span className="ops-dim">Nothing shared</span>
				) : (
					<ul className="access-list">
						{p.grants.map(g => (
							<li key={g.id}>
								{g.role} · {scopeLabel(g.scope)} ·{" "}
								<span className="ops-dim">{timeLeft(g.expiresAt, Date.now() / 1000)}</span>
							</li>
						))}
					</ul>
				),
		},
		{
			key: "actions",
			header: "",
			kind: "actions",
			render: p => (
				<span className="ops-actions">
					<button
						type="button"
						className="btn"
						data-size="sm"
						disabled={busyId === p.id}
						onClick={() => void newLink(p)}
						aria-label={`New pairing link for ${p.name}`}
					>
						<Link2 size={13} /> Pairing link
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => setDialog({ kind: "rename", person: p })}
						aria-label={`Rename ${p.name}`}
					>
						<Pencil size={13} /> Rename
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => setDialog({ kind: "slack", person: p })}
						aria-label={`Slack member ID for ${p.name}`}
					>
						<AtSign size={13} /> Slack ID
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						onClick={() => setDialog({ kind: "remove", person: p })}
						aria-label={`Remove ${p.name}`}
					>
						<Trash2 size={13} /> Remove
					</button>
				</span>
			),
		},
	];

	return (
		<section aria-label="People" className="access-tab">
			<div className="access-toolbar">
				<p className="ops-dim">
					Everyone here signs in with their own Tailscale login. Pausing or removing someone ends their access at
					once.
				</p>
				<button type="button" className="btn" data-variant="primary" onClick={() => setDialog({ kind: "add" })}>
					<Plus size={14} /> Add person
				</button>
			</div>
			<NoticeLine notice={notice} />
			<Loaded query={people} what="the people">
				{data =>
					data.peopleHub === false ? (
						<EmptyState
							title="People are kept on another hub"
							hint="Open this page from the hub that holds the people list."
						/>
					) : (
						<Table
							columns={columns}
							rows={data.people}
							rowKey={p => p.id}
							dense
							empty={
								<EmptyState
									title="No one has been added yet"
									hint="Add a person to share sessions with them. They sign in with their Tailscale login."
								/>
							}
						/>
					)
				}
			</Loaded>
			{dialog?.kind === "add" && (
				<AddPersonDialog
					people={people.data?.people ?? []}
					onClose={() => setDialog(null)}
					onAdded={issued => {
						people.refetch();
						setDialog({ kind: "issued", issued });
					}}
				/>
			)}
			{dialog?.kind === "issued" && (
				<Modal
					title={`Pairing link for ${dialog.issued.name}`}
					onClose={() => setDialog(null)}
					open
					cancelLabel="Done"
				>
					<IssuedView issued={dialog.issued} />
				</Modal>
			)}
			{dialog?.kind === "rename" && (
				<RenameDialog
					person={dialog.person}
					onClose={() => setDialog(null)}
					onDone={text => {
						people.refetch();
						setDialog(null);
						setNotice({ tone: "ok", text });
					}}
				/>
			)}
			{dialog?.kind === "slack" && (
				<SlackIdDialog
					person={dialog.person}
					onClose={() => setDialog(null)}
					onDone={text => {
						people.refetch();
						setDialog(null);
						setNotice({ tone: "ok", text });
					}}
				/>
			)}
			{dialog?.kind === "remove" && (
				<RemoveDialog
					person={dialog.person}
					onClose={() => setDialog(null)}
					onDone={text => {
						people.refetch();
						setDialog(null);
						setNotice({ tone: "ok", text });
					}}
				/>
			)}
		</section>
	);
}

function AddPersonDialog({
	people,
	onClose,
	onAdded,
}: {
	people: readonly Person[];
	onClose: () => void;
	onAdded: (issued: Issued) => void;
}) {
	const roles = useQuery(["hub-roles"], ({ signal }) => getRoles(signal), { scope: "local" });
	useRevalidate(roles);
	const roots = useQuery(["hub-roots"], ({ signal }) => getRoots(signal), { scope: "local" });
	useRevalidate(roots);
	const defaults = useQuery(["hub-grants"], ({ signal }) => getGrants(signal), { scope: "local" });
	useRevalidate(defaults);
	const [name, setName] = useState("");
	const [login, setLogin] = useState("");
	const [role, setRole] = useState("");
	const [scope, setScope] = useState("all");
	const [expiry, setExpiry] = useState<ExpiryChoice>("default");
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);

	const submit = async () => {
		const found: Record<string, string> = {};
		if (name.trim() === "") found.name = NAME_PROBLEM;
		const loginError = loginProblem(login, people);
		if (loginError) found.login = loginError;
		if (role && !scopeChosen(scope)) found.scope = PICK_SCOPE;
		setErrors(found);
		setFailure(null);
		if (Object.keys(found).length > 0) return;
		setBusy(true);
		try {
			const added = await addPerson({
				name: name.trim(),
				login: login.trim(),
				role: role || undefined,
				scope,
				expiry,
			});
			onAdded({
				name: added.person.name,
				link: added.pairing,
				acl: added.acl,
				note: added.aclNote,
				saved: `Added ${added.person.name}.${added.grant ? ` ${added.grant.role} on ${scopeLabel(added.grant.scope)}.` : ""}`,
			});
		} catch (error) {
			if (isCancelled(error)) return;
			const { message, field } = refusal(error);
			if (field && ["name", "login", "role", "scope", "expiry"].includes(field)) setErrors({ [field]: message });
			else setFailure(message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal
			open
			title="Add person"
			onClose={onClose}
			primaryAction={{ label: busy ? "Adding…" : "Add person", onClick: () => void submit(), disabled: busy }}
		>
			<div className="access-form">
				<Field label="Name" error={errors.name}>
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
				<Field label="Tailscale login" error={errors.login} hint="The email they sign in to Tailscale with.">
					{props => (
						<input
							{...props}
							type="text"
							className="input"
							value={login}
							placeholder="name@example.com"
							onChange={e => setLogin(e.target.value)}
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
						/>
					)}
				</Field>
				<Field
					label="Role"
					error={errors.role}
					hint={
						roles.error
							? `Could not load the roles: ${roles.error.message}`
							: "Leave it empty to add them with nothing shared yet."
					}
				>
					{props => (
						<select {...props} className="input" value={role} onChange={e => setRole(e.target.value)}>
							<option value="">No role yet</option>
							{(roles.data?.roles ?? []).map(r => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</select>
					)}
				</Field>
				{role && (
					<>
						<ScopePicker value={scope} onChange={setScope} roots={roots.data?.roots ?? []} error={errors.scope} />
						<Field label="Access ends" error={errors.expiry}>
							{props => (
								<select
									{...props}
									className="input"
									value={expiry}
									onChange={e => setExpiry(e.target.value as ExpiryChoice)}
								>
									{expiryOptions(defaults.data?.defaultExpiryMin).map(o => (
										<option key={o.value} value={o.value}>
											{o.label}
										</option>
									))}
								</select>
							)}
						</Field>
						{permissionWarnings(
							roles.data?.roles.find(r => r.id === role)?.permissions ?? [],
							roles.data?.instructClass ?? [],
							roles.data?.instructWarning ?? "",
						).map(text => (
							<p key={text} className="hub-notice" data-tone="warn">
								{text}
							</p>
						))}
					</>
				)}
				{failure && (
					<p className="access-error" role="alert">
						{failure}
					</p>
				)}
			</div>
		</Modal>
	);
}

function RenameDialog({
	person,
	onClose,
	onDone,
}: {
	person: Person;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const [name, setName] = useState(person.name);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		if (name.trim() === "") return setError(NAME_PROBLEM);
		setBusy(true);
		setError(null);
		try {
			const done = await renamePerson(person.id, name.trim());
			onDone(`Renamed to ${done.person.name}.`);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Rename ${person.name}`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Saving…" : "Save", onClick: () => void submit(), disabled: busy }}
		>
			<Field label="Name" error={error}>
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
		</Modal>
	);
}

/** The owner enters the Slack member ID alerts and the digest go to; the hub checks its shape and never looks it up. */
function SlackIdDialog({
	person,
	onClose,
	onDone,
}: {
	person: Person;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const [value, setValue] = useState(person.slackMemberId ?? "");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		const id = value.trim().toUpperCase();
		setBusy(true);
		setError(null);
		try {
			await setSlackMemberId(person.id, id === "" ? null : id);
			onDone(
				id === ""
					? `Cleared the Slack member ID for ${person.name}.`
					: `Saved the Slack member ID for ${person.name}.`,
			);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Slack member ID for ${person.name}`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Saving…" : "Save", onClick: () => void submit(), disabled: busy }}
		>
			<Field
				label="Slack member ID"
				error={error}
				hint="Their alerts and digest go to this ID and no other. Slack profile → ⋯ → Copy member ID. Leave it empty to clear it."
			>
				{props => (
					<input
						{...props}
						type="text"
						className="input"
						value={value}
						placeholder="U012ABCDEF"
						onChange={e => setValue(e.target.value)}
						autoComplete="off"
						autoCapitalize="characters"
						spellCheck={false}
					/>
				)}
			</Field>
		</Modal>
	);
}

function RemoveDialog({
	person,
	onClose,
	onDone,
}: {
	person: Person;
	onClose: () => void;
	onDone: (text: string) => void;
}) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		setBusy(true);
		setError(null);
		try {
			const done = await removePerson(person.id);
			onDone(
				`Removed ${person.name}. ${plural(done.grantsEnded, "grant")} ended, ${plural(done.devicesUnpaired, "browser")} unpaired. ${done.reminder}`,
			);
		} catch (e) {
			if (!isCancelled(e)) setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Modal
			open
			title={`Remove ${person.name}?`}
			onClose={onClose}
			primaryAction={{ label: busy ? "Removing…" : "Remove", onClick: () => void submit(), disabled: busy }}
		>
			<p>
				All of {person.name}'s grants end, their paired browsers are unpaired and any tab they have open closes
				within seconds. Their lines in the tailnet policy stay until you remove them.
			</p>
			{error && (
				<p className="access-error" role="alert">
					{error}
				</p>
			)}
		</Modal>
	);
}

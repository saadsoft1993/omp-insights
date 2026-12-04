import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useFleet } from "../../app/machine";
import { addRoot, getRoots, type ProjectRoot, refusal, removeRoot } from "../../data/people";
import { useQuery } from "../../data/query";
import { type Column, EmptyState, Table } from "../../ui";
import { NoDelegateInput } from "./NoDelegateInput";
import { CANCELLED, Field, isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./access-common";

/** Settings › Projects: which folders make up a project, on which machine. A project grant covers exactly these. */
export function RootsTab({ active }: { active: boolean }) {
	const roots = useQuery(["hub-roots"], ({ signal }) => getRoots(signal), { enabled: active, scope: "local" });
	useRevalidate(roots, active);
	const fleet = useFleet();
	const [key, setKey] = useState("");
	const [machine, setMachine] = useState("");
	const [path, setPath] = useState("");
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(null);

	const add = async () => {
		const found: Record<string, string> = {};
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key.trim())) found.key = "Enter a project key such as sms.";
		if (!machine) found.machine = "Pick a machine.";
		if (!path.trim().startsWith("/")) found.path = "Enter the project's folder as a full path.";
		setErrors(found);
		setNotice(null);
		if (Object.keys(found).length > 0) return;
		setBusy(true);
		try {
			const saved = await addRoot(key.trim(), machine, path.trim());
			setNotice({ tone: "ok", text: `Added ${saved.root.path} to ${saved.root.key} on ${saved.root.machine}.` });
			setPath("");
			roots.refetch();
		} catch (error) {
			if (isCancelled(error)) setNotice(CANCELLED);
			else {
				const { message, field } = refusal(error);
				if (field && ["key", "machine", "path"].includes(field)) setErrors({ [field]: message });
				else setNotice({ tone: "bad", text: message });
			}
		} finally {
			setBusy(false);
		}
	};
	const remove = async (root: ProjectRoot) => {
		setNotice(null);
		try {
			await removeRoot(root.id);
			setNotice({ tone: "ok", text: `Removed ${root.path} from ${root.key}.` });
			roots.refetch();
		} catch (error) {
			setNotice(
				isCancelled(error) ? CANCELLED : { tone: "bad", text: `Could not remove it: ${refusal(error).message}` },
			);
		}
	};

	const columns: Column<ProjectRoot>[] = [
		{ key: "key", header: "Project", sort: r => r.key, render: r => <b>{r.key}</b> },
		{ key: "machine", header: "Machine", sort: r => r.machine, render: r => r.machine },
		{ key: "path", header: "Folder", wrap: true, render: r => <span className="ops-mono">{r.path}</span> },
		{
			key: "actions",
			header: "",
			kind: "actions",
			render: r => (
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="danger"
					onClick={() => void remove(r)}
					aria-label={`Remove ${r.path} from ${r.key}`}
				>
					<Trash2 size={13} /> Remove
				</button>
			),
		},
	];

	return (
		<section aria-label="Projects" className="access-tab">
			<p className="ops-dim">
				A project is a set of folders. Sharing a project covers every session started in one of them, on any
				machine, including sessions that start later.
			</p>
			<div className="access-inline-form">
				<Field label="Project key" error={errors.key}>
					{props => (
						<input
							{...props}
							type="text"
							className="input"
							value={key}
							placeholder="sms"
							onChange={e => setKey(e.target.value)}
							autoComplete="off"
						/>
					)}
				</Field>
				<Field label="Machine" error={errors.machine}>
					{props =>
						fleet ? (
							<select {...props} className="input" value={machine} onChange={e => setMachine(e.target.value)}>
								<option value="">Pick a machine</option>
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
								value={machine}
								placeholder="machine id"
								onChange={e => setMachine(e.target.value.trim())}
							/>
						)
					}
				</Field>
				<Field label="Folder" error={errors.path}>
					{props => (
						<input
							{...props}
							type="text"
							className="input"
							value={path}
							placeholder="/Users/me/projects/sms"
							onChange={e => setPath(e.target.value)}
							autoComplete="off"
						/>
					)}
				</Field>
				<button type="button" className="btn" data-variant="primary" disabled={busy} onClick={() => void add()}>
					<Plus size={14} /> {busy ? "Adding…" : "Add folder"}
				</button>
			</div>
			<NoticeLine notice={notice} />
			<Loaded query={roots} what="the project folders">
				{data => (
					<Table
						columns={columns}
						rows={data.roots}
						rowKey={r => r.id}
						dense
						empty={
							<EmptyState
								title="No project folders yet"
								hint="Add the folders of a project here, then share the project with someone."
							/>
						}
					/>
				)}
			</Loaded>
			<NoDelegateInput roots={roots.data?.roots ?? []} active={active} />
		</section>
	);
}

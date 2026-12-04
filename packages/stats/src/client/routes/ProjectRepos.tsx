import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useFleet } from "../app/machine";
import { getSettingsList, type HubSetting, saveHubSetting, StaleSettingError } from "../data/hub-settings";
import { refusal } from "../data/people";
import { useQuery } from "../data/query";
import { isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./settings/access-common";
import "./ops.css";
import "./settings/access.css";

export interface ProjectRepo {
	project: string;
	/** The machine a folder is on; null for a project key. */
	machine: string | null;
	host: string;
	repo: string;
}

const NAME = "project_repos";
export const COSTS_NOTE =
	"People who can see costs for a mapped project also see its merge request titles in their digest. Map the project's exact root folder.";
export const EMPTY_REPOS = "No project has a repo yet, so no one else sees merge requests in their digest.";

function rowsOf(value: unknown): ProjectRepo[] {
	return Array.isArray(value)
		? (value as ProjectRepo[]).map(r => ({
				project: r.project ?? "",
				machine: r.machine ?? null,
				host: r.host ?? "",
				repo: r.repo ?? "",
			}))
		: [];
}

export const isFolder = (project: string): boolean => project.trim().startsWith("/");
export const FOLDER_NEEDS_MACHINE = "A folder needs the machine it is on.";
export const KEY_HAS_NO_MACHINE = "A project key is found on every machine that has its folder; leave the machine out.";

/** The problem with one row, by field, before anything is sent; the hub checks the same rule and the rest. */
export function rowProblems(row: ProjectRepo): Partial<Record<"project" | "machine" | "host" | "repo", string>> {
	const out: Partial<Record<"project" | "machine" | "host" | "repo", string>> = {};
	if (row.project.trim() === "") out.project = "Enter a project key or an absolute folder.";
	if (isFolder(row.project) && !row.machine) out.machine = FOLDER_NEEDS_MACHINE;
	if (!isFolder(row.project) && row.machine) out.machine = KEY_HAS_NO_MACHINE;
	if (row.host.trim() === "") out.host = "Enter the GitLab host, like gitlab.com.";
	if (!row.repo.includes("/")) out.repo = "Enter namespace/repo, like acme/sms.";
	return out;
}

function Editor({ setting, onSaved }: { setting: HubSetting; onSaved: () => void }) {
	const [rows, setRows] = useState<ProjectRepo[]>(() => rowsOf(setting.value));
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState(false);
	const fleet = useFleet();
	const [problems, setProblems] = useState<ReturnType<typeof rowProblems>[]>([]);
	const [seen, setSeen] = useState(setting.version);
	// The hub's value moved on (a save here, or a refresh): the rows follow it.
	if (seen !== setting.version) {
		setSeen(setting.version);
		setRows(rowsOf(setting.value));
	}
	const changed = JSON.stringify(rows) !== JSON.stringify(rowsOf(setting.value));
	const patch = (index: number, change: Partial<ProjectRepo>) =>
		setRows(list => list.map((row, i) => (i === index ? { ...row, ...change } : row)));
	// A key has no machine: it goes as soon as the project stops being a folder.
	const setProject = (index: number, project: string) =>
		patch(index, { project, ...(isFolder(project) ? {} : { machine: null }) });

	const save = async () => {
		setError(null);
		setNotice(null);
		const found = rows.map(rowProblems);
		setProblems(found);
		if (found.some(p => Object.keys(p).length > 0)) return;
		setBusy(true);
		try {
			const saved = await saveHubSetting(
				NAME,
				rows.map(r => ({
					project: r.project.trim(),
					machine: isFolder(r.project) ? r.machine : null,
					host: r.host.trim(),
					repo: r.repo.trim(),
				})),
				setting.version,
			);
			setNotice({ tone: "ok", text: saved.saved });
			onSaved();
		} catch (e) {
			if (isCancelled(e)) setNotice({ tone: "ok", text: "Cancelled. Nothing changed." });
			else if (e instanceof StaleSettingError) {
				setError("This changed while you were editing. The latest list is shown; try again.");
				onSaved();
			} else setError(refusal(e).message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="access-rules">
			{setting.help && <p className="ops-dim">{setting.help}</p>}
			<p className="ops-dim">{COSTS_NOTE}</p>
			{rows.length === 0 && <p className="ops-dim">{EMPTY_REPOS}</p>}
			{rows.map((row, index) => (
				<fieldset key={index} className="access-choices" disabled={busy} aria-label={`Repo ${index + 1}`}>
					<input
						className="input"
						type="text"
						value={row.project}
						placeholder="project key or /absolute/folder"
						aria-label={`Project of repo ${index + 1}`}
						onChange={e => setProject(index, e.target.value)}
					/>
					{fleet ? (
						<select
							className="input"
							value={row.machine ?? ""}
							disabled={!isFolder(row.project)}
							aria-label={`Machine of repo ${index + 1}`}
							aria-invalid={Boolean(problems[index]?.machine)}
							onChange={e => patch(index, { machine: e.target.value || null })}
						>
							<option value="">{isFolder(row.project) ? "Pick a machine" : "Not needed for a key"}</option>
							{fleet.map(m => (
								<option key={m.id} value={m.id}>
									{m.name}
								</option>
							))}
						</select>
					) : (
						<input
							className="input"
							type="text"
							value={row.machine ?? ""}
							disabled={!isFolder(row.project)}
							placeholder={isFolder(row.project) ? "machine id" : "not needed for a key"}
							aria-label={`Machine of repo ${index + 1}`}
							aria-invalid={Boolean(problems[index]?.machine)}
							onChange={e => patch(index, { machine: e.target.value.trim() || null })}
						/>
					)}
					<input
						className="input"
						type="text"
						value={row.host}
						placeholder="gitlab.com"
						aria-label={`Host of repo ${index + 1}`}
						onChange={e => patch(index, { host: e.target.value })}
					/>
					<input
						className="input"
						type="text"
						value={row.repo}
						placeholder="namespace/repo"
						aria-label={`Repo name of repo ${index + 1}`}
						onChange={e => patch(index, { repo: e.target.value })}
					/>
					{Object.values(problems[index] ?? {}).map(message => (
						<p key={message} className="access-error" role="alert">
							{message}
						</p>
					))}
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						aria-label={`Remove repo ${index + 1}`}
						onClick={() => setRows(list => list.filter((_, i) => i !== index))}
					>
						<Trash2 size={13} /> Remove
					</button>
				</fieldset>
			))}
			{error && (
				<p className="access-error" role="alert">
					{error}
				</p>
			)}
			<span className="ops-actions">
				<button
					type="button"
					className="btn"
					data-size="sm"
					disabled={busy}
					onClick={() => setRows(list => [...list, { project: "", machine: null, host: "gitlab.com", repo: "" }])}
				>
					<Plus size={13} /> Add a repo
				</button>
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="primary"
					disabled={!changed || busy}
					onClick={() => void save()}
				>
					{busy ? "Saving…" : "Save"}
				</button>
			</span>
			<NoticeLine notice={notice} />
		</div>
	);
}

/** Digest › GitLab repos: which merge requests a person's digest may show, per project. Owner only. */
export function ProjectRepos({ active }: { active: boolean }) {
	const list = useQuery(["hub-project-repos"], ({ signal }) => getSettingsList(signal), {
		enabled: active,
		scope: "local",
	});
	useRevalidate(list, active);
	const setting = (Array.isArray(list.data?.settings) ? list.data.settings : []).find(s => s.name === NAME);
	// A hub without the setting (an older one) has nothing to edit here.
	if (list.data && !setting) return null;
	return (
		<section aria-label="GitLab repos" className="access-tab">
			<h2 className="access-subhead">GitLab repos of projects</h2>
			<Loaded query={list} what="the repo list">
				{() => (setting ? <Editor setting={setting} onSaved={list.refetch} /> : null)}
			</Loaded>
		</section>
	);
}

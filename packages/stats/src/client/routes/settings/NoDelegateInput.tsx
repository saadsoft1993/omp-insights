import { useState } from "react";
import { getSettingsList, type HubSetting, saveHubSetting, StaleSettingError } from "../../data/hub-settings";
import { type ProjectRoot, refusal } from "../../data/people";
import { useQuery } from "../../data/query";
import { CANCELLED, isCancelled, Loaded, type Notice, NoticeLine, useRevalidate } from "./access-common";

const SETTING = "no_delegate_input_projects";

export const NO_DELEGATE_NOTE =
	"In a project marked here the hub refuses what a person writes (a message, a written answer, plan feedback or notes, compact instructions, a new name) and any request to start, resume or change the mode of a session. It refuses them instead of holding them for you. Choice-only answers and plan approvals as proposed still go through, and people can still look at the project if their role lets them.";

/** Settings › Projects: mark projects whose sessions refuse a person's free text and other instructions (owner only; the hub enforces it). */
export function NoDelegateInput({ roots, active }: { roots: readonly ProjectRoot[]; active: boolean }) {
	const settings = useQuery(
		["hub-settings"],
		async ({ signal }) => {
			const answer = await getSettingsList(signal);
			if (!Array.isArray(answer?.settings)) throw new Error("The hub's settings could not be read.");
			return answer;
		},
		{ enabled: active, scope: "local" },
	);
	useRevalidate(settings, active);
	const [busy, setBusy] = useState<string | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);

	const change = async (setting: HubSetting, entry: string, on: boolean) => {
		const current = Array.isArray(setting.value) ? (setting.value as string[]) : [];
		const next = on ? [...current.filter(e => e !== entry), entry] : current.filter(e => e !== entry);
		setBusy(entry);
		setNotice(null);
		try {
			await saveHubSetting(SETTING, next, setting.version);
			setNotice({
				tone: "ok",
				text: on
					? `${entry} now refuses free text and other instructions from people; choices and plan approvals still go through.`
					: `${entry} takes free text and instructions from people again.`,
			});
		} catch (error) {
			if (isCancelled(error)) setNotice(CANCELLED);
			else if (error instanceof StaleSettingError)
				setNotice({
					tone: "bad",
					text: "This list changed while you were editing. The latest one is shown; try again.",
				});
			else setNotice({ tone: "bad", text: `Could not save it: ${refusal(error).message}` });
		} finally {
			settings.refetch();
			setBusy(null);
		}
	};

	const keys = [...new Set(roots.map(r => r.key))].sort();
	return (
		<section aria-label="No delegate input" className="access-tab">
			<h2 className="access-subhead">No delegate input</h2>
			<p className="ops-dim">{NO_DELEGATE_NOTE}</p>
			<NoticeLine notice={notice} />
			<Loaded query={settings} what="the project settings">
				{data => {
					const setting = data.settings.find(s => s.name === SETTING);
					if (!setting)
						return <p className="ops-dim">This hub does not keep this list; update it to mark projects here.</p>;
					const marked = Array.isArray(setting.value) ? (setting.value as string[]) : [];
					// Entries that are not one of the project keys above (a folder, or a project whose folders were removed).
					const others = marked.filter(entry => !keys.includes(entry));
					return (
						<ul className="access-list">
							{keys.map(key => (
								<li key={key}>
									<label className="access-check">
										<input
											type="checkbox"
											checked={marked.includes(key)}
											disabled={busy !== null}
											onChange={() => void change(setting, key, !marked.includes(key))}
										/>{" "}
										No delegate input for <b>{key}</b>
									</label>
								</li>
							))}
							{others.map(entry => (
								<li key={entry}>
									<label className="access-check">
										<input
											type="checkbox"
											checked
											disabled={busy !== null}
											onChange={() => void change(setting, entry, false)}
										/>{" "}
										No delegate input for <span className="ops-mono">{entry}</span>
									</label>
								</li>
							))}
							{keys.length === 0 && others.length === 0 && (
								<li className="ops-dim">Add a project folder above, then mark the project here.</li>
							)}
						</ul>
					);
				}}
			</Loaded>
		</section>
	);
}

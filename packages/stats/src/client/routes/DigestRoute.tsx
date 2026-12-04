import { useCallback, useEffect, useState } from "react";
import {
	refHref,
	DIGEST_SECTION_LABELS,
	DIGEST_SECTIONS,
	type DigestPage,
	type DigestSubscription,
	dayLabel,
	deliveryText,
	getHubDigest,
	getHubSettings,
	ownerSubscription,
	saveHubSetting,
	type SettingRow,
	subscriptionError,
	toggled,
	WEEKDAYS,
	withOwnerSubscription,
} from "../data/digest";
import { EmptyState, PageHeader } from "../ui";
import { type Notice, NoticeLine } from "./hub-common";
import { PendingDigests } from "./PendingDigests";
import { ProjectRepos } from "./ProjectRepos";

export interface DigestRouteProps {
	active: boolean;
}

const POLL_MS = 60_000;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function DigestRoute({ active }: DigestRouteProps) {
	const [day, setDay] = useState<string | null>(null);
	const [page, setPage] = useState<DigestPage | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	const load = useCallback(
		async (signal?: AbortSignal) => {
			try {
				setPage(await getHubDigest(day, signal));
				setLoadError(null);
			} catch (error) {
				if (signal?.aborted) return;
				setLoadError(errorText(error));
			}
		},
		[day],
	);
	useEffect(() => {
		if (!active) return;
		const controller = new AbortController();
		void load(controller.signal);
		const timer = setInterval(() => void load(controller.signal), POLL_MS);
		return () => {
			controller.abort();
			clearInterval(timer);
		};
	}, [active, load]);

	const shown = page?.day ?? day;
	const digest = page?.digest ?? null;
	return (
		<div className="page ops-page">
			<PageHeader
				title="Digest"
				description="What the fleet did in the last 24 hours, as it was sent to you. Past digests are kept here."
				actions={
					page && page.days.length > 0 ? (
						<div className="ops-actions" role="group" aria-label="Digest day">
							{page.days.map(d => (
								<button
									key={d}
									type="button"
									className="btn"
									data-size="sm"
									data-variant={d === shown ? undefined : "ghost"}
									aria-pressed={d === shown}
									onClick={() => setDay(d)}
								>
									{dayLabel(d)}
								</button>
							))}
						</div>
					) : undefined
				}
			/>
			{loadError ? (
				<NoticeLine
					notice={{
						tone: "bad",
						text:
							/404/.test(loadError) || /kept on the hub/.test(loadError)
								? "The digest is kept on the hub that holds the people list. Open this page from that hub."
								: `Could not load the digest: ${loadError}`,
					}}
				/>
			) : null}
			{page?.notices.map(text => (
				<NoticeLine key={text} notice={{ tone: "bad", text }} />
			))}
			{page && !digest ? (
				<EmptyState
					title={
						page.days.length === 0 ? "No digest yet" : `No digest for ${shown ? dayLabel(shown) : "this day"}.`
					}
					hint={
						page.days.length === 0
							? "The first one is built at the time set below."
							: `Digests are kept for ${page.historyDays} days.`
					}
				/>
			) : null}
			{digest ? (
				<article aria-label="Digest text">
					<p className="ops-dim" data-testid="digest-delivery">
						{deliveryText(digest.delivery)}
						{digest.updated ? ` · updated ${digest.updated} with late data` : ""}
						{digest.missing && digest.missing.length > 0 ? ` · waiting for ${digest.missing.join(", ")}` : ""}
					</p>
					<h2>{digest.text.split("\n")[0]}</h2>
					{digest.sections.map(section => (
						<section key={section.id} className="ops-group">
							<h3 className="ops-group-head">{section.title}</h3>
							{section.lines.map((line, i) => {
								const ref = section.refs?.[String(i)];
								return (
									<p
										key={`${section.id}-${i}`}
										className="ops-mono"
										style={{ margin: 0, whiteSpace: "pre-wrap" }}
									>
										{ref ? <a href={refHref(ref)}>{line}</a> : line}
									</p>
								);
							})}
						</section>
					))}
				</article>
			) : null}
			<PendingDigests active={active} />
			<ProjectRepos active={active} />
			<DigestSettings active={active} />
		</div>
	);
}

/** Settings › Digest: the owner's subscription (time, channel, sections). */
export function DigestSettings({ active }: { active: boolean }) {
	const [row, setRow] = useState<SettingRow | null>(null);
	const [draft, setDraft] = useState<DigestSubscription | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(async () => {
		try {
			const { settings } = await getHubSettings();
			const found = settings.find(s => s.name === "digest_subscriptions");
			setRow(found ?? null);
			setDraft(ownerSubscription(found));
		} catch (error) {
			setNotice({ tone: "bad", text: `Could not load the digest settings: ${errorText(error)}` });
		}
	}, []);
	useEffect(() => {
		if (active) void load();
	}, [active, load]);

	if (!row || !draft) return notice ? <NoticeLine notice={notice} /> : null;
	const problem = subscriptionError(draft);
	const save = async () => {
		if (problem) return;
		setBusy(true);
		setNotice(null);
		try {
			const saved = await saveHubSetting(
				"digest_subscriptions",
				withOwnerSubscription(row.value, draft),
				row.version,
			);
			setRow(saved.setting);
			setDraft(ownerSubscription(saved.setting));
			setNotice({ tone: "ok", text: saved.saved });
		} catch (error) {
			setNotice({ tone: "bad", text: errorText(error) });
			await load();
		} finally {
			setBusy(false);
		}
	};
	const patch = (change: Partial<DigestSubscription>) => setDraft({ ...draft, ...change });

	return (
		<section className="ops-group" aria-label="Digest settings">
			<h2 className="ops-group-head">Settings › Digest</h2>
			<p className="ops-hint">
				Slack needs a bot token and your member ID. Without them the digest comes by ntfy and says why.
			</p>
			<div className="ops-actions">
				<label>
					<input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />{" "}
					Send the digest
				</label>
			</div>
			<div className="ops-actions">
				<label>
					Channel{" "}
					{(["slack", "ntfy"] as const).map(channel => (
						<label key={channel} style={{ marginRight: 8 }}>
							<input
								type="radio"
								name="digest-channel"
								checked={draft.channel === channel}
								onChange={() => patch({ channel })}
								aria-label={channel === "slack" ? "Slack message" : "ntfy"}
							/>{" "}
							{channel === "slack" ? "Slack message" : "ntfy"}
						</label>
					))}
				</label>
				<label>
					Send time ({draft.tz}){" "}
					<input
						type="time"
						value={draft.time}
						onChange={e => patch({ time: e.target.value })}
						aria-label="Send time"
					/>
				</label>
				<label>
					Slack member ID{" "}
					<input
						type="text"
						value={draft.slack_member_id ?? ""}
						placeholder="U012ABCDEF"
						onChange={e => patch({ slack_member_id: e.target.value.trim().toUpperCase() || null })}
						aria-label="Slack member ID"
					/>
				</label>
			</div>
			<fieldset>
				<legend className="ops-dim">Days</legend>
				{WEEKDAYS.map(d => (
					<label key={d} style={{ marginRight: 12 }}>
						<input
							type="checkbox"
							checked={draft.days.includes(d)}
							onChange={() => patch({ days: toggled(draft.days, d, WEEKDAYS) })}
						/>{" "}
						{d}
					</label>
				))}
			</fieldset>
			<fieldset>
				<legend className="ops-dim">Sections (People and integrity is always included)</legend>
				{DIGEST_SECTIONS.map(id => (
					<label key={id} style={{ marginRight: 12 }}>
						<input
							type="checkbox"
							checked={draft.sections.includes(id)}
							onChange={() => patch({ sections: toggled(draft.sections, id, DIGEST_SECTIONS) })}
						/>{" "}
						{DIGEST_SECTION_LABELS[id]}
					</label>
				))}
			</fieldset>
			{problem ? <p className="ops-warn">{problem}</p> : null}
			<div className="ops-actions">
				<button type="button" className="btn" disabled={busy || problem !== null} onClick={() => void save()}>
					Save
				</button>
			</div>
			<NoticeLine notice={notice} />
		</section>
	);
}

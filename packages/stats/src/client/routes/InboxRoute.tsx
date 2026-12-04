import { useEffect, useState } from "react";
import {
	discardHeld,
	getHeld,
	type HeldItem,
	heldActionLines,
	heldFailure,
	heldKeptLine,
	heldKind,
	APPROVED_NOTE_LOST,
	markHeldSent,
	MAYBE_SENT,
	NO_ACTION,
	NOTHING_HELD,
	type ReleaseResult,
	type ReleasedAnswer,
	releaseHeld,
	releaseResult,
	SEND_AGAIN_WARNING,
} from "../data/held";
import { isRestricted, ownerNameOf, usePrincipal } from "../data/me";
import { auditTime, scopeLabel } from "../data/people";
import { useQuery } from "../data/query";
import { EmptyState, PageHeader } from "../ui";
import { InboxItemsPanel } from "./InboxItems";
import { CopyBlock, Loaded, type Notice, NoticeLine, useRevalidate } from "./settings/access-common";
import "./ops.css";
import "./settings/access.css";

/** One held request: what a release does, the held text, then Release or Discard. The release names the whole action back by its hash. */
function HeldCard({ item, onDecided }: { item: HeldItem; onDecided: (result?: ReleaseResult) => void }) {
	const [busy, setBusy] = useState<"release" | "discard" | "mark-sent" | "again" | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	// "Send again" asks first: the session may receive the same thing twice.
	const [confirmAgain, setConfirmAgain] = useState(false);

	const decide = async (action: "release" | "discard" | "mark-sent" | "again") => {
		setBusy(action);
		setNotice(null);
		try {
			let answer: ReleasedAnswer | null = null;
			if (action === "release") answer = await releaseHeld(item.id, item.sha256);
			else if (action === "again") answer = await releaseHeld(item.id, item.sha256, true);
			else if (action === "mark-sent") await markHeldSent(item.id);
			else await discardHeld(item.id);
			setConfirmAgain(false);
			if (answer?.code === "note_uncertain") {
				// Approved, but the note may not have arrived: the row stays on the hub with its text, so reload and show the hub's words.
				setNotice({ tone: "warn", text: answer.error ?? APPROVED_NOTE_LOST });
				onDecided();
				return;
			}
			onDecided(answer ? (releaseResult(item, answer) ?? undefined) : undefined);
		} catch (error) {
			const failure = heldFailure(error);
			setNotice({ tone: "bad", text: failure.text });
			if (failure.reload) onDecided();
		} finally {
			setBusy(null);
		}
	};

	return (
		<article className="held-item" aria-label={`${heldKind(item.kind)} from ${item.person.name}`}>
			<header className="held-head">
				<b>{item.person.name}</b>
				<span className="badge">{heldKind(item.kind)}</span>
				<span className="ops-dim">
					{[item.project, item.machine].filter(Boolean).join(" on ")}
					{item.scope ? ` · ${scopeLabel(item.scope)}` : ""} · {auditTime(item.createdAt / 1000)}
				</span>
			</header>
			{(item.notice || item.uncertain) && (
				<p className="hub-notice" data-tone="warn" role="status">
					{item.notice || MAYBE_SENT}
				</p>
			)}
			{item.action ? (
				<>
					<dl className="held-action" aria-label="What Release does">
						{heldActionLines(item.action).map(line => (
							<div key={line.label}>
								<dt>{line.label}</dt>
								<dd>{line.block ? <pre className="access-pre">{line.value}</pre> : line.value}</dd>
							</div>
						))}
					</dl>
					{/* The hash covers the action, so the text shown is the action's, never the separate column. */}
					{item.approved && item.uncertain ? (
						<CopyBlock text={item.action.text ?? ""} label="Held text" />
					) : (
						<pre className="access-pre held-text" aria-label="Held text">
							{item.action.text ?? ""}
						</pre>
					)}
				</>
			) : (
				<p className="hub-notice" data-tone="bad" role="alert">
					{NO_ACTION}
				</p>
			)}
			<div className="held-foot">
				<span className="ops-dim">
					{item.length} characters
					{item.notePending
						? ""
						: " · Release does exactly what is shown above, with their name in front of the text."}
				</span>
				<span className="ops-actions">
					{item.uncertain || item.notePending ? (
						<>
							<button
								type="button"
								className="btn"
								data-variant="primary"
								disabled={busy !== null}
								onClick={() => void decide("mark-sent")}
							>
								{busy === "mark-sent" ? "Marking…" : "Mark as sent"}
							</button>
							{!item.approved && !item.notePending && (
								<button
									type="button"
									className="btn"
									disabled={busy !== null || !item.action || confirmAgain}
									onClick={() => setConfirmAgain(true)}
								>
									Send again
								</button>
							)}
						</>
					) : (
						<button
							type="button"
							className="btn"
							data-variant="primary"
							disabled={busy !== null || !item.action}
							onClick={() => void decide("release")}
						>
							{busy === "release" ? "Releasing…" : "Release"}
						</button>
					)}
					<button
						type="button"
						className="btn"
						data-variant="danger"
						disabled={busy !== null}
						onClick={() => void decide("discard")}
					>
						{busy === "discard" ? "Discarding…" : "Discard"}
					</button>
				</span>
			</div>
			{item.uncertain && !item.approved && confirmAgain && (
				<div className="hub-notice" data-tone="warn" role="group" aria-label="Confirm send again">
					<p>{SEND_AGAIN_WARNING}</p>
					<span className="ops-actions">
						<button
							type="button"
							className="btn"
							data-variant="primary"
							disabled={busy !== null}
							onClick={() => void decide("again")}
						>
							{busy === "again" ? "Sending…" : "Yes, send it again"}
						</button>
						<button type="button" className="btn" disabled={busy !== null} onClick={() => setConfirmAgain(false)}>
							Cancel
						</button>
					</span>
				</div>
			)}
			<NoticeLine notice={notice} />
		</article>
	);
}

/** Inbox › Held: what people wrote that waits for the owner to read before it reaches a session. */
function HeldPanel({ active }: { active: boolean }) {
	const [pending, setPending] = useState(false);
	const held = useQuery(["hub-held"], ({ signal }) => getHeld(signal), {
		enabled: active,
		scope: "local",
		// Quicker while an approval's note is on its way, so the owner sees it land.
		pollMs: pending ? 10_000 : 15_000,
	});
	// Every render: the query hands back the same data object when a row changes in place.
	useEffect(() => setPending(held.data?.held.some(item => item.notePending) ?? false));
	useRevalidate(held, active);
	// What a release told the owner stays here until dismissed: the row is gone from the hub once it is released.
	const [results, setResults] = useState<ReleaseResult[]>([]);
	const decided = (result?: ReleaseResult) => {
		if (result) setResults(list => [...list.filter(r => r.id !== result.id), result]);
		held.refetch();
	};
	return (
		<section aria-label="Held" className="access-tab">
			<h2 className="access-subhead">Held{held.data ? ` (${held.data.count})` : ""}</h2>
			{results.map(result => (
				<div
					key={result.id}
					className="hub-notice held-result"
					data-tone="ok"
					role="status"
					aria-label={`Released for ${result.person}`}
				>
					<p>
						<b>{result.person}:</b> {result.text}
					</p>
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => setResults(list => list.filter(r => r.id !== result.id))}
					>
						Dismiss
					</button>
				</div>
			))}
			<Loaded query={held} what="the held messages">
				{data => (
					<>
						{data.held.length === 0 ? (
							<EmptyState
								title={NOTHING_HELD}
								hint="Free text from people is kept here until you release or discard it."
							/>
						) : (
							data.held.map(item => <HeldCard key={item.id} item={item} onDecided={decided} />)
						)}
						<p className="ops-dim">{heldKeptLine(data.days)}</p>
					</>
				)}
			</Loaded>
		</section>
	);
}

type InboxTab = "held" | "items";

/** Inbox: the items sessions wait on (the owner and people whose grants reach them), and, for the owner, what people wrote that is held. */
export function InboxRoute({ active }: { active: boolean }) {
	const principal = usePrincipal();
	const person = isRestricted(principal);
	const [tab, setTab] = useState<InboxTab>("held");
	// A person never sees Held: it is the owner's to read.
	const shown: InboxTab = person ? "items" : tab;
	return (
		<div className="page ops-page">
			<PageHeader
				title="Inbox"
				description={
					person
						? `What sessions you can answer are waiting on. ${ownerNameOf(principal.person)} sees the rest.`
						: "What waits for an answer, and the messages, answers and notes people wrote that wait for you before they reach a session."
				}
			/>
			{!person && (
				<div className="tabs" role="tablist" aria-label="Inbox">
					{(
						[
							["held", "Held"],
							["items", "Inbox items"],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							type="button"
							role="tab"
							className="tab"
							aria-selected={id === shown}
							data-active={id === shown}
							onClick={() => setTab(id)}
						>
							{label}
						</button>
					))}
				</div>
			)}
			{principal.kind === "loading" ? null : shown === "held" ? (
				<HeldPanel active={active} />
			) : (
				<InboxItemsPanel active={active} />
			)}
		</div>
	);
}

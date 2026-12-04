import { useState } from "react";
import { ApiError } from "../api";
import {
	GONE_FROM_LIST,
	decidePendingDigest,
	getPendingDigests,
	isRemoval,
	type PendingDigest,
	pendingLine,
} from "../data/inbox";
import { auditTime } from "../data/people";
import { useQuery } from "../data/query";
import { EmptyState } from "../ui";
import {
	CANCELLED,
	failureText,
	isCancelled,
	Loaded,
	type Notice,
	NoticeLine,
	useRevalidate,
} from "./settings/access-common";
import "./ops.css";
import "./settings/access.css";

function PendingCard({ request, onDecided }: { request: PendingDigest; onDecided: () => void }) {
	const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const decide = async (action: "approve" | "reject") => {
		setBusy(action);
		setNotice(null);
		try {
			await decidePendingDigest(request.id, action);
			onDecided();
		} catch (error) {
			if (isCancelled(error)) setNotice(CANCELLED);
			else if (error instanceof ApiError && error.status === 404) {
				setNotice({ tone: "bad", text: GONE_FROM_LIST });
				onDecided();
			} else setNotice({ tone: "bad", text: failureText(error) });
		} finally {
			setBusy(null);
		}
	};
	return (
		<article className="held-item" aria-label={`Digest for ${request.person.name}`}>
			<header className="held-head">
				<b>{request.person.name}</b>
				{isRemoval(request) && (
					<span className="badge" data-tone="warn">
						Stop digest
					</span>
				)}
				<span className="ops-dim">
					asked by {request.requestedBy.name} · {auditTime(request.createdAt / 1000)}
				</span>
			</header>
			<p>{request.text}</p>
			{!isRemoval(request) && pendingLine(request.subscription) && (
				<p className="ops-dim">{pendingLine(request.subscription)}</p>
			)}
			<div className="held-foot">
				<span className="ops-dim">
					{isRemoval(request) ? "The digest keeps going until you approve." : "Nothing is sent until you approve."}
				</span>
				<span className="ops-actions">
					<button
						type="button"
						className="btn"
						data-variant="primary"
						disabled={busy !== null}
						onClick={() => void decide("approve")}
					>
						{busy === "approve" ? "Approving…" : isRemoval(request) ? "Approve stopping it" : "Approve"}
					</button>
					<button
						type="button"
						className="btn"
						data-variant="danger"
						disabled={busy !== null}
						onClick={() => void decide("reject")}
					>
						{busy === "reject" ? "Rejecting…" : "Reject"}
					</button>
				</span>
			</div>
			<NoticeLine notice={notice} />
		</article>
	);
}

/** Digest › Waiting for you: daily digests someone asked for on another person's behalf. The owner approves or rejects each. */
export function PendingDigests({ active }: { active: boolean }) {
	const pending = useQuery(["hub-digest-pending"], ({ signal }) => getPendingDigests(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(pending, active);
	// A hub that does not keep the digest has nothing waiting: the page's own notice says why.
	if (pending.error && pending.data === null && pending.error instanceof ApiError && pending.error.status === 404)
		return null;
	return (
		<section aria-label="Waiting for approval" className="access-tab">
			<h2 className="access-subhead">Waiting for you{pending.data ? ` (${pending.data.pending.length})` : ""}</h2>
			<Loaded query={pending} what="the digest requests">
				{data =>
					data.pending.length === 0 ? (
						<EmptyState
							title="Nothing is waiting for approval"
							hint="Digest requests for other people show up here."
						/>
					) : (
						data.pending.map(request => (
							<PendingCard key={request.id} request={request} onDecided={pending.refetch} />
						))
					)
				}
			</Loaded>
		</section>
	);
}

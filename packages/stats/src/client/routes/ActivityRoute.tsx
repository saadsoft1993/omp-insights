import { getMyHeld, heldKind, type OwnHeld, ownHeldNote } from "../data/held";
import { ownerNameOf, usePrincipal } from "../data/me";
import { auditTime, endingLine, NOTHING_SHARED, pktDateTime, scopeLabel } from "../data/people";
import { useQuery } from "../data/query";
import { type Column, EmptyState, PageHeader, Table } from "../ui";
import { Loaded, useRevalidate } from "./settings/access-common";
import { MyActivity } from "./settings/AuditTab";
import "./ops.css";
import "./settings/access.css";

const heldColumns = (owner: string): Column<OwnHeld>[] => [
	{
		key: "when",
		header: "When",
		kind: "date",
		width: 150,
		sort: h => h.createdAt,
		render: h => auditTime(h.createdAt / 1000),
	},
	{ key: "kind", header: "What", render: h => heldKind(h.kind) },
	{ key: "length", header: "Length", render: h => `${h.length} characters` },
	{
		key: "state",
		header: "State",
		render: h => (
			<span className="badge" data-tone={h.state === "waiting" ? "warn" : h.state === "sent" ? "ok" : undefined}>
				{h.state === "waiting"
					? `Waiting for ${owner}`
					: h.state === "sent"
						? "Sent"
						: h.state === "handled by the owner"
							? `Handled by ${owner}`
							: h.state === "approved; note on its way"
								? "Approved; note on its way"
								: "Not sent"}
			</span>
		),
	},
];

/** The person's own held requests: whether the owner has read and sent them, never the text. */
function MyHeld({ active, owner }: { active: boolean; owner: string }) {
	const held = useQuery(["hub-my-held"], ({ signal }) => getMyHeld(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(held, active);
	return (
		<section aria-label={`Waiting for ${owner}`} className="access-tab">
			<h2 className="access-subhead">Waiting for {owner}</h2>
			<p className="ops-dim">{ownHeldNote(owner)}</p>
			<Loaded query={held} what="your held requests">
				{data => (
					<Table
						columns={heldColumns(owner)}
						rows={data.held}
						rowKey={h => h.id}
						dense
						limit={50}
						empty={
							<EmptyState
								title="Nothing is waiting"
								hint={`Messages and notes you send are listed here until ${owner} has read them.`}
							/>
						}
					/>
				)}
			</Loaded>
		</section>
	);
}

/** What a person has: who they are to the hub, what is shared with them and until when, then their own recent actions. */
export function ActivityRoute({ active }: { active: boolean }) {
	const principal = usePrincipal();
	const person = principal.person;
	return (
		<div className="page ops-page">
			<PageHeader
				title="My activity"
				description={
					person
						? `Signed in as ${person.name} (${person.login}).`
						: "What you did on this hub, and what is shared with you."
				}
			/>
			{principal.kind === "refused" && (
				<p className="hub-notice" data-tone="bad" role="alert">
					{principal.message}
				</p>
			)}
			{person && (
				<section aria-label="Shared with me" className="access-tab">
					<h2 className="access-subhead">Shared with you</h2>
					{person.grants.length === 0 ? (
						<EmptyState
							title={person.empty ?? NOTHING_SHARED}
							hint={`Ask ${ownerNameOf(person)} to share a session, a project or a machine with you.`}
						/>
					) : (
						<ul className="access-list">
							{person.grants.map(grant => (
								<li key={grant.id}>
									<b>{scopeLabel(grant.scope)}</b> as {grant.role} ·{" "}
									<span className="ops-dim">
										{grant.expiresAt === null ? "no end date" : `until ${pktDateTime(grant.expiresAt)}`}
									</span>
								</li>
							))}
						</ul>
					)}
					{person.ending.map(item => (
						<p key={item.scope} className="hub-notice" data-tone="warn">
							{endingLine(item.scope, item.endsInMinutes)}
						</p>
					))}
				</section>
			)}
			{person && <MyHeld active={active} owner={ownerNameOf(person)} />}
			<h2 className="access-subhead">Your actions</h2>
			<MyActivity active={active} />
		</div>
	);
}

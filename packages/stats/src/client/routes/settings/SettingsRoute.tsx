import { isRestricted, ownerNameOf, personScreens, usePrincipal } from "../../data/me";
import { EmptyState, PageHeader } from "../../ui";
import { AuditTab } from "./AuditTab";
import { GrantsTab } from "./GrantsTab";
import { HubSettingsTab } from "./HubSettingsTab";
import { PeopleTab } from "./PeopleTab";
import { RolesTab } from "./RolesTab";
import { RootsTab } from "./RootsTab";
import "../ops.css";
import "./access.css";

export type SettingsTab = "people" | "roles" | "grants" | "projects" | "audit" | "settings";

const TABS: {
	id: SettingsTab;
	label: string;
	/** The screen a person's grants must reach; the owner always has every screen. */ person?: "audit" | "settings";
}[] = [
	{ id: "people", label: "People" },
	{ id: "roles", label: "Roles" },
	{ id: "grants", label: "Grants" },
	{ id: "projects", label: "Projects" },
	{ id: "audit", label: "Audit", person: "audit" },
	{ id: "settings", label: "Settings", person: "settings" },
];

export interface SettingsRouteProps {
	active: boolean;
	sub: string | null;
	setSub: (sub: string | null) => void;
}

/** Settings: people, roles, grants, project folders, the audit and the hub's settings, as tabs (`#/settings/<tab>`). */
export function SettingsRoute({ active, sub, setSub }: SettingsRouteProps) {
	const principal = usePrincipal();
	// Until the hub says who this is, show nothing: the owner's screens are never mounted for an unknown browser.
	if (principal.kind === "loading") return <div className="page ops-page" aria-busy="true" />;
	const screens = personScreens(principal.person);
	const isPerson = isRestricted(principal);
	const tabs = TABS.filter(tab => !isPerson || (tab.person !== undefined && screens[tab.person]));
	const tab = tabs.find(t => t.id === sub) ?? tabs[0];

	return (
		<div className="page ops-page">
			<PageHeader
				title="People & settings"
				description={
					isPerson
						? "What your grants let you read and change."
						: "Who can use this hub, what they may do and what they can reach. Every change is audited."
				}
			/>
			{principal.kind === "refused" && (
				<p className="hub-notice" data-tone="bad" role="alert">
					{principal.message}
				</p>
			)}
			{tab === undefined ? (
				<EmptyState
					title="Nothing here for you"
					hint={`Ask ${ownerNameOf(principal.person)} if you need to see or change something here.`}
				/>
			) : (
				<>
					<div className="tabs" role="tablist" aria-label="Settings screens">
						{tabs.map(t => (
							<button
								key={t.id}
								type="button"
								role="tab"
								className="tab"
								aria-selected={t.id === tab.id}
								data-active={t.id === tab.id}
								onClick={() => setSub(t.id)}
							>
								{t.label}
							</button>
						))}
					</div>
					{tab.id === "people" && <PeopleTab active={active} />}
					{tab.id === "roles" && <RolesTab active={active} />}
					{tab.id === "grants" && <GrantsTab active={active} />}
					{tab.id === "projects" && <RootsTab active={active} />}
					{tab.id === "audit" && <AuditTab active={active} />}
					{tab.id === "settings" && <HubSettingsTab active={active} />}
				</>
			)}
		</div>
	);
}

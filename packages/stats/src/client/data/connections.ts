import { hubFetch, hubPost } from "./hub";

export interface ConnectionAccount {
	credentialId?: number;
	identity: string;
	email?: string | null;
	label: string | null;
	accountId: string | null;
	orgId: string | null;
	type: "oauth" | "api_key";
	expiresAt: number | null;
	ok: boolean;
	managed: boolean;
	priority: number;
	policyMatched: boolean;
	/** Effective usage cutoff in percent; absent on a hub without the "limits" capability. */
	cutoffPct?: number | null;
	/** The cutoff in force if this account's own setting is cleared; null means none. Absent on older hubs. */
	cutoffDefaultPct?: number | null;
	cutoffSource?: "account" | "default" | "none";
	cutoffEffect?: "routing" | "alert-only";
	/** Why the cutoff only alerts; null when it routes traffic. */
	cutoffReason?: CutoffReason;
	enforce?: boolean;
}

export type CutoffReason = "single-account" | "no-policy" | "no-usage-data" | null;

export interface ConnectionProvider {
	provider: string;
	label: string;
	style: "device" | "paste" | "api-key" | "questions";
	accounts: ConnectionAccount[];
}

export interface ConnectionsResponse {
	machine: string;
	providers: ConnectionProvider[];
	login: unknown | null;
	/** Features this machine's hub offers; "limits" means the usage cutoff controls work. */
	capabilities?: string[];
}

export const fetchConnections = (machine?: string, signal?: AbortSignal) =>
	hubFetch<ConnectionsResponse>("connections", { signal }, machine);

export const removeCredential = (machine: string | undefined, credentialId: number, confirm: string) =>
	hubPost<{ removed: boolean }>("connections/remove", { credentialId, confirm }, machine);

/**
 * Owner writes that can ask for a step-up code: a Settings save (`POST /api/hub/settings`, which asks when a
 * safeguard is loosened) and Pause all people (`POST /api/hub/pause`: on at once, off needs a code).
 */
import { HubError, hubFetch } from "./hub";
import { hubPostStepUp } from "./stepup";

/**
 * The setting changed since the page read it (409 `stale_version`): the caller should reload the settings and let the
 * person try again. `version` is the hub's current one.
 */
export class StaleSettingError extends HubError {
	version: unknown;

	constructor(cause: HubError) {
		super(cause.status, cause.endpoint, cause.message, cause.code, "stale_version");
		this.details = cause.details;
		this.version = cause.details.version ?? null;
	}
}

async function save(body: Record<string, unknown>): Promise<SavedSetting> {
	try {
		return await hubPostStepUp<SavedSetting>("settings", body);
	} catch (error) {
		if (error instanceof HubError && error.reason === "stale_version") throw new StaleSettingError(error);
		throw error;
	}
}

export interface SavedSetting {
	setting: unknown;
	saved: string;
	/** A person's digest change that waits for the owner (HTTP 202): the stored value is as it was. */
	pending?: { person: string; text: string }[];
}

/** Save one Settings value. `version` is the one the page last read; the hub refuses a stale save. */
export function saveHubSetting(name: string, value: unknown, version: unknown): Promise<SavedSetting> {
	return save({ name, value, version });
}

/** Put a setting back to its default. */
export function resetHubSetting(name: string, version: unknown): Promise<SavedSetting> {
	return save({ name, reset: true, version });
}

/** Pause or resume every person's access. Turning it off goes through the step-up dialog. */
export function setPauseAllPeople(on: boolean): Promise<{ paused: boolean }> {
	return hubPostStepUp("pause", { on });
}

/** One row of `GET /api/hub/settings` (omp_hub/settings.py `entry`). A secret's value is `{set: boolean}`; its text never comes. */
export interface HubSetting {
	name: string;
	label: string;
	/** The group the setting belongs to on the Settings screen. */
	page: string;
	kind: string;
	value: unknown;
	default: unknown;
	version: number;
	low: number | null;
	high: number | null;
	unit: string;
	choices: string[];
	ownerOnly: boolean;
	/** The permission a person needs to change it. */
	permission: string;
	nodeScoped: boolean;
	secret: boolean;
	/** What the setting is for, in the hub's words; empty when it has none. */
	help?: string;
}

export function getSettingsList(signal?: AbortSignal): Promise<{ settings: HubSetting[]; peopleHub: boolean }> {
	return hubFetch("settings", { signal });
}

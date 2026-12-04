/**
 * Live ingest for a running dashboard: background session sync, rollup
 * refresh, and a status stream the client subscribes to (`/api/events`).
 *
 * Ingest starts when the server binds (`startServer`), not when a page connects, and a background scan of
 * recently written transcripts runs at the hub-set interval whether or not a watcher or a page exists.
 *
 * The dashboard never waits for ingest. {@link StatsLive.start} kicks a full
 * sync in the background and watches the sessions directory; changed
 * transcripts are re-synced (only those files) shortly after they are written.
 * Every batch that changes stored rows bumps {@link LiveStatus.version}
 * (throttled), so open pages refetch and fill in while parsing is still
 * running; syncs that change nothing leave the version alone.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, hasFsCode, isEacces, logger } from "@oh-my-pi/pi-utils";
import { syncAllSessions } from "./aggregator";
import { getDataVersion, initDb } from "./db";
import { getParseFailures } from "./ingest-coverage";
import { readIngestSettings } from "./ingest-settings";
import { isCompressScratchPath, isRunArtifactName, listAllSessionFiles } from "./parser";
import { getRollupStatus, refreshRollups } from "./rollup";
import type { IngestStatus, LiveStatus, LiveSyncStatus } from "./shared-types";

/** Wait this long after the last transcript write before syncing it. */
const WATCH_DEBOUNCE_MS = 800;
/** Sync pending writes at most this long after the first, even while agents keep writing (the debounce never settles). Kept at the fork's 2 s freshness bound, not upstream's 5 s. */
const WATCH_MAX_WAIT_MS = 2000;
/** Spacing from the end of one full resync to the start of the next, catching anything the watcher missed. */
const FULL_SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** Minimum spacing of `version` bumps; each bump makes open pages refetch. */
const VERSION_THROTTLE_MS = 1000;
/**
 * The same while a full sync runs. Pages rebuild on the thread that ingests, so a catch-up over many transcripts would
 * otherwise spend most of its time serving refetches; the held-back bump lands when the sync ends.
 */
const SYNCING_VERSION_THROTTLE_MS = 15_000;
/** Delay before retrying a failed sync (typically a lock held by another omp process). */
const SYNC_RETRY_MS = 10_000;
/** Minimum spacing of {@link StatsLive.syncRecentlyWritten} scans. */
const RECENT_SCAN_MS = 1500;
/** A live-view scan re-syncs transcripts modified this recently. */
const RECENT_WRITE_WINDOW_MS = 10 * 60 * 1000;
/** Minimum spacing of progress-only status events. */
const PROGRESS_THROTTLE_MS = 150;

/** How often the hub-written settings are checked while a scan is waiting, so a changed interval applies at once. */
const SETTINGS_POLL_MS = 2000;

/** Knobs for tests; production uses the defaults. */
export interface StatsLiveOptions {
	/** Watch the sessions directory. Off, ingest relies on the timers alone. Default on. */
	watcher?: boolean;
	/** Milliseconds per second of the scan interval setting. Default 1000. */
	intervalUnitMs?: number;
	/** Milliseconds between settings checks. Default 2000. */
	settingsPollMs?: number;
}

/** Receives each distinct status and its JSON serialization (shared by every listener). */
type Listener = (status: LiveStatus, frame: string) => void;

/** One per process; owned by the dashboard server (see `startServer`). */
export class StatsLive {
	#version = 1;
	#sync: LiveSyncStatus = { phase: "idle", current: 0, total: 0, processed: 0, lastSyncedAt: null, error: null };
	#indexingHours = 0;
	#listeners = new Set<Listener>();
	/** Last frame sent to listeners; identical statuses are not re-sent. */
	#lastFrame: string | null = null;
	/** `PRAGMA data_version` at the last sync; null before the first. */
	#dataVersion: number | null = null;

	#started = false;
	#watcher: fs.FSWatcher | null = null;
	#fullSyncTimer: NodeJS.Timeout | null = null;
	#debounceTimer: NodeJS.Timeout | null = null;
	#maxWaitTimer: NodeJS.Timeout | null = null;
	#versionTimer: NodeJS.Timeout | null = null;
	#progressTimer: NodeJS.Timeout | null = null;
	#retryTimer: NodeJS.Timeout | null = null;
	#lastVersionAt = 0;
	#lastRecentScan = 0;
	#scanningRecent = false;
	#scanTimer: NodeJS.Timeout | null = null;
	#settingsTimer: NodeJS.Timeout | null = null;
	/** Interval (seconds) the pending scan timer was armed with, and when it was armed. */
	#armedIntervalS = 0;
	#armedAt = 0;
	#lastScanAt: number | null = null;
	readonly #options: Required<StatsLiveOptions>;

	constructor(options: StatsLiveOptions = {}) {
		this.#options = { watcher: true, intervalUnitMs: 1000, settingsPollMs: SETTINGS_POLL_MS, ...options };
	}

	/** Queued work: specific files, or `"all"` for a full sync. */
	#queued: Set<string> | "all" | null = null;
	#syncing = false;
	#refreshing = false;
	#refreshAgain = false;

	status(): LiveStatus {
		return { version: this.#version, sync: { ...this.#sync }, indexingHours: this.#indexingHours };
	}

	/** Receive every status change; returns the unsubscribe function. */
	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Begin background ingest: an immediate full sync, the transcript watcher, and periodic resyncs. Idempotent. */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		if (this.#options.watcher) this.#watch();
		// Each full sync schedules the next when it ends (see #runSync).
		this.#scheduleScan();
		this.#settingsTimer = setInterval(() => this.#applySettings(), this.#options.settingsPollMs);
		this.#settingsTimer.unref?.();
		this.requestSync();
	}

	/** Ingest health for `GET /api/ingest`: interval in force, last scan and sync, files that failed to parse. */
	ingestStatus(): IngestStatus {
		const settings = readIngestSettings();
		return {
			running: this.#started,
			scanIntervalS: settings.scanIntervalS,
			scanIntervalSource: settings.source,
			settingsError: settings.error,
			lastScanAt: this.#lastScanAt,
			lastSyncedAt: this.#sync.lastSyncedAt,
			parseFailures: getParseFailures(),
		};
	}

	/** Arm the next background scan with the interval currently in the hub-written file. */
	#scheduleScan(): void {
		this.#armedIntervalS = readIngestSettings().scanIntervalS;
		this.#armedAt = Date.now();
		this.#armScanTimer(this.#armedIntervalS * this.#options.intervalUnitMs);
	}

	#armScanTimer(delayMs: number): void {
		clearTimeout(this.#scanTimer ?? undefined);
		this.#scanTimer = setTimeout(() => {
			this.#scanTimer = null;
			if (!this.#started) return;
			void this.scanRecent().finally(() => {
				if (this.#started) this.#scheduleScan();
			});
		}, delayMs);
		this.#scanTimer.unref?.();
	}

	/**
	 * A changed interval re-arms the waiting scan timer from when it was armed: a shorter interval fires sooner
	 * (at once if it has already elapsed), a longer one defers. A scan that is running re-reads the file when it ends.
	 */
	#applySettings(): void {
		if (!this.#started || !this.#scanTimer) return;
		const intervalS = readIngestSettings().scanIntervalS;
		if (intervalS === this.#armedIntervalS) return;
		this.#armedIntervalS = intervalS;
		this.#armScanTimer(Math.max(0, this.#armedAt + intervalS * this.#options.intervalUnitMs - Date.now()));
	}

	/** One background scan now: sync transcripts changed in the last 10 minutes, with or without a watcher. */
	async scanRecent(): Promise<void> {
		await this.#syncRecent(true);
		this.#lastScanAt = Date.now();
	}

	stop(): void {
		this.#started = false;
		this.#watcher?.close();
		this.#watcher = null;
		clearTimeout(this.#scanTimer ?? undefined);
		clearInterval(this.#settingsTimer ?? undefined);
		this.#scanTimer = this.#settingsTimer = null;
		for (const timer of [
			this.#fullSyncTimer,
			this.#debounceTimer,
			this.#maxWaitTimer,
			this.#versionTimer,
			this.#progressTimer,
			this.#retryTimer,
		]) {
			clearTimeout(timer ?? undefined);
		}
		this.#fullSyncTimer = this.#debounceTimer = this.#maxWaitTimer = null;
		this.#versionTimer = this.#progressTimer = this.#retryTimer = null;
		this.#queued = null;
	}

	/**
	 * Queue a sync of `files`, or of every session when omitted. Requests made
	 * while a sync runs coalesce into one follow-up run.
	 */
	requestSync(files?: readonly string[]): void {
		if (!files) this.#queued = "all";
		else if (this.#queued !== "all") {
			this.#queued ??= new Set();
			for (const file of files) this.#queued.add(file);
		}
		void this.#drain();
	}

	/**
	 * Queue a sync of transcripts written in the last few minutes, at most once
	 * per {@link RECENT_SCAN_MS}. The live traffic view calls this on every poll
	 * so it stays current without relying on the watcher, which can deliver no
	 * events at all (seen on macOS) and otherwise leaves new requests to the
	 * periodic full sync. Unchanged transcripts cost a stat; changed ones are
	 * read from their stored offset.
	 */
	syncRecentlyWritten(): void {
		void this.#syncRecent(false);
	}

	/**
	 * Find recently modified transcripts and queue them. The live-view poll is rate-limited; the background scan
	 * ({@link scanRecent}) is not, and resolves once the queued sync has finished so its caller can time the next one.
	 */
	async #syncRecent(background: boolean): Promise<void> {
		const now = Date.now();
		if (this.#scanningRecent || (!background && now - this.#lastRecentScan < RECENT_SCAN_MS)) return;
		this.#lastRecentScan = now;
		this.#scanningRecent = true;
		try {
			const recent: string[] = [];
			await Promise.all(
				(await listAllSessionFiles()).map(async file => {
					try {
						if (now - (await fs.promises.stat(file)).mtimeMs <= RECENT_WRITE_WINDOW_MS) recent.push(file);
					} catch {
						// Removed between listing and stat: nothing to sync.
					}
				}),
			);
			if (recent.length > 0) {
				this.requestSync(recent);
				if (background) await this.#idle();
			}
		} catch (error) {
			logger.debug("Stats recent-transcript scan failed", { error: String(error) });
		} finally {
			this.#scanningRecent = false;
		}
	}

	/**
	 * Resolves when no scan, sync or queued work is left. A sync cannot be cancelled once it runs, so a caller that
	 * stops this hub and then moves or closes the database (test teardown) awaits this first, or the sync would write
	 * into whatever database is current when it gets there.
	 */
	async settled(): Promise<void> {
		while (this.#scanningRecent || this.#syncing || this.#queued) await Bun.sleep(10);
	}

	/** Resolves when no sync is running or queued. */
	async #idle(): Promise<void> {
		while (this.#syncing || this.#queued) await Bun.sleep(25);
	}

	async #drain(): Promise<void> {
		if (this.#syncing) return;
		this.#syncing = true;
		try {
			while (this.#queued) {
				const work = this.#queued;
				this.#queued = null;
				await this.#runSync(work === "all" ? undefined : [...work]);
			}
		} finally {
			this.#syncing = false;
		}
	}

	async #runSync(files: string[] | undefined): Promise<void> {
		// Targeted syncs of a file or two stay quiet; only full syncs show progress.
		const visible = files === undefined;
		if (visible) {
			// Any full sync (periodic or requested) resets the schedule; the next is armed when this one ends.
			clearTimeout(this.#fullSyncTimer ?? undefined);
			this.#fullSyncTimer = null;
			this.#sync = { ...this.#sync, phase: "syncing", current: 0, total: 0, processed: 0, error: null };
			this.#emit();
		}
		let committed = 0;
		try {
			await initDb();
			const result = await syncAllSessions({
				files,
				onProgress: event => {
					if (visible) {
						this.#sync = {
							...this.#sync,
							current: event.current,
							total: event.total,
							processed: event.processed,
						};
						this.#emitProgress();
					}
					// Only committed row changes make pages refetch; unchanged transcripts cost nothing.
					if (event.changes > committed) {
						committed = event.changes;
						this.#changed();
					}
				},
			});
			this.#sync = {
				...this.#sync,
				phase: "idle",
				processed: visible ? result.processed : this.#sync.processed,
				lastSyncedAt: Date.now(),
				error: null,
			};
		} catch (error) {
			logger.warn("Stats live sync failed", { error: String(error) });
			this.#sync = { ...this.#sync, phase: "error", error: error instanceof Error ? error.message : String(error) };
			// Usually lock contention with another omp process writing the same
			// database; committed batches are kept, so a retry resumes where it stopped.
			if (this.#started) {
				clearTimeout(this.#retryTimer ?? undefined);
				this.#retryTimer = setTimeout(() => {
					this.#retryTimer = null;
					this.requestSync(files);
				}, SYNC_RETRY_MS);
			}
		}
		try {
			// Another process may have ingested too; its commits move SQLite's data_version.
			if (this.#externalWrites()) this.#changed();
			// A full sync held its last bump back: show its data now rather than at the end of the throttle.
			if (visible && this.#versionTimer) this.#advanceVersion();
			this.#emit();
		} finally {
			// Spaced from the end, so a full sync slower than the interval never runs back to back with the next.
			// Armed even if the reporting above throws: the schedule is a chain, and a lost link ends it.
			if (visible && this.#started) this.#scheduleFullSync();
		}
	}

	#scheduleFullSync(): void {
		clearTimeout(this.#fullSyncTimer ?? undefined);
		this.#fullSyncTimer = setTimeout(() => {
			this.#fullSyncTimer = null;
			this.requestSync();
		}, FULL_SYNC_INTERVAL_MS);
		this.#fullSyncTimer.unref?.();
	}

	/** Whether another connection committed since the last check (always true on the first). */
	#externalWrites(): boolean {
		const current = getDataVersion();
		if (current === null) return false;
		const changed = current !== this.#dataVersion;
		this.#dataVersion = current;
		return changed;
	}

	/** Stored data changed: refresh rollups and (throttled) bump the version. */
	#changed(): void {
		void this.#refresh();
		this.#bumpVersion();
	}

	/** Bump the data version (throttled, more so during a full sync), making open pages refetch. */
	#bumpVersion(): void {
		if (this.#versionTimer) return;
		const spacing = this.#sync.phase === "syncing" ? SYNCING_VERSION_THROTTLE_MS : VERSION_THROTTLE_MS;
		const wait = Math.max(0, this.#lastVersionAt + spacing - Date.now());
		this.#versionTimer = setTimeout(() => this.#advanceVersion(), wait);
	}

	/** Bump the data version now, cancelling a pending throttled bump. */
	#advanceVersion(): void {
		clearTimeout(this.#versionTimer ?? undefined);
		this.#versionTimer = null;
		this.#lastVersionAt = Date.now();
		this.#version++;
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	async #refresh(): Promise<void> {
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return;
		}
		this.#refreshing = true;
		try {
			do {
				this.#refreshAgain = false;
				await refreshRollups({
					onProgress: remaining => {
						this.#indexingHours = remaining;
						// Each rolled batch fills in more history for open pages; the rows
						// themselves are already being rolled, so only the version moves.
						if (remaining > 0) this.#bumpVersion();
					},
				});
			} while (this.#refreshAgain);
		} catch (error) {
			logger.warn("Stats rollup refresh failed", { error: String(error) });
		} finally {
			this.#refreshing = false;
		}
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	#watch(): void {
		const root = getSessionsDir();
		const pending = new Set<string>();
		const flush = () => {
			clearTimeout(this.#debounceTimer ?? undefined);
			clearTimeout(this.#maxWaitTimer ?? undefined);
			this.#debounceTimer = this.#maxWaitTimer = null;
			const files = [...pending];
			pending.clear();
			this.requestSync(files);
		};
		try {
			this.#watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
				if (
					!filename?.endsWith(".jsonl") ||
					isCompressScratchPath(filename) ||
					isRunArtifactName(path.basename(filename))
				)
					return;
				pending.add(path.join(root, filename));
				clearTimeout(this.#debounceTimer ?? undefined);
				this.#debounceTimer = setTimeout(flush, WATCH_DEBOUNCE_MS);
				this.#maxWaitTimer ??= setTimeout(flush, WATCH_MAX_WAIT_MS);
			});
			this.#watcher.on("error", error => {
				// An unreadable subtree (e.g. a root-only directory) fails only its own watch; the rest keeps reporting.
				if (isEacces(error) || hasFsCode(error, "EPERM")) {
					logger.debug("Stats session watcher skipped an unreadable directory", { error: String(error) });
					return;
				}
				logger.warn("Stats session watcher failed; relying on periodic sync", { error: String(error) });
				this.#watcher?.close();
				this.#watcher = null;
			});
		} catch (error) {
			// No sessions dir yet, or recursive watch unsupported: periodic full syncs cover it.
			logger.debug("Stats session watcher unavailable", { root, error: String(error) });
		}
	}

	#emitProgress(): void {
		if (this.#progressTimer) return;
		this.#progressTimer = setTimeout(() => {
			this.#progressTimer = null;
			this.#emit();
		}, PROGRESS_THROTTLE_MS);
	}

	#emit(): void {
		const status = this.status();
		const frame = JSON.stringify(status);
		if (frame === this.#lastFrame) return;
		this.#lastFrame = frame;
		for (const listener of this.#listeners) {
			try {
				listener(status, frame);
			} catch (error) {
				logger.warn("Stats live listener failed", { error: String(error) });
			}
		}
	}
}

let instance: StatsLive | null = null;

/** The process-wide live hub. */
export function statsLive(): StatsLive {
	instance ??= new StatsLive();
	return instance;
}

/** {@link StatsLive.settled} for the process-wide hub, if one was ever created. */
export async function settleStatsLive(): Promise<void> {
	await instance?.settled();
}

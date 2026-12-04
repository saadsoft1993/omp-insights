/**
 * The last report the hub sent, kept in IndexedDB so the next visit can show it before the network answers.
 * Every failure is swallowed: a missing or broken store only means no saved copy.
 */

export const SAVED_REPORT_SCHEMA = 1;

export interface SavedReport {
	schema: number;
	data: unknown;
	savedAt: number;
	/** The report file's mtime when this copy was saved. */
	stamp: number;
}

export interface SavedReportStore {
	get(id: string): Promise<SavedReport | undefined>;
	put(id: string, value: SavedReport): Promise<void>;
	delete(id: string): Promise<void>;
	clear(): Promise<void>;
}

const DB_NAME = "omp-dashboard-reports";
const STORE_NAME = "reports";

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function indexedDbStore(): SavedReportStore | null {
	if (typeof indexedDB === "undefined") return null;
	let opened: Promise<IDBDatabase> | null = null;
	const open = () => {
		opened ??= new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(DB_NAME, 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
		return opened;
	};
	const run = async <T>(mode: IDBTransactionMode, make: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
		const db = await open();
		return request(make(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)));
	};
	return {
		get: id => run("readonly", s => s.get(id) as IDBRequest<SavedReport | undefined>),
		put: async (id, value) => {
			await run("readwrite", s => s.put(value, id));
		},
		delete: async id => {
			await run("readwrite", s => s.delete(id));
		},
		clear: async () => {
			await run("readwrite", s => s.clear());
		},
	};
}

let store: SavedReportStore | null = indexedDbStore();
let generation = 0;
/** The last data object saved per report: saving is triggered by new data, never by a stamp change alone. */
const lastSaved = new Map<string, unknown>();
/** Bumped by `forgetSavedReport`, so a write queued before it is dropped. */
const revisions = new Map<string, number>();

export async function readSavedReport(id: string): Promise<SavedReport | null> {
	if (!store) return null;
	try {
		const saved = await store.get(id);
		return saved && saved.schema === SAVED_REPORT_SCHEMA ? saved : null;
	} catch {
		return null;
	}
}

/** Save `data` unless this very object is already saved; the write runs after the current task so rendering is not delayed. */
export function saveReport(id: string, data: unknown, stamp: number): void {
	const target = store;
	if (!target || lastSaved.get(id) === data) return;
	lastSaved.set(id, data);
	const gen = generation;
	const revision = revisions.get(id) ?? 0;
	setTimeout(() => {
		if (gen !== generation || (revisions.get(id) ?? 0) !== revision) return;
		target.put(id, { schema: SAVED_REPORT_SCHEMA, data, savedAt: Date.now(), stamp }).catch(() => {});
	}, 0);
}

export function forgetSavedReport(id: string): void {
	lastSaved.delete(id);
	revisions.set(id, (revisions.get(id) ?? 0) + 1);
	store?.delete(id).catch(() => {});
}

export function clearSavedReports(): void {
	generation++;
	lastSaved.clear();
	store?.clear().catch(() => {});
}

export function setSavedReportStoreForTests(next: SavedReportStore | null): void {
	store = next;
	generation = 0;
	lastSaved.clear();
	revisions.clear();
}

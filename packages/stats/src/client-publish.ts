import { closeSync, type Dirent, openSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { HASHED_ASSET } from "./static-assets";

/** `src="..."` and `href="..."` values of a page that point at a file beside it (no scheme, no leading slash). */
function localReferences(html: string): string[] {
	const refs = new Set<string>();
	for (const match of html.matchAll(/\b(?:src|href)="([^"#?]+)"/g)) {
		const ref = match[1];
		if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref)) refs.add(ref.replace(/^\.?\//, ""));
	}
	return [...refs];
}

async function exists(file: string): Promise<boolean> {
	try {
		return (await fs.stat(file)).isFile();
	} catch {
		return false;
	}
}

/**
 * Checks that a built client directory is complete enough to serve: `index.html` exists, every file it references
 * exists (hashed ones with their `.br`), and every hashed script a hashed script imports exists too. Throws one error
 * naming everything that is missing.
 */
export async function validateClientDir(dir: string): Promise<void> {
	const problems: string[] = [];
	let html = "";
	try {
		html = await Bun.file(path.join(dir, "index.html")).text();
	} catch {
		throw new Error("The client build has no index.html");
	}
	const hashed = new Set<string>();
	for (const ref of localReferences(html)) {
		if (!(await exists(path.join(dir, ref)))) problems.push(`index.html references ${ref}, which is missing`);
		else if (HASHED_ASSET.test(ref)) hashed.add(ref);
	}
	if (hashed.size === 0) problems.push("index.html references no hashed script or style sheet");
	// Imports between scripts: a chunk named by another chunk must be there too, or a page fails on first visit.
	const queue = [...hashed].filter(name => name.endsWith(".js"));
	for (const name of queue) {
		const code = await Bun.file(path.join(dir, name)).text();
		for (const match of code.matchAll(/"\.\/((?:index|chunk)-[A-Za-z0-9_-]+\.js)"/g)) {
			const target = match[1];
			if (hashed.has(target)) continue;
			if (await exists(path.join(dir, target))) {
				hashed.add(target);
				queue.push(target);
			} else problems.push(`${name} imports ${target}, which is missing`);
		}
	}
	for (const name of [...hashed, "index.html"])
		if (!(await exists(path.join(dir, `${name}.br`)))) problems.push(`${name}.br is missing`);
	if (problems.length) throw new Error(`The client build is incomplete:\n- ${problems.join("\n- ")}`);
}

/** A name part no other publish, in this or any process, will produce. */
function uniqueId(): string {
	return `${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

/** What the publish lock needs from libc: `flock(2)` and the calling thread's `errno`. */
export interface Libc {
	flock(fd: number, operation: number): number;
	errno(): number;
}

/** Thrown when the lock cannot be used at all (no libc binding on this platform), as opposed to being held. */
export class LockUnavailableError extends Error {}

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK: Record<string, number> = { darwin: 35, linux: 11 };

async function loadLibc(): Promise<Libc> {
	const platform = process.platform;
	const library = platform === "darwin" ? "libSystem.B.dylib" : platform === "linux" ? "libc.so.6" : null;
	if (!library) throw new LockUnavailableError(`The dashboard client lock is not available on ${platform}`);
	try {
		const { dlopen, FFIType, read } = await import("bun:ffi");
		const errnoSymbol = platform === "darwin" ? "__error" : "__errno_location";
		const lib = dlopen(library, {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			[errnoSymbol]: { args: [], returns: FFIType.ptr },
		});
		const errnoAt = lib.symbols[errnoSymbol] as unknown as () => number;
		return {
			flock: (fd, operation) => lib.symbols.flock(fd, operation),
			errno: () => read.i32(errnoAt() as never),
		};
	} catch (error) {
		throw new LockUnavailableError(`The dashboard client lock is not available: ${error}`);
	}
}

let libcLoader: () => Promise<Libc> = loadLibc;
let libc: Promise<Libc> | undefined;

/** Tests only: swap the libc binding (or, with no argument, restore the real one). */
export function setLibcForTests(loader?: () => Promise<Libc>): void {
	libcLoader = loader ?? loadLibc;
	libc = undefined;
}

/** A held publish lock. Closing its file releases it; so does the process dying, however it dies. */
interface Lock {
	release(): void;
}

function lockPathFor(finalDir: string): string {
	return path.join(path.dirname(finalDir), `.${path.basename(finalDir)}-publish.lock`);
}

/**
 * One try at the publish lock: an exclusive, non-blocking `flock(2)` on the plain file `.<name>-publish.lock` beside
 * `finalDir`. The kernel owns the lock and drops it when the file is closed or the process ends, so there is no owner
 * to identify, no stale lock to take over and nothing to clean up; the file itself is never deleted. Null when another
 * publish holds it. Throws {@link LockUnavailableError} when there is no way to lock on this machine.
 */
async function tryLock(finalDir: string): Promise<Lock | null> {
	const file = lockPathFor(finalDir);
	await fs.mkdir(path.dirname(finalDir), { recursive: true });
	libc ??= libcLoader();
	const lib = await libc.catch(error => {
		libc = undefined;
		throw error instanceof LockUnavailableError
			? error
			: new LockUnavailableError(`The dashboard client lock is not available: ${error}`);
	});
	let fd: number;
	try {
		fd = openSync(file, "a");
	} catch (error) {
		const hint = (error as NodeJS.ErrnoException).code === "EISDIR" ? "; it is a directory, remove it" : "";
		throw new LockUnavailableError(
			`The dashboard client lock is not available: cannot open ${file}${hint} (${error})`,
		);
	}
	// The descriptor belongs to the returned lock once it is held; on any other way out it is closed here.
	let held = false;
	try {
		if (lib.flock(fd, LOCK_EX | LOCK_NB) === 0) {
			held = true;
			let released = false;
			return {
				release: () => {
					// A second close could close a descriptor the process has since opened for something else.
					if (!released) closeSync(fd);
					released = true;
				},
			};
		}
		const errno = lib.errno();
		if (errno === EWOULDBLOCK[process.platform]) return null;
		throw new Error(`Locking ${file} failed (errno ${errno})`);
	} finally {
		if (!held) closeSync(fd);
	}
}

/** Takes the lock, trying every 200 ms for up to `waitMs` while a running publish holds it; null when it still does. */
async function lockClientDir(finalDir: string, waitMs: number): Promise<Lock | null> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const lock = await tryLock(finalDir);
		if (lock || Date.now() >= deadline) return lock;
		await Bun.sleep(200);
	}
}

/**
 * The directory restore and cleanup, for a caller that holds the lock (so no other publish is moving anything):
 * 1. With `finalDir` missing, the newest complete `finalDir.prev-*` is renamed back to it.
 * 2. `finalDir.next-*` directories are removed; so are the `finalDir.prev-*` ones, but only once `finalDir` is
 *    complete: a previous copy is never removed while it may be the only complete one.
 */
async function recoverLocked(finalDir: string): Promise<void> {
	const parent = path.dirname(finalDir);
	const base = path.basename(finalDir);
	let names: string[];
	try {
		names = await fs.readdir(parent);
	} catch {
		return;
	}
	const pattern = new RegExp(
		`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(next|prev)-\\d+(?:-\\d+-[0-9a-f]+)?$`,
	);
	const leftovers: { dir: string; kind: string; ctimeMs: number }[] = [];
	for (const name of names) {
		const match = pattern.exec(name);
		if (!match) continue;
		const dir = path.join(parent, name);
		try {
			const stat = await fs.stat(dir);
			if (stat.isDirectory()) leftovers.push({ dir, kind: match[1], ctimeMs: stat.ctimeMs });
		} catch {
			// Gone since the listing.
		}
	}
	if (leftovers.length === 0) return;

	const isComplete = (dir: string) =>
		validateClientDir(dir).then(
			() => true,
			() => false,
		);
	const finalIsDir = await fs.stat(finalDir).then(
		stat => stat.isDirectory(),
		() => false,
	);
	let finalComplete = finalIsDir && (await isComplete(finalDir));
	if (!finalIsDir) {
		const previous = leftovers.filter(entry => entry.kind === "prev").sort((a, b) => b.ctimeMs - a.ctimeMs);
		for (const entry of previous) {
			if (!(await isComplete(entry.dir))) continue;
			await fs.rename(entry.dir, finalDir);
			finalComplete = true;
			break;
		}
	}
	for (const entry of leftovers) {
		if (entry.kind === "next" || finalComplete) await fs.rm(entry.dir, { recursive: true, force: true });
	}
}

/**
 * Puts the served directory right after a publish that died half way (between moving `finalDir` aside and putting the
 * new one in place nothing is served) and clears what such publishes and failed builds left. Runs under the publish
 * lock; returns false, doing nothing, when a publish is running right now, because that one is moving the directory.
 */
export async function recoverClientDir(finalDir: string): Promise<boolean> {
	try {
		await fs.access(path.dirname(finalDir));
	} catch {
		return true;
	}
	const lock = await lockClientDir(finalDir, 0);
	if (!lock) return false;
	try {
		await recoverLocked(finalDir);
	} finally {
		lock.release();
	}
	return true;
}

/** Test hooks: where a publish can be stopped to check what a crash there leaves. */
export interface PublishHooks {
	/** After `finalDir` was moved aside, before the staging directory takes its place. */
	afterMoveAside?: () => Promise<void>;
	/** How long to wait for another publish to finish. Default two minutes. */
	lockWaitMs?: number;
}

/**
 * Builds into a sibling staging directory and only then replaces `finalDir`, so a failed build never leaves the
 * served directory missing or half written. Under the publish lock (a second publish waits for the first), a publish
 * that died earlier is recovered; `populate` fills the staging directory; it is validated; `finalDir` is moved aside to
 * a name of its own, the staging directory takes its place and is validated there; and only then the old copy is
 * removed. On any failure `finalDir` is put back as it was, the staging directory is removed and the old copy is kept.
 */
export async function publishClientDir(
	finalDir: string,
	populate: (stagingDir: string) => Promise<void>,
	hooks: PublishHooks = {},
): Promise<void> {
	const lock = await lockClientDir(finalDir, hooks.lockWaitMs ?? 120_000);
	if (!lock) throw new Error("Another dashboard client publish is running");
	const staging = `${finalDir}.next-${uniqueId()}`;
	const previous = `${finalDir}.prev-${uniqueId()}`;
	let movedAside = false;
	let installed = false;
	try {
		await recoverLocked(finalDir);
		await fs.mkdir(staging, { recursive: true });
		await populate(staging);
		await validateClientDir(staging);
		try {
			await fs.rename(finalDir, previous);
			movedAside = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await hooks.afterMoveAside?.();
		await fs.rename(staging, finalDir);
		installed = true;
		await validateClientDir(finalDir);
	} catch (error) {
		if (installed) await fs.rename(finalDir, staging).catch(() => {});
		if (movedAside) await fs.rename(previous, finalDir).catch(() => {});
		await fs.rm(staging, { recursive: true, force: true });
		throw error;
	} finally {
		lock.release();
	}
	// Only the copy this publish made, and only now that its replacement is in place and complete.
	await fs.rm(previous, { recursive: true, force: true });
}

async function getLatestMtime(dir: string): Promise<number> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		// Tolerate missing source trees (e.g. installs without the dashboard
		// sources); the caller falls back to prebuilt assets or a clear build
		// failure instead of crashing on the scan.
		if (isEnoent(err)) return 0;
		throw err;
	}

	const promises = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			promises.push(getLatestMtime(fullPath));
		} else if (entry.isFile()) {
			promises.push(fs.stat(fullPath).then(stats => stats.mtimeMs));
		}
	}

	let latest = 0;
	await Promise.allSettled(promises).then(results => {
		for (const result of results) {
			if (result.status === "fulfilled") {
				latest = Math.max(latest, result.value);
			}
		}
	});
	return latest;
}

/**
 * Makes sure `staticDir` holds a client built after the newest file of `sourceDir`: a directory a dead publish left
 * missing is recovered first, and `build` runs only when what is there is missing or older than the sources. While a
 * publish is running it does nothing; where locking is impossible it serves a complete client as it is, or fails.
 */
export async function ensureClientDir(staticDir: string, sourceDir: string, build: () => Promise<void>): Promise<void> {
	try {
		// A publish is running: it is replacing the directory, and what is served now is all there is to go by.
		if (!(await recoverClientDir(staticDir))) return;
	} catch (error) {
		// Without a lock there is no recovering and no publishing, but a complete client can still be served.
		if (!(error instanceof LockUnavailableError)) throw error;
		const complete = await validateClientDir(staticDir).then(
			() => true,
			() => false,
		);
		if (!complete) throw error;
		return;
	}
	// build.json is written last by the build; the hashed file names are not known here.
	const sourceMtime = await getLatestMtime(sourceDir);
	try {
		const [indexStats, buildStats] = await Promise.all([
			fs.stat(path.join(staticDir, "index.html")),
			fs.stat(path.join(staticDir, "build.json")),
		]);
		if (
			indexStats.isFile() &&
			buildStats.isFile() &&
			indexStats.mtimeMs >= sourceMtime &&
			buildStats.mtimeMs >= sourceMtime
		)
			return;
	} catch {
		// Missing: build.
	}
	await build();
}

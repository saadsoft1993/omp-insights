import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	ensureClientDir,
	type Libc,
	publishClientDir,
	recoverClientDir,
	setLibcForTests,
	validateClientDir,
} from "../src/client-publish";
import { writeClient } from "./helpers/client-fixture";

let root = "";
let finalDir = "";

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-client-publish-"));
	finalDir = path.join(root, "client");
});

afterEach(async () => {
	setLibcForTests();
	await fs.rm(root, { recursive: true, force: true });
});

/** The lock file stays after every use (it is never deleted), so listings leave it out. */
const LOCK = ".client-publish.lock";
const entries = async () => (await fs.readdir(root)).filter(name => name !== LOCK).sort();
const pageText = async () => (await Bun.file(path.join(finalDir, "index.html")).text()).match(/<\/script>(\w+)</)?.[1];

describe("publishClientDir", () => {
	it("replaces the served directory only after a complete build, and leaves nothing behind", async () => {
		await writeClient(finalDir, "old");
		await publishClientDir(finalDir, dir => writeClient(dir, "new"));
		expect(await pageText()).toBe("new");
		expect(await Bun.file(path.join(finalDir, "index-hash-js-new.js")).exists()).toBe(true);
		expect(await Bun.file(path.join(finalDir, "index-hash-js-old.js")).exists()).toBe(false);
		expect(await entries()).toEqual(["client"]);
	});

	it("builds the first time, when there is no directory yet", async () => {
		await publishClientDir(finalDir, dir => writeClient(dir, "new"));
		expect(await pageText()).toBe("new");
		expect(await entries()).toEqual(["client"]);
	});

	it("leaves the served directory intact when the build fails", async () => {
		await writeClient(finalDir, "old");
		await expect(
			publishClientDir(finalDir, async dir => {
				await writeClient(dir, "new");
				throw new Error("bundler exploded");
			}),
		).rejects.toThrow("bundler exploded");
		expect(await pageText()).toBe("old");
		expect(await Bun.file(path.join(finalDir, "index-hash-js-old.js.br")).exists()).toBe(true);
		expect(await entries()).toEqual(["client"]);
	});

	it("leaves the served directory intact when the build is incomplete", async () => {
		await writeClient(finalDir, "old");
		await expect(
			publishClientDir(finalDir, dir => writeClient(dir, "new", ["chunk-hash-page-new.js"])),
		).rejects.toThrow("chunk-hash-page-new.js, which is missing");
		expect(await pageText()).toBe("old");
		expect(await entries()).toEqual(["client"]);
	});
});

describe("validateClientDir", () => {
	it("accepts a complete directory", async () => {
		await writeClient(finalDir, "ok");
		await validateClientDir(finalDir);
	});

	it("rejects a directory without a page", async () => {
		await fs.mkdir(finalDir);
		await expect(validateClientDir(finalDir)).rejects.toThrow("no index.html");
	});

	it("names a script or style sheet the page references that is missing", async () => {
		await writeClient(finalDir, "ok", ["index-hash-js-ok.js", "index-hash-css-ok.css"]);
		const error = await validateClientDir(finalDir).catch((e: Error) => e);
		expect(String(error)).toContain("index.html references index-hash-js-ok.js, which is missing");
		expect(String(error)).toContain("index.html references index-hash-css-ok.css, which is missing");
	});

	it("names a chunk that a script imports but that is missing", async () => {
		await writeClient(finalDir, "ok", ["chunk-hash-page-ok.js"]);
		await expect(validateClientDir(finalDir)).rejects.toThrow(
			"index-hash-js-ok.js imports chunk-hash-page-ok.js, which is missing",
		);
	});

	it("requires a Brotli copy of every hashed file and of the page", async () => {
		await writeClient(finalDir, "ok", ["index-hash-js-ok.js.br", "chunk-hash-page-ok.js.br", "index.html.br"]);
		const error = String(await validateClientDir(finalDir).catch((e: Error) => e));
		for (const name of ["index-hash-js-ok.js.br", "chunk-hash-page-ok.js.br", "index.html.br"])
			expect(error).toContain(`${name} is missing`);
	});

	it("requires a file the page names that is not hashed", async () => {
		await writeClient(finalDir, "ok", ["favicon.ico"]);
		await expect(validateClientDir(finalDir)).rejects.toThrow("favicon.ico, which is missing");
	});
});

/** A pid that is certainly not running: a child that has exited. */
async function deadPid(): Promise<number> {
	const child = Bun.spawn([process.execPath, "-e", ""]);
	await child.exited;
	return child.pid;
}

const prevName = (pid: number, tag = "aaaa0000") => `client.prev-${pid}-1-${tag}`;
const waitFor = async (file: string) => {
	for (let i = 0; i < 400 && !(await Bun.file(file).exists()); i++) await Bun.sleep(25);
	if (!(await Bun.file(file).exists())) throw new Error(`${file} never appeared`);
};

/** A publisher in another process, stopped between moving the old directory aside and the swap, holding the lock. */
async function swapInAnotherProcess(release?: string) {
	const marker = path.join(root, "paused");
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "helpers/publish-and-die.ts"),
			finalDir,
			marker,
			...(release ? [release] : []),
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	try {
		await waitFor(marker);
	} catch (error) {
		child.kill();
		throw new Error(`${error}: ${await new Response(child.stderr).text()}`);
	}
	await fs.rm(marker);
	return child;
}

describe("a publish that dies half way", () => {
	it("leaves the directory missing, and the next publish restores it and then builds", async () => {
		await writeClient(finalDir, "old");
		const child = await swapInAnotherProcess();
		child.kill("SIGKILL");
		await child.exited;
		const left = await entries();
		expect(left).toHaveLength(2);
		expect(left.filter(name => name.startsWith(`client.next-${child.pid}-`))).toHaveLength(1);
		expect(left.filter(name => name.startsWith(`client.prev-${child.pid}-`))).toHaveLength(1);

		let sawRestored = "";
		await publishClientDir(finalDir, async dir => {
			sawRestored = (await Bun.file(path.join(finalDir, "index.html")).text()).match(/<\/script>(\w+)</)?.[1] ?? "";
			await writeClient(dir, "newer");
		});
		// The old client was back in place while the new one was being built, and the new one replaced it.
		expect(sawRestored).toBe("old");
		expect(await pageText()).toBe("newer");
		expect(await entries()).toEqual(["client"]);
	});

	it("is restored by ensureClientDir before it decides whether to build", async () => {
		await writeClient(finalDir, "old");
		await Bun.write(path.join(finalDir, "build.json"), "{}");
		const sources = path.join(root, "src");
		await Bun.write(path.join(sources, "a.ts"), "");
		await fs.utimes(path.join(sources, "a.ts"), 1, 1);
		// Same crash, by hand: the served directory moved aside and nothing put in its place.
		const pid = await deadPid();
		await fs.rename(finalDir, path.join(root, prevName(pid)));
		let built = 0;
		await ensureClientDir(finalDir, sources, async () => {
			built++;
		});
		// Restored, and current against its sources: nothing to build.
		expect(built).toBe(0);
		expect(await pageText()).toBe("old");
		expect(await entries()).toEqual(["client", "src"]);

		// With newer sources it restores first, and then builds.
		await fs.rename(finalDir, path.join(root, prevName(pid)));
		await Bun.write(path.join(sources, "a.ts"), "changed");
		let sawRestored = false;
		await ensureClientDir(finalDir, sources, async () => {
			sawRestored = await Bun.file(path.join(finalDir, "index.html")).exists();
			built++;
		});
		expect(sawRestored).toBe(true);
		expect(built).toBe(1);
	});
});

describe("a publish that is running", () => {
	it("is not disturbed by recovery: nothing is installed while it holds the lock", async () => {
		await writeClient(finalDir, "old");
		const release = path.join(root, "release");
		const child = await swapInAnotherProcess(release);
		// An older leftover of a dead process that recovery would happily install now, with the directory missing.
		const dead = await deadPid();
		await writeClient(path.join(root, prevName(dead, "bbbb1111")), "stale");
		const before = await entries();
		expect(await Bun.file(path.join(finalDir, "index.html")).exists()).toBe(false);

		expect(await recoverClientDir(finalDir)).toBe(false);
		let built = 0;
		await ensureClientDir(finalDir, path.join(root, "nosources"), async () => {
			built++;
		});
		expect(built).toBe(0);
		expect(await entries()).toEqual(before);
		expect(await Bun.file(path.join(finalDir, "index.html")).exists()).toBe(false);

		// The swap finishes by itself and its rename is not in the way of anything.
		await Bun.write(release, "go");
		expect(await child.exited).toBe(0);
		expect(await pageText()).toBe("new");
		// Its own old copy is gone with it; only the dead process's leftover is still there, for the next recovery.
		expect((await entries()).filter(name => name !== "release")).toEqual(["client", prevName(dead, "bbbb1111")]);
	});

	it("makes a second publisher wait for it, then run, one after the other", async () => {
		await writeClient(finalDir, "old");
		await Promise.all([
			publishClientDir(finalDir, dir => writeClient(dir, "first")),
			publishClientDir(finalDir, dir => writeClient(dir, "second")),
		]);
		expect(["first", "second"]).toContain(await pageText());
		expect(await entries()).toEqual(["client"]);
	});

	it("fails a publisher that waited long enough, and leaves everything as it was", async () => {
		await writeClient(finalDir, "old");
		const release = path.join(root, "release");
		const child = await swapInAnotherProcess(release);
		const before = await entries();
		await expect(publishClientDir(finalDir, dir => writeClient(dir, "mine"), { lockWaitMs: 300 })).rejects.toThrow(
			"Another dashboard client publish is running",
		);
		expect(await entries()).toEqual(before);
		await Bun.write(release, "go");
		expect(await child.exited).toBe(0);
		expect(await pageText()).toBe("new");
	});
});

/** Publishers in separate processes that all want the lock at once; each builds for a moment while holding it. */
async function contend(...tags: string[]): Promise<number[]> {
	const children = tags.map(tag =>
		Bun.spawn([process.execPath, path.join(import.meta.dir, "helpers/publish-contend.ts"), finalDir, tag], {
			stdout: "ignore",
			stderr: "inherit",
		}),
	);
	return Promise.all(children.map(child => child.exited));
}

describe("the publish lock", () => {
	it("serves two real processes in turn, and is free for a third afterwards", async () => {
		await writeClient(finalDir, "old");
		expect(await contend("first", "second")).toEqual([0, 0]);
		expect(["first", "second"]).toContain(await pageText());
		expect(await entries()).toEqual(["client"]);

		// Nothing is left holding it: a publisher with no patience at all gets it on the first try.
		await publishClientDir(finalDir, dir => writeClient(dir, "third"), { lockWaitMs: 0 });
		expect(await pageText()).toBe("third");
		expect(await recoverClientDir(finalDir)).toBe(true);
	});

	it("is free the moment its holder is killed, with nothing to take over", async () => {
		await writeClient(finalDir, "old");
		const child = await swapInAnotherProcess();
		child.kill("SIGKILL");
		await child.exited;
		// No waiting and no checking who held it: the kernel let go when the process did.
		await publishClientDir(finalDir, dir => writeClient(dir, "after"), { lockWaitMs: 0 });
		expect(await pageText()).toBe("after");
		expect(await entries()).toEqual(["client"]);
	});

	it("is not held by a publish that failed", async () => {
		await expect(publishClientDir(finalDir, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
		expect(await entries()).toEqual([]);
		expect(await recoverClientDir(finalDir)).toBe(true);
		await publishClientDir(finalDir, dir => writeClient(dir, "next"), { lockWaitMs: 0 });
		expect(await pageText()).toBe("next");
	});
});

describe("where locking is impossible", () => {
	const noLock = () => setLibcForTests(() => Promise.reject(new Error("no libc here")));

	it("fails a publish with a clear error and changes nothing", async () => {
		await writeClient(finalDir, "old");
		noLock();
		await expect(publishClientDir(finalDir, dir => writeClient(dir, "new"))).rejects.toThrow(
			"The dashboard client lock is not available",
		);
		expect(await pageText()).toBe("old");
		expect(await entries()).toEqual(["client"]);
	});

	it("still serves a complete client, without building", async () => {
		await writeClient(finalDir, "old");
		const sources = path.join(root, "src");
		await Bun.write(path.join(sources, "a.ts"), "newer than the build");
		noLock();
		let built = 0;
		await ensureClientDir(finalDir, sources, async () => {
			built++;
		});
		expect(built).toBe(0);
		expect(await pageText()).toBe("old");
	});

	it("fails ensureClientDir when there is no complete client to serve", async () => {
		noLock();
		await expect(
			ensureClientDir(finalDir, path.join(root, "src"), async () => {
				throw new Error("must not build");
			}),
		).rejects.toThrow("The dashboard client lock is not available");
	});

	it("tells a locking error apart from a held lock", async () => {
		const fake: Libc = { flock: () => -1, errno: () => 9 };
		setLibcForTests(async () => fake);
		await expect(publishClientDir(finalDir, dir => writeClient(dir, "new"), { lockWaitMs: 0 })).rejects.toThrow(
			"failed (errno 9)",
		);
	});

	it("fails closed when the lock path is a directory, and still serves a complete client", async () => {
		await writeClient(finalDir, "old");
		await fs.mkdir(path.join(root, LOCK));
		await expect(publishClientDir(finalDir, dir => writeClient(dir, "new"), { lockWaitMs: 0 })).rejects.toThrow(
			"it is a directory, remove it",
		);
		expect(await pageText()).toBe("old");
		expect((await fs.stat(path.join(root, LOCK))).isDirectory()).toBe(true);

		const sources = path.join(root, "src");
		await Bun.write(path.join(sources, "a.ts"), "newer than the build");
		let built = 0;
		await ensureClientDir(finalDir, sources, async () => {
			built++;
		});
		expect(built).toBe(0);
		expect(await pageText()).toBe("old");
	});

	it("does not leak the lock file's descriptor when the binding throws or reports an error", async () => {
		const openFds = () => fsSync.readdirSync("/dev/fd").length;
		const bindings: Record<string, Libc> = {
			"flock throws": {
				flock: () => {
					throw new Error("ffi call failed");
				},
				errno: () => 0,
			},
			"errno throws": {
				flock: () => -1,
				errno: () => {
					throw new Error("ffi errno failed");
				},
			},
			"flock fails": { flock: () => -1, errno: () => 9 },
		};
		for (const [name, fake] of Object.entries(bindings)) {
			setLibcForTests(async () => fake);
			const before = openFds();
			for (let i = 0; i < 25; i++)
				await expect(
					publishClientDir(finalDir, dir => writeClient(dir, "new"), { lockWaitMs: 0 }),
				).rejects.toThrow();
			expect(openFds(), name).toBe(before);
		}
	});
});

describe("recoverClientDir", () => {
	it("restores the newest complete previous directory and removes the rest", async () => {
		const [older, newer, broken] = [await deadPid(), await deadPid(), await deadPid()];
		// Created one after the other: the order of their change times is the order of creation.
		await writeClient(path.join(root, prevName(older)), "older");
		await Bun.sleep(20);
		await writeClient(path.join(root, prevName(newer)), "newer");
		await Bun.sleep(20);
		// The newest, but incomplete: never wins.
		await writeClient(path.join(root, prevName(broken)), "broken", ["chunk-hash-page-broken.js"]);
		await writeClient(path.join(root, `client.next-${older}-1-aaaa0000`), "staged");
		expect(await recoverClientDir(finalDir)).toBe(true);
		expect(await pageText()).toBe("newer");
		expect(await entries()).toEqual(["client"]);
	});

	it("keeps every previous directory while the served one is not complete", async () => {
		const pid = await deadPid();
		await writeClient(finalDir, "partial", ["chunk-hash-page-partial.js"]);
		await writeClient(path.join(root, prevName(pid)), "old");
		await writeClient(path.join(root, `client.next-${pid}-1-aaaa0000`), "staged");
		await recoverClientDir(finalDir);
		// The served directory is not touched, and the only good copy is not thrown away; staging is.
		expect(await entries()).toEqual(["client", prevName(pid)]);
		expect(await pageText()).toBe("partial");
	});

	it("removes leftovers once the served directory is complete", async () => {
		await writeClient(finalDir, "current");
		const pid = await deadPid();
		await writeClient(path.join(root, prevName(pid)), "gone");
		await writeClient(path.join(root, `client.next-${pid}-1-aaaa0000`), "gone");
		await recoverClientDir(finalDir);
		expect(await entries()).toEqual(["client"]);
		expect(await pageText()).toBe("current");
	});

	it("also clears leftovers named by process id alone", async () => {
		await writeClient(finalDir, "current");
		await writeClient(path.join(root, "client.prev-4242"), "gone");
		await recoverClientDir(finalDir);
		expect(await entries()).toEqual(["client"]);
	});

	it("does nothing when there are no leftovers or no parent directory", async () => {
		expect(await recoverClientDir(path.join(root, "missing", "client"))).toBe(true);
		await recoverClientDir(finalDir);
		expect(await entries()).toEqual([]);
	});
});

describe("a previous copy is never lost to a publish that fails", () => {
	it("keeps a complete previous directory with this process's own pid while the served one is incomplete", async () => {
		await writeClient(finalDir, "partial", ["chunk-hash-page-partial.js"]);
		const same = path.join(root, `client.prev-${process.pid}`);
		await writeClient(same, "onlycopy");
		await expect(
			publishClientDir(finalDir, async () => {
				throw new Error("population failed");
			}),
		).rejects.toThrow("population failed");
		expect(await entries()).toEqual(["client", `client.prev-${process.pid}`]);
		expect(await validateClientDir(same)).toBeUndefined();
		// And once something complete is served, it is cleaned up.
		await fs.rm(finalDir, { recursive: true });
		await recoverClientDir(finalDir);
		expect(await pageText()).toBe("onlycopy");
		expect(await entries()).toEqual(["client"]);
	});

	it("does not reuse the name of a previous copy that is already there", async () => {
		await writeClient(finalDir, "old");
		await publishClientDir(finalDir, dir => writeClient(dir, "one"));
		await publishClientDir(finalDir, dir => writeClient(dir, "two"));
		expect(await pageText()).toBe("two");
		expect(await entries()).toEqual(["client"]);
	});
});

describe("a failed swap", () => {
	it("puts the old directory back where it can, and keeps it where it cannot", async () => {
		await writeClient(finalDir, "old");
		await expect(
			publishClientDir(finalDir, dir => writeClient(dir, "new"), {
				afterMoveAside: async () => {
					// What a failing second rename looks like: the directory it needs is taken.
					await fs.mkdir(finalDir);
					await Bun.write(path.join(finalDir, "occupied"), "x");
				},
			}),
		).rejects.toThrow();
		// The rollback could not rename over the occupied path, so nothing is lost: the old one is still on disk.
		const names = await entries();
		expect(names).toContain("client");
		expect(names.filter(n => n.startsWith("client.next-"))).toEqual([]);
		expect(names.filter(n => n.startsWith("client.prev-"))).toHaveLength(1);
		expect(names).not.toContain(LOCK);
		// And the next run restores it, because it is the only complete copy.
		await fs.rm(finalDir, { recursive: true });
		await recoverClientDir(finalDir);
		expect(await pageText()).toBe("old");
		expect(await entries()).toEqual(["client"]);
	});

	it("rolls back when the swap is interrupted", async () => {
		await writeClient(finalDir, "old");
		await expect(
			publishClientDir(finalDir, dir => writeClient(dir, "new"), {
				afterMoveAside: async () => {
					throw new Error("swap interrupted");
				},
			}),
		).rejects.toThrow("swap interrupted");
		expect(await pageText()).toBe("old");
		expect(await entries()).toEqual(["client"]);
	});
});

import { describe, expect, it, spyOn } from "bun:test";
import * as sync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startServer } from "@oh-my-pi/omp-stats/server";
import {
	buildSessionTrace,
	getTraceEntry,
	resetCanonicalRootsForTests,
	entriesCacheForTests,
	entriesParseStats,
	METADATA_CACHE_MAX,
	metadataCacheSizeForTests,
	readSessionMetadata,
	resolveSessionPath,
	setFdPathResolverForTests,
	withTranscript,
	TracePathError,
} from "@oh-my-pi/omp-stats/trace";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { buildSessionBrief, findSessionFile } from "../src/session-brief";
import { duration } from "../src/client/routes/hub-common";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-audit-dash-");

describe("duration", () => {
	it("words spans without ago", () => {
		expect(duration(5_000)).toBe("under a minute");
		expect(duration(5 * 60_000)).toBe("5 min");
		expect(duration(130 * 60_000)).toBe("2 h 10 min");
		expect(duration(120 * 60_000)).toBe("2 h");
	});
});

function line(obj: unknown): string {
	return `${JSON.stringify(obj)}\n`;
}
const T = 1_700_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const header = line({ type: "session", version: 3, id: "s", timestamp: iso(T), cwd: "/tmp/p" });
function turn(i: number): string {
	return (
		line({
			type: "message",
			id: `u${i}`,
			parentId: i === 0 ? null : `a${i - 1}`,
			timestamp: iso(T + i * 10_000 + 1000),
			message: { role: "user", content: [{ type: "text", text: `go ${i}` }], timestamp: T + i * 10_000 + 1000 },
		}) +
		line({
			type: "message",
			id: `a${i}`,
			parentId: `u${i}`,
			timestamp: iso(T + i * 10_000 + 5000),
			message: {
				role: "assistant",
				model: "m",
				provider: "p",
				api: "x",
				timestamp: T + i * 10_000 + 2000,
				duration: 3000,
				completedAt: T + i * 10_000 + 5000,
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
			},
		})
	);
}

describe("incremental trace parse", () => {
	it("parses only appended lines and equals a full parse", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--inc--");
		await fs.mkdir(dir, { recursive: true });
		const live = path.join(dir, "1700000000000_live.jsonl");
		await Bun.write(live, header + turn(0) + turn(1));
		const first = await buildSessionTrace(live);
		const firstBytes = entriesParseStats.lastParsedBytes;
		const appended = turn(2) + turn(3);
		await fs.appendFile(live, appended);
		await Bun.sleep(5);
		const incremental = await buildSessionTrace(live);
		expect(entriesParseStats.lastParsedBytes).toBe(Buffer.byteLength(appended));
		expect(entriesParseStats.lastParsedBytes).toBeLessThan(firstBytes + 1_000_000);
		expect(incremental.tracks[0].spans.length).toBeGreaterThan(first.tracks[0].spans.length);

		// Same bytes under a new path: no cache, a full parse.
		const copy = path.join(dir, "1700000000001_copy.jsonl");
		await fs.copyFile(live, copy);
		const full = await buildSessionTrace(copy);
		expect(entriesParseStats.lastParsedBytes).toBe((await fs.stat(copy)).size);
		const strip = (t: unknown) =>
			JSON.stringify(t, (k, v) => (["etag", "mtimeMs", "file", "id"].includes(k) ? undefined : v));
		expect(strip(incremental.tracks)).toBe(strip(full.tracks));
		expect(JSON.stringify(incremental.summary ?? null)).toBe(JSON.stringify(full.summary ?? null));
	});

	it("falls back to a full parse when the prefix was rewritten", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--inc2--");
		await fs.mkdir(dir, { recursive: true });
		const f = path.join(dir, "1700000000000_rw.jsonl");
		await Bun.write(f, header + turn(0));
		await buildSessionTrace(f);
		await Bun.write(f, header.replace('"s"', '"t"') + turn(1) + turn(2) + turn(3));
		await Bun.sleep(5);
		await buildSessionTrace(f);
		expect(entriesParseStats.lastParsedBytes).toBe((await fs.stat(f)).size);
	});
});

describe("resolveSessionPath symlinks", () => {
	it("rejects a link that leaves the sessions root", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--link--");
		await fs.mkdir(dir, { recursive: true });
		const outside = path.join(path.dirname(getSessionsDir()), "outside.jsonl");
		await Bun.write(outside, header);
		const link = path.join(dir, "1_link.jsonl");
		await fs.symlink(outside, link);
		expect(() => resolveSessionPath(link)).toThrow(TracePathError);
		const inside = path.join(dir, "1_real.jsonl");
		await Bun.write(inside, header);
		expect(resolveSessionPath(inside)).toBe(inside);
		// An in-root link resolves to its in-root target.
		const inLink = path.join(dir, "1_inlink.jsonl");
		await fs.symlink(inside, inLink);
		expect(resolveSessionPath(inLink)).toBe(inside);
		try {
			resolveSessionPath(link);
			throw new Error("expected a refusal");
		} catch (err) {
			expect(err).toBeInstanceOf(TracePathError);
			// Clients get a generic message; the target path is only in the local detail.
			expect((err as TracePathError).message).toBe("session file is outside the sessions directory");
			expect((err as TracePathError).message).not.toContain(outside);
			expect((err as TracePathError).detail).toContain("symlink");
			expect((err as TracePathError).detail).toContain(outside);
		}
	});

	it("does not put the outside target in the HTTP error body", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--leak--");
		await fs.mkdir(dir, { recursive: true });
		const outside = path.join(path.dirname(getSessionsDir()), "leak-target.jsonl");
		await Bun.write(outside, header);
		const link = path.join(dir, "1_leak.jsonl");
		await fs.symlink(outside, link);
		const server = await startServer(0);
		try {
			for (const route of ["entry?id=u0&", "trace?", "subagents?"]) {
				const res = await fetch(
					`http://127.0.0.1:${server.port}/api/session/${route}file=${encodeURIComponent(link)}`,
				);
				const body = await res.text();
				expect(res.status).toBe(400);
				expect(body).not.toContain("leak-target");
				expect(body).toContain("outside the sessions directory");
			}
		} finally {
			server.stop();
		}
	});
});

describe("sessions root alias", () => {
	it("reads from the canonical root even if the configured link is re-pointed after first use", async () => {
		const root = getSessionsDir();
		const a = `${root}-A`;
		const b = `${root}-B`;
		await fs.mkdir(root, { recursive: true });
		await fs.rename(root, a);
		await fs.symlink(a, root);
		resetCanonicalRootsForTests();
		const rel = path.join("--tmp--alias--", "1700000000000_alias.jsonl");
		await fs.mkdir(path.dirname(path.join(a, rel)), { recursive: true });
		await fs.mkdir(path.dirname(path.join(b, rel)), { recursive: true });
		await Bun.write(path.join(a, rel), header + turn(0));
		await Bun.write(path.join(b, rel), header + turn(1).replace("go 1", "from B").replace("u1", "u0"));
		const display = path.join(root, rel);
		try {
			const first = (await getTraceEntry(display, "u0")) as { message: { content: { text: string }[] } };
			expect(first.message.content[0].text).toBe("go 0");
			// Re-point the alias at a different tree after first use.
			await fs.unlink(root);
			await fs.symlink(b, root);
			const second = (await getTraceEntry(display, "u0")) as { message: { content: { text: string }[] } };
			expect(second.message.content[0].text).toBe("go 0");
		} finally {
			await fs.unlink(root);
			await fs.rename(a, root);
			resetCanonicalRootsForTests();
		}
	});
});

describe("entries cache budget", () => {
	it("evicts the oldest transcript once the total source bytes pass the budget", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--budget--");
		await fs.mkdir(dir, { recursive: true });
		const files = ["a", "b", "c"].map(n => path.join(dir, `1700000000000_${n}.jsonl`));
		for (const f of files) await Bun.write(f, header + turn(0) + turn(1));
		const size = (await fs.stat(files[0])).size;
		entriesCacheForTests.clear();
		entriesCacheForTests.setMaxBytes(size * 2 + 10);
		try {
			for (const f of files) await buildSessionTrace(f);
			expect(entriesCacheForTests.bytes()).toBeLessThanOrEqual(size * 2 + 10);
			const keys = entriesCacheForTests.keys();
			expect(keys).toHaveLength(2);
			expect(keys.some(k => k.endsWith("_a.jsonl"))).toBe(false);
			// A transcript bigger than the budget is not cached at all.
			entriesCacheForTests.setMaxBytes(size - 1);
			await Bun.write(files[0], header + turn(0) + turn(1) + turn(2));
			await buildSessionTrace(files[0]);
			expect(entriesCacheForTests.keys().some(k => k.endsWith("_a.jsonl"))).toBe(false);
			expect(entriesCacheForTests.bytes()).toBeLessThanOrEqual(size - 1);
		} finally {
			entriesCacheForTests.setMaxBytes(64 * 1024 * 1024);
			entriesCacheForTests.clear();
		}
	});
});

describe("entries cache admission", () => {
	it("charges the real file size and caps the entry count", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--admit--");
		await fs.mkdir(dir, { recursive: true });
		const big = path.join(dir, "1700000000000_big.jsonl");
		await Bun.write(big, header + turn(0));
		const size = (await fs.stat(big)).size;
		entriesCacheForTests.clear();
		entriesCacheForTests.setMaxBytes(size - 1);
		try {
			await buildSessionTrace(big);
			expect(entriesCacheForTests.keys()).toEqual([]);
			expect(entriesCacheForTests.bytes()).toBe(0);
			// An unterminated last line counts too: the bytes were read and held.
			entriesCacheForTests.setMaxBytes(size + 100);
			const partial = path.join(dir, "1700000000000_partial.jsonl");
			await Bun.write(partial, header + turn(0).trimEnd());
			const psize = (await fs.stat(partial)).size;
			entriesCacheForTests.setMaxBytes(psize - 1);
			await buildSessionTrace(partial);
			expect(entriesCacheForTests.keys()).toEqual([]);
			entriesCacheForTests.setMaxBytes(64 * 1024 * 1024);
			for (let i = 0; i < 100; i++) {
				const f = path.join(dir, `1700000000000_empty${i}.jsonl`);
				await Bun.write(f, "");
				await buildSessionTrace(f).catch(() => {});
			}
			expect(entriesCacheForTests.keys().length).toBeLessThanOrEqual(64);
		} finally {
			entriesCacheForTests.setMaxBytes(64 * 1024 * 1024);
			entriesCacheForTests.clear();
		}
	});
});

describe("subagent artifacts", () => {
	it("skips a child transcript that is a symlink out of the sessions root", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--child--");
		await fs.mkdir(dir, { recursive: true });
		const root = path.join(dir, "1700000000000_parent.jsonl");
		await Bun.write(root, header + turn(0));
		const artifacts = path.join(dir, "1700000000000_parent");
		await fs.mkdir(artifacts, { recursive: true });
		const outside = path.join(path.dirname(getSessionsDir()), "child-outside.jsonl");
		await Bun.write(outside, header + turn(1));
		await fs.symlink(outside, path.join(artifacts, "0-Sub.jsonl"));
		await Bun.write(path.join(artifacts, "1-Real.jsonl"), header + turn(2));
		entriesCacheForTests.clear();
		await buildSessionTrace(root);
		const read = entriesCacheForTests.keys();
		expect(read.some(k => k.endsWith("1-Real.jsonl"))).toBe(true);
		expect(read.some(k => k.includes("child-outside") || k.endsWith("0-Sub.jsonl"))).toBe(false);
	});
});

describe("metadataCache cap", () => {
	it("never grows past the cap", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--meta--");
		await fs.mkdir(dir, { recursive: true });
		for (let i = 0; i < METADATA_CACHE_MAX + 20; i++) {
			const f = path.join(dir, `${i}_m.jsonl`);
			await Bun.write(f, header);
			await readSessionMetadata(f);
		}
		expect(metadataCacheSizeForTests()).toBe(METADATA_CACHE_MAX);
	}, 60_000);
});

describe("verified transcript open", () => {
	const generic = "session file is outside the sessions directory";

	it("refuses a leaf symlink (ELOOP) with the generic error", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--eloop--");
		await fs.mkdir(dir, { recursive: true });
		const outside = path.join(path.dirname(getSessionsDir()), "eloop-target.jsonl");
		await Bun.write(outside, header + turn(0));
		const link = path.join(dir, "1_link.jsonl");
		await fs.symlink(outside, link);
		const err = await withTranscript(link, h => h.readAll()).catch(e => e);
		expect(err).toBeInstanceOf(TracePathError);
		expect(err.message).toBe(generic);
		expect(err.detail).toContain("ELOOP");
		expect(err.message).not.toContain("eloop-target");
	});

	it("reads a swapped-in outside leaf as a refusal, not as content", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--swapleaf--");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "1_leaf.jsonl");
		await Bun.write(file, header + turn(0));
		const outside = path.join(path.dirname(getSessionsDir()), "swap-leaf-outside.jsonl");
		await Bun.write(outside, header + turn(1));
		resolveSessionPath(file); // validated while it is a regular file
		await fs.unlink(file);
		await fs.symlink(outside, file);
		await expect(getTraceEntry(file, "u0")).rejects.toBeInstanceOf(TracePathError);
		await expect(withTranscript(file, h => h.readAll())).rejects.toBeInstanceOf(TracePathError);
	});

	it("refuses a transcript whose directory was swapped for a link outside the tree", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--swapdir--");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "1_dir.jsonl");
		await Bun.write(file, header + turn(0));
		const outsideDir = path.join(path.dirname(getSessionsDir()), "swapdir-outside");
		await fs.mkdir(outsideDir, { recursive: true });
		await Bun.write(path.join(outsideDir, "1_dir.jsonl"), header + turn(1));
		await fs.rename(dir, `${dir}-moved`);
		await fs.symlink(outsideDir, dir);
		const err = await withTranscript(file, h => h.readAll()).catch(e => e);
		expect(err).toBeInstanceOf(TracePathError);
		expect(err.message).toBe(generic);
		expect(err.detail).toContain("outside the sessions directory");
	});

	it("revalidates a cached brief file: a swapped-in outside link is neither found nor read", async () => {
		const project = path.join(getSessionsDir(), "--tmp--brief-cache--");
		await fs.mkdir(project, { recursive: true });
		const id = "audit-brief-cache-0001";
		const file = path.join(project, `123_${id}.jsonl`);
		const assistant = (text: string) =>
			line({
				type: "message",
				id: "answer",
				parentId: null,
				timestamp: iso(T + 1000),
				message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
			});
		await Bun.write(file, assistant("INSIDE"));
		const found = await findSessionFile(id);
		expect(found).not.toBeNull();
		expect((await buildSessionBrief(found!)).lastMessage?.text).toBe("INSIDE");
		const outside = path.join(path.dirname(getSessionsDir()), "brief-outside.jsonl");
		await Bun.write(outside, assistant("OUTSIDE_TRANSCRIPT"));
		await fs.unlink(file);
		await fs.symlink(outside, file);
		expect(await findSessionFile(id)).toBeNull();
		await expect(buildSessionBrief(found!)).rejects.toBeInstanceOf(TracePathError);
	});
});

describe("descriptor-bound containment", () => {
	it("refuses a file opened through a directory swapped around the open (ancestor ABA)", async () => {
		const root = await fs.realpath((await fs.mkdir(getSessionsDir(), { recursive: true })) ?? getSessionsDir());
		const dir = path.join(root, "--tmp--aba--");
		const saved = path.join(root, "--tmp--aba-saved--");
		const outside = path.join(path.dirname(root), "aba-outside");
		await fs.mkdir(dir, { recursive: true });
		await fs.mkdir(outside, { recursive: true });
		const file = path.join(dir, "1_aba.jsonl");
		await Bun.write(file, header + turn(0));
		await Bun.write(path.join(outside, "1_aba.jsonl"), header + turn(1));
		const realOpen = fs.open;
		const realRealpath = fs.realpath;
		let openedOutside = false;
		const openSpy = spyOn(fs, "open").mockImplementation((async (p: never, ...rest: never[]) => {
			if (String(p) !== file) return (realOpen as (...a: unknown[]) => unknown)(p, ...rest);
			// Point the directory outside for exactly the open, then put it back.
			sync.renameSync(dir, saved);
			sync.symlinkSync(outside, dir);
			const handle = await (realOpen as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
			openedOutside = true;
			sync.unlinkSync(dir);
			sync.renameSync(saved, dir);
			return handle;
		}) as never);
		// The old pathname re-check: realpath reports the inside file, then the directory is pointed outside again
		// so the following stat(realpath) lands on the very file that was opened. Only a check bound to the
		// descriptor itself can tell.
		let swappedAgain = false;
		const realpathSpy = spyOn(fs, "realpath").mockImplementation((async (p: never, ...rest: never[]) => {
			const result = await (realRealpath as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
			if (String(p) === file && openedOutside && !swappedAgain) {
				swappedAgain = true;
				sync.renameSync(dir, saved);
				sync.symlinkSync(outside, dir);
			}
			return result;
		}) as never);
		try {
			const err = await withTranscript(file, h => h.readAll()).catch(e => e);
			expect(openedOutside).toBe(true);
			expect(err).toBeInstanceOf(TracePathError);
			expect(err.message).toBe("session file is outside the sessions directory");
			expect(err.detail).toContain(outside);
		} finally {
			openSpy.mockRestore();
			realpathSpy.mockRestore();
			if (swappedAgain) {
				sync.unlinkSync(dir);
				sync.renameSync(saved, dir);
			}
		}
	});

	it("refuses a FIFO promptly instead of blocking in open", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--fifo--");
		await fs.mkdir(dir, { recursive: true });
		const fifo = path.join(dir, "pipe.jsonl");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const result = await Promise.race([
			withTranscript(fifo, h => h.readAll()).catch(e => e),
			Bun.sleep(2_000).then(() => "timed out"),
		]);
		expect(result).toBeInstanceOf(TracePathError);
		expect((result as TracePathError).detail).toContain("not a regular file");
	});

	it("fails closed when the descriptor's path cannot be determined", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--nopath--");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "1_nopath.jsonl");
		await Bun.write(file, header + turn(0));
		setFdPathResolverForTests(() => null);
		try {
			const err = await withTranscript(file, h => h.readAll()).catch(e => e);
			expect(err).toBeInstanceOf(TracePathError);
			expect(err.message).toBe("session file is outside the sessions directory");
		} finally {
			setFdPathResolverForTests(null);
		}
		expect((await withTranscript(file, h => h.readAll())).length).toBeGreaterThan(0);
	});
});

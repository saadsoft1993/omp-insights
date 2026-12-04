import { describe, expect, it } from "bun:test";
import { acceptsBrotli, HASHED_ASSET, serveClientAsset } from "../src/static-assets";

const files = new Map<string, Blob>([
	["index.html", new File(["<html>page</html>"], "index.html", { type: "text/html;charset=utf-8" })],
	["index.html.br", new File(["br-page"], "index.html.br")],
	["index-abc12345.js", new File(["entry()"], "index-abc12345.js", { type: "text/javascript;charset=utf-8" })],
	["index-abc12345.js.br", new File(["br-entry"], "index-abc12345.js.br")],
	["chunk-9xyz_-12.css", new File(["a{}"], "chunk-9xyz_-12.css", { type: "text/css;charset=utf-8" })],
	["theme.js", new File(["theme()"], "theme.js", { type: "text/javascript;charset=utf-8" })],
]);
const lookup = async (name: string) => files.get(name) ?? null;

describe("hashed asset names", () => {
	it("matches the build's naming contract and nothing else", () => {
		for (const name of ["index-abc12345.js", "chunk-9xyz_-12.css", "chunk-ABCDEF.js", `chunk-${"a".repeat(32)}.js`])
			expect(HASHED_ASSET.test(name), name).toBe(true);
		for (const name of [
			"index.js",
			"index.css",
			"theme.js",
			"chunk-short.js",
			"chunk-abc12.js",
			`chunk-${"a".repeat(33)}.js`,
			"chunk-abc12345.js.br",
			"chunk-abc12345.map",
			"sub/chunk-abc12345.js",
			"plan-markdown-worker.js",
		])
			expect(HASHED_ASSET.test(name), name).toBe(false);
	});
});

describe("acceptsBrotli", () => {
	it("reads the header the way browsers send it", () => {
		expect(acceptsBrotli("gzip, deflate, br, zstd")).toBe(true);
		expect(acceptsBrotli("br")).toBe(true);
		expect(acceptsBrotli("BR;q=0.5")).toBe(true);
		expect(acceptsBrotli("br;q=0, gzip")).toBe(false);
		expect(acceptsBrotli("gzip, deflate")).toBe(false);
		expect(acceptsBrotli("brotli")).toBe(false);
		expect(acceptsBrotli(null)).toBe(false);
	});
});

describe("serveClientAsset", () => {
	it("serves a hashed file forever, as Brotli for a browser that accepts it", async () => {
		const res = await serveClientAsset("/index-abc12345.js", lookup, "gzip, br");
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(res.headers.get("content-encoding")).toBe("br");
		expect(res.headers.get("vary")).toBe("Accept-Encoding");
		expect(res.headers.get("content-type")).toStartWith("text/javascript");
		expect(await res.text()).toBe("br-entry");
	});

	it("serves the plain file, still marked as varying, when Brotli is not accepted", async () => {
		const res = await serveClientAsset("/index-abc12345.js", lookup, "gzip");
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(res.headers.get("vary")).toBe("Accept-Encoding");
		expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(await res.text()).toBe("entry()");
	});

	it("has no Brotli copy to send for a hashed file that has none", async () => {
		const res = await serveClientAsset("/chunk-9xyz_-12.css", lookup, "br");
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(res.headers.get("vary")).toBeNull();
		expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(await res.text()).toBe("a{}");
	});

	it("always revalidates the page, which names the current hashed files", async () => {
		for (const path of ["/", "/index.html", "/traces/some-session"]) {
			const res = await serveClientAsset(path, lookup, "br");
			expect(res.headers.get("cache-control"), path).toBe("no-cache");
			expect(res.headers.get("content-encoding"), path).toBe("br");
			expect(res.headers.get("content-type"), path).toStartWith("text/html");
			expect(await res.text(), path).toBe("br-page");
		}
		expect(await (await serveClientAsset("/", lookup, null)).text()).toBe("<html>page</html>");
	});

	it("keeps exact names working without special caching", async () => {
		const res = await serveClientAsset("/theme.js", lookup, "br");
		expect(res.headers.get("cache-control")).toBeNull();
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(await res.text()).toBe("theme()");
	});

	it("answers 404 for a hashed file that is gone, not the page", async () => {
		const res = await serveClientAsset("/chunk-removed99.js", lookup, "br");
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBeNull();
	});

	it("does not send a Brotli copy as a file of its own", async () => {
		const res = await serveClientAsset("/index-abc12345.js.br", lookup, "br");
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(await res.text()).toBe("br-entry");
	});

	it("answers 404 when there is no page at all", async () => {
		expect((await serveClientAsset("/", async () => null, "br")).status).toBe(404);
	});
});

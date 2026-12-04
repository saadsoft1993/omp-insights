import * as fs from "node:fs/promises";
import * as zlib from "node:zlib";
import { publishClientDir } from "./src/client-publish";
import { HASHED_ASSET } from "./src/static-assets";

// Bundle the React app. Every page but Sessions, Inbox and the shell is a dynamic import, so the entry stays small
// and each page is a chunk of its own. Output names carry a content hash (`index-<hash>.js`, `chunk-<hash>.js`,
// `index-<hash>.css`) so browsers may cache them forever; they all sit at the root of dist/client. src/static-assets.ts
// serves them and must agree on this pattern. The bundle is kept in memory so that only the files below are written.
console.log("Building dashboard client...");
const result = await Bun.build({
	entrypoints: ["./src/client/index.tsx"],
	minify: true,
	splitting: true,
	// React's production build: no development warnings, and about a third less code.
	define: { "process.env.NODE_ENV": '"production"' },
	naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]", asset: "[name]-[hash].[ext]" },
});

if (!result.success) {
	throw new Error(`Build failed\n${result.logs.join("\n")}`);
}

/** Every file this build wrote that the server may compress ahead of time, by name. */
const written = new Map<string, Uint8Array>();
let entryJs = "";
let entryCss = "";
for (const output of result.outputs) {
	const name = output.path.replace(/^\.\//, "");
	if (!HASHED_ASSET.test(name)) throw new Error(`Unexpected client build output ${name}`);
	if (name.startsWith("index-")) {
		if (name.endsWith(".js")) entryJs = name;
		else entryCss = name;
	} else if (name.endsWith(".css")) {
		// The entry's style sheet already holds every page's styles (the pages' own copies are duplicates that
		// nothing loads), so all styles arrive with the first page and no page ever appears unstyled.
		continue;
	}
	written.set(name, new Uint8Array(await output.arrayBuffer()));
}
if (!entryJs || !entryCss) throw new Error("The client build produced no entry script or style sheet");
// theme.js applies the persisted theme before first paint (no flash). It is a file, not an inline
// script, so the page works under a strict Content-Security-Policy (script-src 'self').
const themeJs = `(function () {
  try {
    var stored = localStorage.getItem("omp-stats-theme");
    var system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    var theme = stored === "light" || stored === "dark" ? stored : system;
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  } catch (e) {}
})();
`;

const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-title" content="omp">
    <title>omp</title>
    <script src="theme.js"></script>
    <link rel="stylesheet" href="${entryCss}">
    <link rel="icon" type="image/x-icon" href="favicon.ico">
    <link rel="manifest" href="manifest.webmanifest">
    <link rel="apple-touch-icon" href="apple-touch-icon.png">
    <meta name="theme-color" content="#0E1016">
</head>
<body>
    <div id="root"></div>
    <script src="${entryJs}" type="module"></script>
</body>
</html>`;

// Built into a staging directory that replaces dist/client only once complete (see src/client-publish.ts), so a
// failed build leaves the directory the server is serving as it was.
await publishClientDir("./dist/client", async out => {
	for (const [name, bytes] of written) await Bun.write(`${out}/${name}`, bytes);

	// A separate same-origin worker keeps parsing untrusted plans off the UI thread.
	const worker = await Bun.build({
		entrypoints: ["./src/client/routes/plan-markdown-worker.ts"],
		outdir: out,
		conditions: ["worker"],
		minify: true,
		naming: "plan-markdown-worker.js",
	});
	if (!worker.success) {
		throw new Error(`Worker build failed\n${worker.logs.join("\n")}`);
	}

	// Static asset the bundler never emits; copied beside the bundle so the on-disk client and the embedded archive both serve it.
	await fs.copyFile("./src/client/favicon.ico", `${out}/favicon.ico`);

	// Installable-app files: the manifest and its icons (PNG, since iOS ignores SVG home-screen icons).
	for (const file of ["manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"]) {
		await fs.copyFile(`./src/client/icons/${file}`, `${out}/${file}`);
	}

	// build.json tells the hub which UI build it serves (shown by /api/hub/version). The id is a hash of the
	// bundle, so it changes exactly when the shipped code does.
	const hasher = new Bun.CryptoHasher("sha256");
	for (const name of [...written.keys()].sort()) {
		hasher.update(name);
		hasher.update(written.get(name) ?? new Uint8Array());
	}
	hasher.update(await Bun.file(`${out}/plan-markdown-worker.js`).bytes());

	await Bun.write(`${out}/theme.js`, themeJs);
	await Bun.write(`${out}/index.html`, indexHtml);

	// Brotli copies, made once here so the server never compresses on a request: `<name>.br` beside every hashed file,
	// the page and the worker. The server sends one to a browser that accepts it.
	const brotli = (bytes: Uint8Array) =>
		zlib.brotliCompressSync(bytes, {
			params: {
				[zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
				[zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
			},
		});
	const compressed = [...written.keys(), "index.html", "plan-markdown-worker.js"];
	for (const name of compressed)
		await Bun.write(`${out}/${name}.br`, brotli(await Bun.file(`${out}/${name}`).bytes()));

	await Bun.write(
		`${out}/build.json`,
		JSON.stringify({ buildId: hasher.digest("hex").slice(0, 12), builtAt: new Date().toISOString() }),
	);

	const entryBytes = written.get(entryJs) ?? new Uint8Array();
	const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
	console.log(
		`Initial script ${entryJs}: ${kb(entryBytes.length)}, ${kb(zlib.gzipSync(entryBytes, { level: 9 }).length)} gzip, ${kb(brotli(entryBytes).length)} br; ${written.size} files in total`,
	);

	console.log("Build complete");
});

/**
 * Serving the built dashboard client (`dist/client`, or the archive embedded in a compiled binary).
 *
 * The build writes `index.html` plus content-hashed code and style files at the root of the directory, each with a
 * pre-compressed `.br` sibling (see build.ts). A hashed name changes whenever its content does, so browsers may keep
 * it forever; `index.html` names the current ones, so it is always revalidated. The hashed-name pattern is the
 * contract between the build and every server that serves this directory.
 */

/** Names the client build gives its entry, chunks and style sheet. Anything else in the directory keeps its exact name. */
export const HASHED_ASSET = /^(index|chunk)-[A-Za-z0-9_-]{6,32}\.(js|css)$/;

const IMMUTABLE = "public, max-age=31536000, immutable";

/** Reads one file of the client directory by its relative name; null when there is none. */
export type AssetLookup = (name: string) => Promise<Blob | null>;

/** Whether the request accepts Brotli: `br` is listed and not refused with `q=0`. */
export function acceptsBrotli(acceptEncoding: string | null): boolean {
	if (!acceptEncoding) return false;
	for (const part of acceptEncoding.split(",")) {
		const [token, ...params] = part.trim().toLowerCase().split(";");
		if (token.trim() !== "br") continue;
		const quality = params.map(p => p.trim()).find(p => p.startsWith("q="));
		return quality === undefined || Number(quality.slice(2)) > 0;
	}
	return false;
}

/**
 * The response for a request path: the file itself or its Brotli sibling, with the caching its kind calls for. A
 * path that is not a file falls back to `index.html` (the app's own routes), except a hashed name: a tab opened
 * before an update asks for a chunk that no longer exists, and answering it with the page would be read as
 * JavaScript. That is a 404.
 */
export async function serveClientAsset(
	requestPath: string,
	lookup: AssetLookup,
	acceptEncoding: string | null,
): Promise<Response> {
	let name = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
	let file = await lookup(name);
	if (!file) {
		if (HASHED_ASSET.test(name)) return new Response("Not Found", { status: 404 });
		name = "index.html";
		file = await lookup(name);
		if (!file) return new Response("Not Found", { status: 404 });
	}
	const headers: Record<string, string> = {};
	if (HASHED_ASSET.test(name)) headers["Cache-Control"] = IMMUTABLE;
	else if (name === "index.html") headers["Cache-Control"] = "no-cache";
	// `.br` files are never requested for by name through this path: a sibling is only ever a variant of the file.
	const brotli = name.endsWith(".br") ? null : await lookup(`${name}.br`);
	if (!brotli) return new Response(file, { headers });
	headers.Vary = "Accept-Encoding";
	if (!acceptsBrotli(acceptEncoding)) return new Response(file, { headers });
	headers["Content-Encoding"] = "br";
	headers["Content-Type"] = file.type;
	return new Response(brotli, { headers });
}

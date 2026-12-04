import * as path from "node:path";

/** A complete client directory: the page, an entry script that imports one chunk, a style sheet, all with `.br`. */
export async function writeClient(dir: string, tag: string, skip: string[] = []): Promise<void> {
	const files: Record<string, string> = {
		"index.html": `<html><head><script src="theme.js"></script><link rel="stylesheet" href="index-hash-css-${tag}.css"><link rel="icon" href="favicon.ico"></head><body><script src="index-hash-js-${tag}.js" type="module"></script>${tag}</body></html>`,
		[`index-hash-js-${tag}.js`]: `import("./chunk-hash-page-${tag}.js");`,
		[`chunk-hash-page-${tag}.js`]: `export default 1;`,
		[`index-hash-css-${tag}.css`]: "a{}",
		"theme.js": "",
		"favicon.ico": "ico",
	};
	for (const [name, body] of Object.entries(files)) {
		if (skip.includes(name)) continue;
		await Bun.write(path.join(dir, name), body);
		if (/^(index|chunk)-|^index\.html$/.test(name) && !skip.includes(`${name}.br`))
			await Bun.write(path.join(dir, `${name}.br`), body);
	}
}

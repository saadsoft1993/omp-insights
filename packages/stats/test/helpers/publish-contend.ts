// Run by test/client-publish.test.ts: publishes a client built slowly, so that several of these overlap.
import { publishClientDir } from "../../src/client-publish";
import { writeClient } from "./client-fixture";

const [finalDir, tag] = process.argv.slice(2);
await publishClientDir(finalDir, async dir => {
	await Bun.sleep(300);
	await writeClient(dir, tag);
});

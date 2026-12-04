// Run by test/client-publish.test.ts: publishes a client, then stops between moving the old directory aside and
// putting the new one in place, holding the publish lock. With a `release` file it carries on once that file exists
// (a swap that is merely slow); without one it hangs there, for the test to kill the process.
import { publishClientDir } from "../../src/client-publish";
import { writeClient } from "./client-fixture";

const [finalDir, marker, release] = process.argv.slice(2);
await publishClientDir(finalDir, dir => writeClient(dir, "new"), {
	afterMoveAside: async () => {
		await Bun.write(marker, "paused");
		while (!release || !(await Bun.file(release).exists())) await Bun.sleep(20);
	},
});

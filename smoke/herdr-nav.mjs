// Herdr where there is no Herdr: HOME points at an empty temporary directory, so ~/.local/bin/herdr-app
// and hc are missing, as on a Mac without Herdr (and on the CI runner). Both commands must come up
// cleanly — an explanation in the list, a HUD from the hotkey — rather than fail in the runtime.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "herdr-nav-smoke-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

export default function (t) {
  t.test("without herdr-app the list says Herdr is not reachable", async () => {
    const session = t.launch("go-to-tab", { home });
    const empty = await session.until(() => session.nodes("List.EmptyView")[0], "the empty view");
    t.assert.equal(empty.props.title, "Herdr window not reachable");
    t.assert.deepEqual(session.items(), []);
  });

  // Where Herdr is not running this tries `open -b dev.herdr.app`; when that fails it is a HUD, not a crash.
  t.test("the navigator hotkey finishes cleanly", async () => {
    const session = t.launch("open-nav", { home });
    await session.until(() => session.state.finished, "the command to finish");
  });
}

// One global hotkey for Herdr:
//   Herdr not running            → launch it
//   running, jump not open       → bring Herdr forward and open the jump mod (cmd+p)
//   Herdr in front, jump open    → close jump (the same key toggles, as cmd+p does)
import { getFrontmostApplication, showHUD } from "@raycast/api";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const HERDR_APP = join(homedir(), ".local/bin/herdr-app");
const BUNDLE_ID = "dev.herdr.app";
const MOD = "jump";

function exec(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err)
        reject(Object.assign(new Error(stderr.trim() || err.message), { code: (err as { code?: number }).code }));
      else resolve(stdout);
    });
  });
}

const running = () =>
  exec("/usr/bin/pgrep", ["-x", "Herdr"]).then(
    () => true,
    () => false,
  );

// A failure (Herdr not installed, no `open`) is a HUD, not an uncaught error.
export default async function Command() {
  try {
    await toggle();
  } catch (e) {
    await showHUD(`Herdr: ${(e as Error).message}`);
  }
}

async function toggle() {
  if (!(await running())) {
    await exec("/usr/bin/open", ["-b", BUNDLE_ID]);
    return;
  }
  const front = await getFrontmostApplication().catch(() => null);
  const inFront = front?.bundleId === BUNDLE_ID;
  // Overlays open now; fails when Herdr runs without a window (then just bring it up).
  const overlays: string[] | null = await exec(HERDR_APP, ["status"])
    .then((s) => JSON.parse(s).overlays ?? [])
    .catch(() => null);

  if (!inFront) await exec("/usr/bin/open", ["-b", BUNDLE_ID]);
  if (overlays === null) return;
  const open = overlays.includes(MOD);
  // mod.open toggles: open it unless it is already showing; close it only when
  // Herdr was already in front (otherwise the key just brings the open jump forward).
  if (!open || inFront) {
    try {
      await exec(HERDR_APP, ["do", "mod.open", "--name", MOD]);
    } catch (e) {
      await showHUD(`Herdr: ${(e as Error).message}`);
    }
  }
}

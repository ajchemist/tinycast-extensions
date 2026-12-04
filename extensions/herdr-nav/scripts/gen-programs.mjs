// Extract Herdr's built-in program table (name, icon, tile, match, shells,
// interpreters) from the app binary, merge ~/.config/herdr-app/programs.json,
// and render each program's icon on a tile into assets/programs/<key>.png.
//
// Icon sources, first hit wins:
//   1. agents: LobeHub icons (@lobehub/icons-static-svg), color variant when there is one
//   2. shells: Simple Icons (zsh, bash, fish, nushell) on their brand color → shell-<name>.png
//   3. everything else (omp, nvim, git, …): Herdr's own icons/<key>.svg
//
//   node scripts/gen-programs.mjs [/Applications/Herdr.app]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import * as simpleIcons from "simple-icons";
import { createRequire } from "node:module";
import { dirname } from "node:path";

const LOBE = join(dirname(createRequire(import.meta.url).resolve("@lobehub/icons-static-svg/package.json")), "icons");
// Herdr program key → LobeHub icon name, when it differs.
const LOBE_NAMES = { copilot: "githubcopilot", hermes: "hermesagent", mastracode: "mastra" };
// Color variants that are transparent and readable on light and dark: used as is.
// Others (codex, kiro: a square background; kimi, qoder: black parts) use the
// one-color mark, drawn per theme.
const LOBE_COLOR = new Set(["claude", "gemini", "amp", "antigravity"]);
const lobe = (key, p) => {
  if (!p.run && !LOBE_NAMES[key] && key !== "ollama") return null; // agents only
  const n = LOBE_NAMES[key] ?? key;
  const color = join(LOBE, `${n}-color.svg`), mono = join(LOBE, `${n}.svg`);
  if (LOBE_COLOR.has(key) && existsSync(color)) return { svg: readFileSync(color, "utf8"), color: true };
  if (existsSync(mono)) return { svg: readFileSync(mono, "utf8"), color: false };
  return null;
};
// Shell process → Simple Icons slug.
const SHELL_ICONS = { zsh: "siZsh", bash: "siGnubash", fish: "siFishshell", nu: "siNushell" };

const app = process.argv[2] ?? "/Applications/Herdr.app";
const home = process.env.HERDR_APP_HOME ?? join(homedir(), ".config/herdr-app");
const root = new URL("..", import.meta.url).pathname;

const lines = execFileSync("strings", [join(app, "Contents/MacOS/Herdr")], { maxBuffer: 1 << 30 })
  .toString()
  .split("\n");

const programs = {};
for (const l of lines) {
  const m = /^\s*"([a-z0-9_.+-]+)": (\{"name":.*\}),?\s*$/.exec(l);
  if (!m || m[1] === "mytool") continue;
  try {
    programs[m[1]] ??= JSON.parse(m[2]);
  } catch {}
}
const list = (key) => {
  const l = lines.find((l) => new RegExp(`^\\s*"${key}": \\[`).test(l) && !l.includes("xonsh\"], "));
  return l ? JSON.parse(l.trim().replace(/^"[a-z]+": /, "").replace(/,$/, "")) : [];
};
let shells = list("shells");
let interpreters = list("interpreters");

// The person's own programs.json, field by field on top.
const userFile = join(home, "programs.json");
if (existsSync(userFile)) {
  const u = JSON.parse(readFileSync(userFile, "utf8"));
  for (const [k, v] of Object.entries(u.programs ?? {})) programs[k] = { ...(programs[k] ?? {}), ...v };
  shells = [...new Set([...shells, ...(u.shells ?? [])])];
  interpreters = [...new Set([...interpreters, ...(u.interpreters ?? [])])];
}
if (!programs.shell || !programs.program) throw new Error("couldn't find Herdr's program table");

// Render: rounded tile + glyph, like Herdr's tiles.
const out = join(root, "assets/programs");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const S = 64, PAD = 4;
const table = {};

// Transparent icons, no tile. One-color marks become two files, drawn dark for
// light themes and white for dark ones (<key>-light.png / <key>-dark.png);
// marks with their own colors stay one file (<key>.png).
const INK = { light: "#1c1d21", dark: "#f4f4f5" };
function glyphSvg(glyph, fg) {
  let g = glyph.replace(/<\?xml[^>]*>/, "").replace(/<title>.*?<\/title>/s, "").replaceAll("currentColor", fg);
  g = g.replace(/<svg\b([^>]*)>/, (_, attrs) => {
    const a = attrs.replace(/\s(width|height|x|y|style|class)="[^"]*"/g, "");
    const fill = /\sfill=/.test(a) ? "" : ` fill="${fg}"`;
    return `<svg${a}${fill} x="${PAD}" y="${PAD}" width="${S - 2 * PAD}" height="${S - 2 * PAD}">`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">${g}</svg>`;
}
const png = (name, svg) => writeFileSync(join(out, `${name}.png`), new Resvg(svg, { fitTo: { mode: "width", value: 128 } }).render().asPng());
// Writes the icon; returns true when it is one-color (light/dark pair).
function render(name, glyph, color) {
  if (color) {
    png(name, glyphSvg(glyph, color));
    return false;
  }
  png(`${name}-light`, glyphSvg(glyph, INK.light));
  png(`${name}-dark`, glyphSvg(glyph, INK.dark));
  return true;
}
const isColored = (svg) => !/currentColor/.test(svg) && !/fill="#fff(fff)?"/i.test(svg);

const sources = {};
const mono = [];
const LETTER = (ch) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="12" y="18" font-size="18" font-family="Helvetica" font-weight="bold" text-anchor="middle" fill="currentColor">${ch}</text></svg>`;
for (const [key, p] of Object.entries(programs)) {
  try {
    const l = lobe(key, p);
    let glyph, src, colored;
    if (l) {
      glyph = l.svg;
      colored = l.color;
      src = "lobehub";
    } else {
      const file = p.icon && join(home, p.icon);
      glyph = file && existsSync(file) ? readFileSync(file, "utf8") : null;
      // Herdr: tint=true is a one-color glyph; otherwise it carries its own colors
      // (some one-color marks are drawn in white: treat those as one-color too).
      colored = glyph ? !p.tint && isColored(glyph) : false;
      if (glyph && !colored && !/currentColor/.test(glyph)) glyph = glyph.replace(/fill="#fff(fff)?"/gi, 'fill="currentColor"');
      glyph ??= LETTER((p.name ?? key)[0].toUpperCase());
      src = file && existsSync(file) ? "herdr" : "letter";
    }
    if (render(key, glyph, colored ? "currentColor" : null)) mono.push(key);
    table[key] = { name: p.name ?? key, match: p.match ?? [] };
    sources[key] = src;
  } catch (e) {
    console.warn(`skip ${key}: ${e.message}`);
  }
}
// "program" (anything unlisted): macOS's own Unix executable icon (black, green "exec"),
// taken from the system so it matches Finder.
try {
  const big = join(out, "program-1024.png");
  execFileSync("osascript", ["-l", "JavaScript", join(root, "scripts/file-icon.js"), "/bin/ls", big]);
  execFileSync("sips", ["-Z", "128", big, "--out", join(out, "program.png")], { stdio: "ignore" });
  rmSync(big);
  for (const v of ["light", "dark"]) rmSync(join(out, `program-${v}.png`), { force: true });
  mono.splice(mono.indexOf("program"), 1);
  sources.program = "macos";
} catch (e) {
  console.warn(`program: kept Herdr's icon (${e.message})`);
}

// Shells: Simple Icons marks in their brand color.
const shellIcons = [];
for (const [sh, id] of Object.entries(SHELL_ICONS)) {
  const icon = simpleIcons[id];
  if (!icon) continue;
  render(`shell-${sh}`, icon.svg, `#${icon.hex}`);
  shellIcons.push(sh);
}
console.log("lobehub:", Object.keys(sources).filter((k) => sources[k] === "lobehub").join(" "));
console.log("one-color:", mono.length, "shells:", shellIcons.join(" "));
writeFileSync(
  join(root, "src/programs.json"),
  JSON.stringify({ programs: table, shells, interpreters, shellIcons, mono }, null, 1) + "\n",
);
console.log(`${Object.keys(table).length} programs, ${shells.length} shells, ${interpreters.length} interpreters`);

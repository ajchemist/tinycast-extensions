import {
  Action,
  ActionPanel,
  closeMainWindow,
  Color,
  Icon,
  Image,
  List,
  LocalStorage,
  PopToRootType,
  showToast,
  Toast,
  Keyboard,
} from "@raycast/api";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { useCallback, useEffect, useMemo, useState } from "react";
import TABLE from "./programs.json";

const HERDR_APP = join(homedir(), ".local/bin/herdr-app");
const HC = join(homedir(), ".local/bin/hc");
const HERDR_BUNDLE_ID = "dev.herdr.app";
const RECENT_KEY = "recent-panes";
const RECENT_MAX = 6;
const LOCAL = "This computer";

// ---- herdr data -----------------------------------------------------------
//
// herdr-app ls      structure and order (machine/space/tab/pane), agent status
// herdr-app status  what Herdr shows right now
// hc get <t>        the terminal's real folder (foreground.cwd) and title. `hc ls`'s
//                   cwd is where the shell started, so it goes stale after a `cd`.

type Status = "blocked" | "done" | "working" | "idle" | null;
type LsTerminal = { terminal: string; pane: string; status: Status; app: string | null; name: string | null };
type LsTab = { id: string; name: string; active: boolean; terminals: LsTerminal[] };
type LsSpace = {
  id: string;
  name: string;
  folder: string | null;
  machine: string | null;
  active: boolean;
  tabs: LsTab[];
};
type HcGet = { cwd?: string; title?: string; foreground?: { cwd?: string; name?: string; argv?: string[] } | null };

// ---- programs: the same table and rules Herdr uses (scripts/gen-programs.mjs) ----

const PROGRAMS: Record<string, { name: string; match: string[] }> = TABLE.programs;
const SHELLS = new Set<string>(TABLE.shells);
const INTERPRETERS = new Set<string>(TABLE.interpreters);
const MATCH = new Map<string, string>();
for (const [k, p] of Object.entries(PROGRAMS)) for (const m of p.match) MATCH.set(m, k);
const baseName = (s: string) => s.replace(/^-/, "").split("/").pop() ?? s;
function lookup(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = baseName(name).toLowerCase();
  if (PROGRAMS[n] && !(n === "agent" && MATCH.has(n))) return n;
  if (MATCH.has(n)) return MATCH.get(n)!;
  if (SHELLS.has(n)) return "shell";
  return null;
}
// An agent's own report wins; else what runs now (an interpreter shows what it runs).
function programKey(app: string | null, fg: HcGet["foreground"]): string {
  const byApp = lookup(app);
  if (byApp) return byApp;
  const name = fg?.name ?? fg?.argv?.[0];
  if (name && INTERPRETERS.has(baseName(name).toLowerCase())) {
    const target = (fg?.argv ?? [])
      .slice(1)
      .find((a) => !a.startsWith("-") && !INTERPRETERS.has(baseName(a).toLowerCase()));
    const k = lookup(target) ?? lookup(target?.replace(/\.(m?js|ts|py)$/, ""));
    if (k) return k;
  }
  return lookup(name) ?? (name ? "program" : "shell");
}
// Shells get their own mark (zsh, bash, fish, nu) and name; Herdr lumps them as "Shell".
const SHELL_ICONS = new Set<string>(TABLE.shellIcons);
function shellName(key: string, fg: HcGet["foreground"]): string | null {
  const n = baseName(fg?.name ?? fg?.argv?.[0] ?? "").toLowerCase();
  return key === "shell" && SHELLS.has(n) ? n : null;
}

type Space = {
  id: string;
  index: number;
  name: string;
  folder: string | null;
  machine: string | null;
  machineLabel: string;
};
type Tab = { id: string; index: number; name: string; named: boolean; paneCount: number; space: Space };
type Pane = {
  id: string;
  index: number;
  terminal: string;
  name: string | null; // pane.rename
  title: string; // what the program set (Claude Code: the session topic)
  program: string | null;
  programKey: string;
  icon: string; // asset name in assets/programs
  status: Status;
  cwd: string | null;
  current: boolean;
  tab: Tab;
  haystack: string;
};
type Group = { tab: Tab; panes: Pane[] };

function exec(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || stdout.trim() || err.message));
      else resolve(stdout);
    });
  });
}

const LOCAL_HOME = homedir();
function short(path: string | null, machine: string | null): string {
  if (!path) return "";
  if (!machine && path.startsWith(LOCAL_HOME)) return "~" + path.slice(LOCAL_HOME.length);
  return path.replace(/^\/(Users|home)\/[^/]+/, "~");
}

async function loadHerdr(): Promise<{ groups: Group[]; machines: (string | null)[]; currentPane: string | null }> {
  const [ls, status] = await Promise.all([
    exec(HERDR_APP, ["ls"]).then(JSON.parse),
    exec(HERDR_APP, ["status"])
      .then(JSON.parse)
      .catch(() => ({})),
  ]);
  const lsSpaces: LsSpace[] = ls.spaces ?? [];
  const addrs = lsSpaces.flatMap((s) => s.tabs.flatMap((t) => t.terminals.map((x) => x.terminal)));
  const got = new Map<string, HcGet>(
    await Promise.all(
      addrs.map(
        async (a) =>
          [
            a,
            await exec(HC, ["get", a, "--json"])
              .then(JSON.parse)
              .catch(() => ({})),
          ] as [string, HcGet],
      ),
    ),
  );
  const currentPane: string | null = status.focused_pane ?? null;

  // Sidebar order: this computer first, then other machines by name; spaces
  // keep Herdr's order within their machine.
  const machines: (string | null)[] = [
    null,
    ...[...new Set(lsSpaces.map((s) => s.machine).filter((m): m is string => !!m))].sort(),
  ];
  const groups: Group[] = [];
  for (const m of machines) {
    lsSpaces
      .filter((s) => (s.machine ?? null) === m)
      .forEach((s, si) => {
        const space: Space = {
          id: s.id,
          index: si + 1,
          name: s.name,
          folder: s.folder || null,
          machine: m,
          machineLabel: m ?? LOCAL,
        };
        s.tabs.forEach((t, ti) => {
          const tab: Tab = {
            id: t.id,
            index: ti + 1,
            name: t.name,
            named: !/^\d+$/.test(t.name),
            paneCount: t.terminals.length,
            space,
          };
          const panes = t.terminals.map((x, pi): Pane => {
            const g = got.get(x.terminal) ?? {};
            const cwd = g.foreground?.cwd ?? g.cwd ?? null;
            const key = programKey(x.app, g.foreground);
            const sh = shellName(key, g.foreground);
            const program = sh ?? PROGRAMS[key]?.name ?? x.app ?? g.foreground?.name ?? null;
            const icon = sh && SHELL_ICONS.has(sh) ? `shell-${sh}` : key;
            const title = (g.title ?? "").trim() || x.name || program || "shell";
            const p: Pane = {
              id: x.pane,
              index: pi + 1,
              terminal: x.terminal,
              name: x.name,
              title,
              program,
              programKey: key,
              icon,
              status: x.status,
              cwd,
              current: x.pane === currentPane,
              tab,
              haystack: "",
            };
            p.haystack = [
              space.machineLabel,
              space.name,
              `tab ${tab.index}`,
              tab.named ? tab.name : "",
              x.name ?? "",
              title,
              program ?? "",
              key,
              x.app ?? "",
              short(cwd, m),
              x.terminal,
              x.pane,
              t.id,
              s.id,
            ]
              .join("\n")
              .toLowerCase();
            return p;
          });
          groups.push({ tab, panes });
        });
      });
  }
  return { groups, machines: machines.filter((m) => groups.some((g) => g.tab.space.machine === m)), currentPane };
}

// Every word must appear somewhere in the pane's fields (machine, space, tab,
// title, program, folder, ids). No fuzzy matching: "mac-studio" means that machine.
function matches(p: Pane, words: string[]) {
  return words.every((w) => p.haystack.includes(w));
}

// ---- recent panes (kept by this extension: Herdr's CLI has no focus history) ----

async function readRecent(): Promise<string[]> {
  try {
    return JSON.parse((await LocalStorage.getItem<string>(RECENT_KEY)) ?? "[]");
  } catch {
    return [];
  }
}
async function pushRecent(paneId: string | null): Promise<string[]> {
  const prev = await readRecent();
  if (!paneId) return prev;
  const next = [paneId, ...prev.filter((id) => id !== paneId)].slice(0, 30);
  await LocalStorage.setItem(RECENT_KEY, JSON.stringify(next));
  return next;
}

// ---- presentation ---------------------------------------------------------

const STATUS_ICON: Record<string, { source: Icon; tintColor: Color }> = {
  blocked: { source: Icon.ExclamationMark, tintColor: Color.Orange },
  done: { source: Icon.CheckCircle, tintColor: Color.Green },
  working: { source: Icon.CircleProgress50, tintColor: Color.Blue },
  idle: { source: Icon.Circle, tintColor: Color.SecondaryText },
};
const STATUS_LABEL: Record<string, string> = { blocked: "needs you", done: "done", working: "working", idle: "idle" };
// Transparent marks; one-color ones come as a pair drawn for light and dark themes.
const MONO = new Set<string>(TABLE.mono);
const programIcon = (p: Pane): Image.ImageLike =>
  MONO.has(p.icon)
    ? { source: { light: `programs/${p.icon}-light.png`, dark: `programs/${p.icon}-dark.png` } }
    : `programs/${p.icon}.png`;
// "herdr-tinycast › 1", "valuemeter › 3 Claude Code"; with the machine where the section doesn't say it.
const where = (p: Pane, withMachine = false) =>
  [
    withMachine ? p.tab.space.machineLabel : null,
    p.tab.space.name,
    p.tab.named ? `${p.tab.index} ${p.tab.name}` : `${p.tab.index}`,
  ]
    .filter(Boolean)
    .join(" › ");

function Detail({ p }: { p: Pane }) {
  const { tab } = p;
  const { space } = tab;
  const m = space.machine;
  const M = List.Item.Detail.Metadata;
  const startsElsewhere = space.folder && space.folder !== p.cwd;
  return (
    <List.Item.Detail
      metadata={
        <M>
          {/* What runs there */}
          <M.Label title="Session" text={p.title} />
          <M.Label title="Program" text={p.program ?? "shell"} icon={programIcon(p)} />
          {p.status ? <M.Label title="Status" text={STATUS_LABEL[p.status]} icon={STATUS_ICON[p.status]} /> : null}
          <M.Label title="Working directory" text={short(p.cwd, m) || "—"} />
          <M.Separator />
          {/* Where it is in Herdr: Machine › Space › Tab › Pane */}
          <M.Label title="Machine" text={space.machineLabel} icon={m ? Icon.HardDrive : Icon.Monitor} />
          <M.Label title="Space" text={`${space.name}  (#${space.index})`} />
          {startsElsewhere ? <M.Label title="New tabs start in" text={short(space.folder, m)} /> : null}
          <M.Label title="Tab" text={tab.named ? `#${tab.index}  ${tab.name}` : `#${tab.index}`} />
          <M.Label
            title="Pane"
            text={[`#${p.index} of ${tab.paneCount}`, p.name, p.current ? "focused now" : null]
              .filter(Boolean)
              .join("  ·  ")}
          />
          <M.Separator />
          {/* For herdr-app / hc commands */}
          <M.Label title="Terminal (hc)" text={p.terminal} />
          <M.Label title="Pane ID" text={p.id} />
          <M.Label title="Tab ID" text={tab.id} />
          <M.Label title="Space ID" text={space.id} />
        </M>
      }
    />
  );
}

async function goTo(p: Pane) {
  await closeMainWindow({ popToRootType: PopToRootType.Immediate });
  try {
    await exec(HERDR_APP, ["do", "tab.select", "--id", p.tab.id]);
    await exec(HERDR_APP, ["do", "pane.focus", "--pane", p.id]);
    await exec("/usr/bin/open", ["-b", HERDR_BUNDLE_ID]);
    await pushRecent(p.id);
  } catch (e) {
    await showToast({ style: Toast.Style.Failure, title: "Herdr", message: String((e as Error).message) });
  }
}

function PaneItem(props: { p: Pane; section: string; reload: () => void; detail: boolean; toggleDetail: () => void }) {
  const { p, section, reload, detail, toggleDetail } = props;
  const m = p.tab.space.machine;
  return (
    <List.Item
      id={`${section}:${p.id}`}
      icon={programIcon(p)}
      title={p.title}
      subtitle={where(p, section === "recent")}
      accessories={[
        ...(p.current ? [{ tag: { value: "now", color: Color.Green } }] : []),
        ...(!detail ? [{ text: short(p.cwd, m) }] : []),
        // idle is the quiet default: only show states worth a glance.
        ...(p.status && p.status !== "idle" ? [{ icon: STATUS_ICON[p.status], tooltip: STATUS_LABEL[p.status] }] : []),
        { text: p.terminal.replace(/^.*\//, "") },
      ]}
      detail={<Detail p={p} />}
      actions={
        <ActionPanel>
          <Action title="Go to Pane" icon={Icon.ArrowRight} onAction={() => goTo(p)} />
          <Action
            title={detail ? "Hide Details" : "Show Details"}
            icon={Icon.Sidebar}
            shortcut={{ modifiers: ["cmd"], key: "d" }}
            onAction={toggleDetail}
          />
          <Action
            title="Refresh"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={reload}
          />
          {p.cwd ? (
            <Action.CopyToClipboard title="Copy Folder" content={p.cwd} shortcut={Keyboard.Shortcut.Common.Copy} />
          ) : null}
          <Action.CopyToClipboard
            title="Copy Terminal Address"
            content={p.terminal}
            shortcut={{ modifiers: ["cmd", "shift"], key: "t" }}
          />
          <Action.CopyToClipboard title="Copy Pane ID" content={p.id} />
          <Action.CopyToClipboard title="Copy Tab ID" content={p.tab.id} />
        </ActionPanel>
      }
    />
  );
}

export default function Command() {
  const [data, setData] = useState<{ groups: Group[]; machines: (string | null)[] }>();
  const [recent, setRecent] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState("");
  const [machineFilter, setMachineFilter] = useState("all");
  const [detail, setDetail] = useState(true);

  const load = useCallback(async () => {
    try {
      const { groups, machines, currentPane } = await loadHerdr();
      setData({ groups, machines });
      // The pane Herdr shows now is the most recent one we can know about.
      setRecent(await pushRecent(currentPane));
      setError(undefined);
    } catch (e) {
      setError(String((e as Error).message));
      setData({ groups: [], machines: [] });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const inMachine = (p: Pane) => machineFilter === "all" || (p.tab.space.machine ?? "") === machineFilter;
  // One section per machine, panes in Herdr's space/tab/pane order.
  const sections = useMemo(() => {
    const out: { label: string; panes: Pane[] }[] = [];
    for (const g of data?.groups ?? []) {
      const panes = g.panes.filter((p) => inMachine(p) && matches(p, words));
      if (!panes.length) continue;
      const label = g.tab.space.machineLabel;
      if (out.at(-1)?.label !== label) out.push({ label, panes: [] });
      out.at(-1)!.panes.push(...panes);
    }
    return out;
  }, [data, machineFilter, search]);
  const byId = useMemo(() => new Map((data?.groups ?? []).flatMap((g) => g.panes).map((p) => [p.id, p])), [data]);
  const recentPanes = recent
    .map((id) => byId.get(id))
    .filter((p): p is Pane => !!p && inMachine(p))
    .slice(0, RECENT_MAX);

  if (error) {
    return (
      <List>
        <List.EmptyView
          icon={Icon.Warning}
          title="Herdr window not reachable"
          description={`${error}\nIs Herdr running?`}
          actions={
            <ActionPanel>
              <Action title="Open Herdr" onAction={() => exec("/usr/bin/open", ["-b", HERDR_BUNDLE_ID])} />
              <Action title="Retry" icon={Icon.ArrowClockwise} onAction={load} />
            </ActionPanel>
          }
        />
      </List>
    );
  }

  const item = (p: Pane, section: string) => (
    <PaneItem
      key={`${section}:${p.id}`}
      p={p}
      section={section}
      reload={load}
      detail={detail}
      toggleDetail={() => setDetail((v) => !v)}
    />
  );

  return (
    <List
      isLoading={!data}
      filtering={false}
      isShowingDetail={detail}
      searchBarPlaceholder="machine, space, title, folder, t35…"
      onSearchTextChange={setSearch}
      searchBarAccessory={
        <List.Dropdown tooltip="Machine" value={machineFilter} onChange={setMachineFilter}>
          <List.Dropdown.Item title="All machines" value="all" icon={Icon.Globe} />
          {(data?.machines ?? []).map((m) => (
            <List.Dropdown.Item
              key={m ?? LOCAL}
              title={m ?? LOCAL}
              value={m ?? ""}
              icon={m ? Icon.HardDrive : Icon.Monitor}
            />
          ))}
        </List.Dropdown>
      }
    >
      {!words.length && recentPanes.length ? (
        <List.Section title="Recent">{recentPanes.map((p) => item(p, "recent"))}</List.Section>
      ) : null}
      {sections.map((sec) => (
        <List.Section key={sec.label} title={sec.label} subtitle={`${sec.panes.length}`}>
          {sec.panes.map((p) => item(p, "all"))}
        </List.Section>
      ))}
      <List.EmptyView
        icon={Icon.MagnifyingGlass}
        title="No pane matches"
        description="Every word must match a machine, space, tab, title, folder or id."
      />
    </List>
  );
}

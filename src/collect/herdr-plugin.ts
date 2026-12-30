import { parse, type TomlTable } from "smol-toml";
import { label, labelList } from "../lib/label";
import type { Finding } from "../types";

/**
 * herdr plugin manifests, read for the commands herdr runs without being asked.
 *
 * Which command runs when follows https://herdr.dev/docs/plugins: `[[build]]`
 * runs during `herdr plugin install`, `[[startup]]` at every later server start
 * and never during the install itself, `[[events]]` whenever the named event
 * fires. Actions, panes and link handlers run only when the user invokes one,
 * so they are not findings.
 *
 * The manifest goes through a real TOML parser because the same `[[build]]` can
 * be spelled as an inline array or behind a quoted key. A pattern that missed a
 * spelling would report install-time code as absent.
 */

/**
 * Real manifests run to about 10 KB. The Worker has 10 ms of CPU for the whole
 * request, so an oversized one is reported as unread instead of parsed.
 */
const MAX_MANIFEST_CHARS = 64 * 1024;
const MAX_QUOTED_COMMANDS = 4;
const MAX_COMMAND_CHARS = 160;

export const HERDR_MANIFEST = "herdr plugin manifest";

interface Declared {
  argv: string[];
  /** The event an `[[events]]` entry listens for. */
  on?: string;
}

/**
 * Null when the manifest cannot be read as one, which the caller has to report:
 * an empty list would say the plugin runs nothing.
 */
export function analyseHerdrPlugin(path: string, source: string): Finding[] | null {
  if (source.length > MAX_MANIFEST_CHARS) return null;
  let manifest: TomlTable;
  try {
    manifest = parse(source);
  } catch {
    return null;
  }

  const build = declared(manifest, "build");
  const startup = declared(manifest, "startup");
  const events = declared(manifest, "events");
  if (!build || !startup || !events) return null;

  const name = label(path);
  const cite = (section: string, entries: Declared[]) => {
    const lines = commandLines(source, section, entries);
    return lines.length > 0 ? `${name}:${lines.slice(0, 3).join(",")}` : name;
  };

  // Any entry can name its own platforms, so no statement says that a command
  // runs on every machine.
  const findings: Finding[] = [];
  if (build.length > 0) {
    findings.push({
      check: "install-path",
      severity: "warning",
      concern: "install-path:herdr-build",
      statement: `${name} declares ${build.length} build command${build.length === 1 ? "" : "s"}. Installing the plugin with herdr runs every build command meant for your platform, as your user, before the plugin is registered. ${quoteNote(build)}`,
      evidence: cite("build", build),
      method: "file",
      quote: quote(build),
    });
  }
  if (startup.length > 0) {
    findings.push({
      check: "agent-config",
      severity: "warning",
      concern: "agent-config:herdr-hooks",
      statement: `${name} declares ${startup.length} startup command${startup.length === 1 ? "" : "s"}. Once the plugin is installed, herdr runs every startup command meant for your platform each time its server starts, without the user invoking anything by name. ${quoteNote(startup)}`,
      evidence: cite("startup", startup),
      method: "file",
      quote: quote(startup),
    });
  }
  if (events.length > 0) {
    const names = [...new Set(events.map((e) => e.on!))].sort();
    findings.push({
      check: "agent-config",
      severity: "warning",
      concern: "agent-config:herdr-hooks",
      statement: `${name} declares ${events.length} event hook${events.length === 1 ? "" : "s"}, on ${labelList(names)}. Once the plugin is installed, herdr runs every event hook meant for your platform when its event fires, without the user invoking anything by name. ${quoteNote(events)}`,
      evidence: cite("events", events),
      method: "file",
      quote: quote(events),
    });
  }
  return findings;
}

/**
 * Shares the presence finding's concern id, so an unread manifest raises that
 * one concern to a warning instead of counting as a second one. It has to
 * raise it: the install-time commands of a manifest nobody read are unknown,
 * and a clean verdict would present them as absent.
 */
export function unreadHerdrManifests(paths: string[]): Finding[] {
  if (paths.length === 0) return [];
  return [
    {
      check: "agent-config",
      severity: "warning",
      concern: `agent-config:${HERDR_MANIFEST}`,
      statement: `This analysis could not read ${paths.length} herdr plugin manifest${paths.length === 1 ? "" : "s"}, so the commands ${paths.length === 1 ? "it runs" : "they run"} when the plugin is installed are not known.`,
      evidence: labelList(paths, 3),
      method: "tree",
    },
  ];
}

/** Null when the section is present in a shape herdr would not accept either. */
function declared(manifest: TomlTable, section: "build" | "startup" | "events"): Declared[] | null {
  const raw = manifest[section];
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;

  const entries: Declared[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || Array.isArray(item) || item instanceof Date) return null;
    const { command, on } = item;
    if (!Array.isArray(command) || command.length === 0) return null;
    if (!command.every((arg): arg is string => typeof arg === "string")) return null;
    if (section !== "events") entries.push({ argv: command });
    else if (typeof on === "string") entries.push({ argv: command, on });
    else return null;
  }
  return entries;
}

/**
 * The line declaring each entry's command, or none unless every entry has one.
 *
 * The parser gives no positions, and a citation to the wrong line is worse than
 * one to the whole file. So a line counts only when it spells out the parsed
 * command itself: a manifest can hold look-alike lines inside a string.
 */
function commandLines(source: string, section: string, entries: Declared[]): number[] {
  const wanted = entries.map(
    ({ argv }) => `command = [${argv.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  );
  const lines: number[] = [];
  let inside = false;
  for (const [i, line] of source.split("\n").entries()) {
    // One quantifier up to the bracket: the line is target text, and patterns
    // that overlap here backtrack for seconds on a long run of spaces.
    const header = /^\s*\[\[?([^\]]*)\]/.exec(line);
    if (header) inside = header[1]!.trim() === section;
    const next = wanted[lines.length];
    if (inside && next !== undefined && line.trim().startsWith(next)) lines.push(i + 1);
  }
  return lines.length === wanted.length ? lines : [];
}

function quoteNote(entries: Declared[]): string {
  if (entries.length === 1) return "The command is quoted.";
  return entries.length > MAX_QUOTED_COMMANDS
    ? `The first ${MAX_QUOTED_COMMANDS} are quoted.`
    : "The commands are quoted.";
}

function quote(entries: Declared[]): string {
  return entries
    .slice(0, MAX_QUOTED_COMMANDS)
    .map(({ argv, on }) => {
      // herdr passes argv straight to the program, so an argument holding
      // spaces is quoted: `sh -c "a b"` and `sh -c a b` run different things.
      const command = argv.map((arg) => (/^[^\s"'\\]+$/.test(arg) ? arg : JSON.stringify(arg)));
      return truncate(`${on === undefined ? "" : `${on}: `}${command.join(" ")}`);
    })
    .join("; ");
}

function truncate(s: string): string {
  return s.length <= MAX_COMMAND_CHARS ? s : `${s.slice(0, MAX_COMMAND_CHARS - 1)}…`;
}

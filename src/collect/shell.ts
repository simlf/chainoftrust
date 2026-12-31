/**
 * Static reading of a POSIX install script.
 *
 * The validation report's sharpest result was that keyword presence is a weak
 * signal and reachability is a strong one. Four targets, four different
 * flavours of "the mechanism exists but does not run":
 *
 *   uv       verification present, silently no-ops when sha256sum is absent
 *   aider    checksum variables declared but never assigned, branch is dead
 *   Ollama   release publishes sha256sum.txt, installer never names it
 *   puppeteer a dependency exposes a hash check the call site never passes
 *
 * So this module answers three separate questions, and the caller is expected
 * to keep them separate in the verdict:
 *
 *   Is there verification code at all?
 *   Are the values it compares ever actually produced?
 *   Can it fall through without failing?
 *
 * It reads text. It never runs anything.
 *
 * That text is the target's own, up to 256 KB of it, so nothing here may read
 * the rest of a line, a command or the file again from each place it could
 * start: that is quadratic, and minutes of CPU on a script written for it.
 */

export interface Line {
  n: number;
  text: string;
}

export type VerificationState =
  | "absent"
  | "unreachable"
  | "can-skip-silently"
  | "enforced";

export interface ShellAnalysis {
  lineCount: number;
  sudo: Line[];
  pipeToShell: Line[];
  /** Every line that invokes a fetch tool, wherever its response goes. */
  downloads: Line[];
  /**
   * Fetches whose response becomes a file, an archive being extracted, or
   * input to a shell: the artefact a checksum would have to cover.
   */
  payloadDownloads: Line[];
  /** Fetches whose response is only captured or parsed, e.g. a release tag lookup. */
  metadataReads: Line[];
  /** Installs handed to a package manager that checks registry integrity itself. */
  delegatedInstalls: { line: Line; manager: string }[];
  verification: {
    state: VerificationState;
    /** Lines that invoke a hashing or signature tool. */
    tooling: Line[];
    /** Variables a verification site reads but nothing ever assigns. */
    unassignedVars: string[];
    /** Lines that let the script continue without verifying. */
    skipPaths: Line[];
    /** Lines where a mismatch stops the script. */
    abortSites: Line[];
  };
  executesDownload: Line[];
  residency: Line[];
  agentConfigWrites: Line[];
  envVars: string[];
  outboundHosts: string[];
}

const HASH_TOOLS =
  /\b(sha256sum|sha512sum|shasum|md5sum|openssl\s+dgst|certutil\s+-hashfile|Get-FileHash|gpg\s+--verify|minisign|cosign\s+verify|b3sum)\b/;

const CHECKSUM_WORD = /(checksum|sha256|sha512|sha-256|digest|signature|sigstore|attestation)/i;

const SKIP_PHRASE =
  /(no\s+checksums?\s+to\s+verify|skipping\s+(the\s+)?(checksum|verification|signature)|unable\s+to\s+verify|cannot\s+verify|verification\s+skipped|without\s+verif)/i;

// Any invocation of a fetch tool counts. Requiring an output flag missed the
// two commonest real shapes: `curl ... | tar -x` writes nothing to a named
// file, and a `-o` flag has no word boundary before the dash.
const DOWNLOAD = /\b(curl|wget|Invoke-WebRequest|iwr|irm|aria2c)\b/g;

const PIPED_TOOL = /\b(curl|wget|iwr|irm)\b/;
const INTO_SHELL = /\|\s*(sudo\s+)?(ba|z|k|d)?sh\b/;
const INTO_IEX = /\|\s*iex\b/;

const RESIDENCY =
  /\b(systemctl\s+(enable|start|restart)|launchctl\s+(load|bootstrap)|LaunchAgents|LaunchDaemons|SMAppService|nohup|brew\s+services\s+start|sc\.exe\s+create|New-Service|crontab\s+-|@reboot)\b/;

const AGENT_CONFIG =
  /(\.claude(\/|\b)|\.codex(\/|\b)|\.cursor(\/|\b)|\.mcp\.json|mcp_settings\.json|claude_desktop_config\.json|CLAUDE\.md|AGENTS\.md|\/hooks\/|hooks\.json|\/skills\/|SKILL\.md|\.claude-plugin)/;

const ENV_READ = /\$\{?([A-Z][A-Z0-9_]{2,})\}?|\benv:([A-Z][A-Z0-9_]{2,})/g;
const URL_HOST = /https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

// Shell builtins and loop variables that are not "the installer reads your
// environment" in any interesting sense.
const BORING_ENV = new Set([
  "PATH", "HOME", "PWD", "OLDPWD", "SHELL", "USER", "LOGNAME", "TMPDIR", "TMP",
  "LANG", "LC_ALL", "TERM", "IFS", "PS1", "PS2", "UID", "EUID", "OSTYPE",
  "HOSTTYPE", "MACHTYPE", "BASH_SOURCE", "FUNCNAME", "LINENO", "RANDOM",
  "SECONDS", "PPID", "SHLVL", "COLUMNS", "LINES", "PATHEXT",
]);

export function analyseShell(source: string): ShellAnalysis {
  const lines: Line[] = source
    .split("\n")
    .map((text, i) => ({ n: i + 1, text }));

  const code = lines.filter((l) => !/^\s*#/.test(l.text));
  const assigned = collectAssignments(code);

  const tooling = code.filter((l) => HASH_TOOLS.test(l.text));
  const skipPaths = code.filter((l) => SKIP_PHRASE.test(l.text));

  // Variables the verification code reads, restricted to names that look like
  // they carry a checksum. A name never assigned anywhere means the comparison
  // can only ever take the else branch - aider's exact defect.
  const unassignedVars = new Set<string>();
  for (const line of code) {
    if (!CHECKSUM_WORD.test(line.text)) continue;
    for (const name of referencedVars(line.text)) {
      if (!CHECKSUM_WORD.test(name)) continue;
      if (!assigned.has(name)) unassignedVars.add(name);
    }
  }

  const abortSites = findAbortSites(code);
  const commands = logicalCommands(dropPrintedHeredocs(code));
  const fetches = classifyFetches(commands, code);
  const mentionsChecksum = code.some((l) => CHECKSUM_WORD.test(l.text));

  let state: VerificationState;
  if (!mentionsChecksum && tooling.length === 0) {
    state = "absent";
  } else if (unassignedVars.size > 0) {
    state = "unreachable";
  } else if (skipPaths.length > 0 || (tooling.length > 0 && abortSites.length === 0)) {
    state = "can-skip-silently";
  } else if (tooling.length > 0) {
    state = "enforced";
  } else {
    // The word appears but no hashing tool is ever invoked: a comment, a
    // variable name, or a message. Not verification.
    state = "absent";
  }

  return {
    lineCount: lines.length,
    sudo: code.filter((l) => /\bsudo\b|\$SUDO\b|\bdoas\b|\bRunAs\b/.test(l.text)),
    pipeToShell: code.filter((l) => pipesToShell(l.text)),
    downloads: fetches.downloads,
    payloadDownloads: fetches.payload,
    metadataReads: fetches.metadata,
    delegatedInstalls: fetches.delegated,
    verification: {
      state,
      tooling,
      unassignedVars: [...unassignedVars].sort(),
      skipPaths,
      abortSites,
    },
    executesDownload: findExecutionOfDownload(code),
    residency: code.filter((l) => RESIDENCY.test(l.text)),
    agentConfigWrites: code.filter((l) => AGENT_CONFIG.test(l.text)),
    envVars: collectEnvVars(code),
    outboundHosts: collectHosts(commands),
  };
}

function pipesToShell(text: string): boolean {
  const tool = PIPED_TOOL.exec(text);
  return INTO_IEX.test(text) || (tool !== null && INTO_SHELL.test(text.slice(tool.index)));
}

function collectAssignments(code: Line[]): Set<string> {
  const names = new Set<string>();
  for (const { text } of code) {
    // VAR=..., and local, export, readonly or declare VAR=..., whose name
    // follows a space as well.
    for (const m of text.matchAll(/(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=/g)) names.add(m[1]!);
    // read -r VAR, for VAR in ... The name is optional so that flags leading to
    // none are stepped over whole, not tried again from a "read" among them.
    for (const m of text.matchAll(
      /\b(?:read(?:\s+-\w+)*|for)(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/g,
    )) {
      if (m[1]) names.add(m[1]);
    }
    // PowerShell: $var = ...
    for (const m of text.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*=[^=]/g)) {
      names.add(m[1]!);
    }
  }
  return names;
}

function referencedVars(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) out.push(m[1]!);
  return out;
}

/** A comparison that leads to exit / return 1 / err / die within a few lines. */
function findAbortSites(code: Line[]): Line[] {
  const out: Line[] = [];
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!;
    const comparesHash =
      CHECKSUM_WORD.test(line.text) && /!=|-ne\b|-not\b|\bne\b/.test(line.text);
    if (!comparesHash) continue;
    for (let j = i; j < Math.min(i + 6, code.length); j++) {
      if (/\b(exit\s+[1-9]|return\s+[1-9]|err\b|die\b|throw\b|Write-Error|abort\b)/.test(code[j]!.text)) {
        out.push(line);
        break;
      }
    }
  }
  return out;
}

/**
 * Does the script run what it just downloaded? Distinguished from merely
 * placing it on PATH, which is what a clean installer does.
 */
function findExecutionOfDownload(code: Line[]): Line[] {
  return code.filter((l) => {
    const t = l.text;
    if (/\bchmod\s+\+x\b/.test(t)) return false;
    if (/ExecStart=/.test(t)) return true;
    if (/\b(bash|sh|zsh)\s+["']?\$\{?(TMP|TEMP|_?file|_?archive|_?dl|download)/i.test(t)) return true;
    // A freshly installed binary invoked by path, e.g. "$INSTALL_DIR/tool"
    // daemon restart. The closing quote sits between the path and the verb.
    // The lookahead runs once per word, from where the word begins.
    if (
      /(?<![^\s"'])(?=[^\s"']*\$\{?(_?install_?dir|bindir|prefix|target_?dir))[^\s"']*\/[A-Za-z0-9_.-]+["']?\s+(serve|start|restart|daemon|init|install|update|--version)\b/i.test(
        t,
      )
    ) {
      return true;
    }
    if (/\bopen\s+-a\b/.test(t)) return true;
    return false;
  });
}

function collectEnvVars(code: Line[]): string[] {
  const seen = new Set<string>();
  for (const { text } of code) {
    for (const m of text.matchAll(ENV_READ)) {
      const name = m[1] ?? m[2];
      if (name && !BORING_ENV.has(name)) seen.add(name);
    }
  }
  return [...seen].sort();
}

/**
 * A URL a script only prints (a help line, an error message's "install it from
 * https://...") is not a host the script contacts. Only URLs outside message
 * commands count.
 */
function collectHosts(commands: Command[]): string[] {
  const seen = new Set<string>();
  for (const cmd of commands) {
    for (const m of cmd.text.matchAll(URL_HOST)) {
      const sc = scanOf(cmd);
      if (sc.comment[m.index!] || commandAt(sc, sc.seg[m.index!]!).message) continue;
      seen.add(m[1]!.toLowerCase());
    }
  }
  return [...seen].sort();
}

// The second calibration question after "is there a fetch": what happens to
// what it fetched. A release-tag lookup whose JSON is parsed for one field
// is not an artefact anyone could checksum; a tarball written to disk, piped
// into tar, or fed to a shell is. And an install handed to a package manager
// is verified by that manager against the registry's integrity hash, so the
// script itself invoking no hashing tool is not a gap.

/** Commands whose arguments are text shown to a person, not something run. */
const MESSAGE_COMMAND =
  /^(echo|printf|print|say|status|fail|die|err|error|warn|warning|info|log|abort|fatal|msg|note|usage|Write-Host|Write-Output|Write-Error|Write-Warning|(log|print|msg|warn|err|info|say)_[A-Za-z0-9_]+)$/;

/** What a fetched payload is handed to when it is run, extracted, or written. */
const CONSUMES_PAYLOAD =
  /^(sh|bash|zsh|dash|ksh|fish|eval|source|\.|iex|Invoke-Expression|python3?|node|perl|ruby|tar|bsdtar|unzip|gunzip|gzip|bunzip2|xz|unxz|zstd|7z|install|dpkg|rpm|tee)$/;

/** Commands that only read what is piped to them, as text to search or reshape. */
const PARSES_TEXT =
  /^(jq|yq|grep|egrep|fgrep|rg|sed|awk|gawk|mawk|cut|head|tail|tr|sort|uniq|wc|read|ConvertFrom-Json|Select-String|Select-Object|findstr)$/;

/** Interpreter flags that make the interpreter parse its stdin, not run it. */
const PARSES_STDIN = /^\s+(-c|-e|-p|--eval|--print)\b/;

/** Words that check a tool exists rather than run it: `command -v curl`. For `endsWith`. */
const PROBES_TOOL = /(?<=\b(command\s+-v|which|type|hash|require|find_tool|need_cmd|check_cmd|has_cmd|require_cmd|require_command|has_command)\s+["']?)/y;

/** The variable a `$(...)` is captured into: `tag=$(curl ...)`. For `endsWith`. */
const CAPTURED_INTO = /(?<=(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=["']?)/y;

/** Reads back from the end only, where `$` would try the pattern at every character. */
function endsWith(lookbehind: RegExp, text: string): RegExpExecArray | null {
  lookbehind.lastIndex = text.length;
  return lookbehind.exec(text);
}

/**
 * Package managers that check every package they fetch against integrity data
 * published by the registry (npm/yarn/pnpm/bun's sha512 `integrity`, pip and
 * uv's index hashes, cargo's index checksum, go's sumdb, brew's bottle sha256).
 * Each pattern matches the arguments from the first non-flag one.
 */
const PACKAGE_MANAGERS: Record<string, RegExp> = {
  npm: /^(install|i|add|ci|update)\b/,
  pnpm: /^(install|i|add|update)\b/,
  yarn: /^(install|add|global\s+add)\b/,
  bun: /^(install|i|add)\b/,
  pip: /^install\b/,
  pip3: /^install\b/,
  pipx: /^install\b/,
  uv: /^(tool\s+install|pip\s+install|add)\b/,
  cargo: /^install\b/,
  brew: /^(install|reinstall|upgrade)\b/,
  go: /^install\b/,
};

const NAMES_MANAGER = new RegExp(
  `\\b(?:${[...Object.keys(PACKAGE_MANAGERS), "python", "python3"].join("|")})\\b`,
  "g",
);

/** An argument that names an artefact directly, bypassing the registry's hash. */
const UNREGISTERED_ARTEFACT =
  /https?:\/\/|\bgit\+|\bgit(@|:\/\/)|\bssh:\/\/|\b(github|gitlab|bitbucket|gist|file):|\.(tgz|tar\.gz|whl|zip)\b/;

/** npm-family managers read a bare `owner/repo` argument as a GitHub repository. */
const HOSTED_SHORTHAND = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#\S*)?$/;
const NPM_FAMILY = /^(npm|pnpm|yarn|bun)$/;

/** Package-manager flags whose next word is a value (a directory, a URL), not a package. */
const TAKES_VALUE =
  /^(--prefix|--cwd|-C|--dir|--registry|--cache|--userconfig|--globalconfig|--global-folder|--target|-t|-w|--workspace|--filter|-F)$/;

/** Install flags known to take no value, so the word after one can be a package. */
const BOOLEAN_FLAG =
  /^(-g|--global|-D|--save-dev|-E|--save-exact|-S|--save|-O|--save-optional|--no-save|-f|--force|--legacy-peer-deps|--ignore-scripts|--locked|--user)$/;

/** The words of a command line, with redirections and their targets dropped. */
function argWords(args: string): string[] {
  return args
    .replace(/(?<!\d)\d*>{1,2}&?\s*\S+/g, " ")
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/** The words of a package-manager command line that can name a package. */
function positionalArgs(args: string): string[] {
  const words = argWords(args);
  const out: string[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (TAKES_VALUE.test(w)) k++;
    else if (!w.startsWith("-")) out.push(w);
  }
  return out;
}

/**
 * Whether an npm-family install names a bare `owner/repo`. A word right after
 * a flag not known to be boolean is taken as that flag's value, not a package.
 */
function namesHostedShorthand(args: string): boolean {
  const words = argWords(args);
  return words.some((w, k) => {
    const prev = words[k - 1] ?? "";
    const afterValueFlag = prev.startsWith("-") && !prev.includes("=") && !BOOLEAN_FLAG.test(prev);
    return !afterValueFlag && !w.startsWith("-") && !/^(\.{1,2}\/|\/|~)/.test(w) && HOSTED_SHORTHAND.test(w);
  });
}

interface Command {
  text: string;
  lines: Line[];
  scan?: Scan;
}

interface CommandName {
  word: string;
  /** Where the name ends in the text. */
  end: number;
  /** Whether its arguments are text shown to a person. */
  message: boolean;
}

type FetchKind = "payload" | "metadata";

interface Scan {
  text: string;
  /** Start index of the simple command each character belongs to. */
  seg: Int32Array;
  /** Where the simple command starting at an index ends, or 0 where none starts. */
  ends: Int32Array;
  /** Nesting depth of command substitutions and subshells at each character. */
  depth: Int32Array;
  /** How many line breaks precede each character. */
  row: Int32Array;
  /** Whether each character sits inside a process substitution, `<(...)`. */
  proc: Uint8Array;
  /** Whether each character is part of a trailing `# comment`. */
  comment: Uint8Array;
  /** What `commandAt` and `pipelineKind` answered, by the index they were asked about. */
  names: Map<number, CommandName>;
  pipelines: Map<number, FetchKind | "none">;
}

function scanOf(cmd: Command): Scan {
  return (cmd.scan ??= scanCommand(cmd.text));
}

/** Join backslash- and pipe-continued lines into the command they form. */
function logicalCommands(code: Line[]): Command[] {
  const out: Command[] = [];
  let cur: Command | null = null;
  for (const line of code) {
    if (cur) {
      cur.text += "\n" + line.text;
      cur.lines.push(line);
    } else {
      cur = { text: line.text, lines: [line] };
    }
    if (!/(\\|\||&&)\s*$/.test(line.text)) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Remove the bodies of heredocs that only print text (`cat <<EOF` to the
 * terminal, a usage block). A heredoc piped or redirected somewhere is
 * content the script writes or runs, and stays.
 */
function dropPrintedHeredocs(code: Line[]): Line[] {
  const out: Line[] = [];
  let terminator: string | null = null;
  for (const line of code) {
    if (terminator !== null) {
      if (line.text.replace(/^\t+/, "").trimEnd() === terminator) terminator = null;
      continue;
    }
    out.push(line);
    const m = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line.text);
    if (!m) continue;
    const sc = scanCommand(line.text);
    const { word, message } = commandAt(sc, sc.seg[m.index]!);
    const after = line.text.slice(m.index + m[0].length);
    const redirected = /(^|[^0-9&<])>{1,2}\s*(?!&)/.test(line.text.slice(0, m.index) + after);
    const toTerminal = word === "cat" && !after.includes("|") && !redirected;
    if (toTerminal || message) terminator = m[2]!;
  }
  return out;
}

/** Index every character of a command with the simple command it belongs to. */
function scanCommand(t: string): Scan {
  interface Frame {
    start: number;
    quote: "" | "'" | '"';
    tick: boolean;
    /** Inside a process substitution, at whatever depth. */
    proc: boolean;
  }
  const stack: Frame[] = [{ start: 0, quote: "", tick: false, proc: false }];
  const seg = new Int32Array(t.length);
  // One past the text as well: a command can start where the text ends.
  const ends = new Int32Array(t.length + 1);
  const depth = new Int32Array(t.length);
  const row = new Int32Array(t.length);
  const proc = new Uint8Array(t.length);
  const comment = new Uint8Array(t.length);
  let inComment = false;
  let breaks = 0;
  const mark = (i: number) => {
    const top = stack[stack.length - 1]!;
    seg[i] = top.start;
    depth[i] = stack.length - 1;
    row[i] = breaks;
    proc[i] = top.proc ? 1 : 0;
    comment[i] = inComment ? 1 : 0;
    if (t[i] === "\n") breaks++;
  };
  const push = (start: number, tick: boolean, substitutes: boolean) => {
    const inherited = stack[stack.length - 1]!.proc;
    stack.push({ start, quote: "", tick, proc: inherited || substitutes });
  };
  const pop = (i: number) => {
    ends[stack.pop()!.start] = i + 1;
  };
  // The separator closes the command before it and belongs to the next one.
  const separate = (i: number) => {
    const top = stack[stack.length - 1]!;
    ends[top.start] = i;
    top.start = seg[i] = i + 1;
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (inComment && c === "\n") inComment = false;
    mark(i);
    if (inComment) continue;
    const top = stack[stack.length - 1]!;
    if (top.quote === "'") {
      if (c === "'") top.quote = "";
      continue;
    }
    if (c === "\\") {
      if (i + 1 < t.length) mark(++i);
      continue;
    }
    if (c === "$" && t[i + 1] === "(") {
      push(i + 2, false, false);
      mark(++i);
      continue;
    }
    if (c === "`") {
      if (top.tick && stack.length > 1) pop(i);
      else push(i + 1, true, false);
      continue;
    }
    if (top.quote === '"') {
      if (c === '"') top.quote = "";
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(t[i - 1]!))) {
      inComment = true;
      comment[i] = 1;
    } else if (c === "'" || c === '"') {
      top.quote = c;
    } else if (c === "(") {
      push(i + 1, false, t[i - 1] === "<");
    } else if (c === ")") {
      if (stack.length > 1) pop(i);
      else separate(i);
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      separate(i);
    }
  }
  for (const frame of stack) ends[frame.start] = t.length;
  const names = new Map<number, CommandName>();
  const pipelines = new Map<number, FetchKind | "none">();
  return { text: t, seg, ends, depth, row, proc, comment, names, pipelines };
}

/** Where the simple command starting at `start` ends. */
function segmentEnd(sc: Scan, start: number): number {
  return sc.ends[start] || start;
}

/**
 * The command name of the simple command starting at `start`, past `sudo`
 * and its options, control keywords and leading assignments, reduced to its
 * basename (`/bin/bash` is `bash`).
 */
function commandAt(sc: Scan, start: number): CommandName {
  let name = sc.names.get(start);
  if (!name) {
    const { word, end } = readCommandName(sc, start);
    name = { word, end, message: MESSAGE_COMMAND.test(word) };
    sc.names.set(start, name);
  }
  return name;
}

function readCommandName(sc: Scan, start: number): { word: string; end: number } {
  const t = sc.text;
  const begins = /[^\s\\]/g;
  begins.lastIndex = start;
  const first = begins.exec(t);
  if (!first) return { word: "", end: t.length };
  // The name can sit on the line after a pipe, which scans as a command of its
  // own, so the limit is the end of the command its first word belongs to.
  const command = t.slice(0, segmentEnd(sc, sc.seg[first.index]!));
  const re = /[\s\\]*("[^"]*"|'[^']*'|[^\s;|&()]+)/y;
  re.lastIndex = start;
  let wrapped = false;
  let skipNext = false;
  for (let m = re.exec(command); m; m = re.exec(command)) {
    const tok = m[1]!;
    const bare = tok.replace(/^["']|["']$/g, "");
    const name = bare.replace(/^.*\/(?=[^/])/, "");
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (/^(sudo|doas|env|exec|nohup)$/.test(name) || /^\$\{?SUDO\}?$/.test(bare)) {
      wrapped = true;
      continue;
    }
    if (wrapped && bare.startsWith("-")) {
      skipNext = /^-[ugCprtTUD]$/.test(bare);
      continue;
    }
    if (
      /^(!|\{|then|do|else|elif|if|while|until|time)$/.test(bare) ||
      /^[A-Za-z_][A-Za-z0-9_]*=[^"'`$]*$/.test(tok)
    ) {
      continue;
    }
    return { word: name, end: re.lastIndex };
  }
  return { word: "", end: t.length };
}

function lineAt(cmd: Command, index: number): Line {
  return cmd.lines[scanOf(cmd).row[index] ?? cmd.lines.length - 1]!;
}

/** What the rest of the script says about a name, read once for all of them. */
interface Variables {
  /** Names the script hands to eval, `sh -c` or a shell's input. */
  evaluated: Set<string>;
  /** The start of the first value assigned to each name. */
  values: Map<string, string>;
}

function readVariables(allText: string): Variables {
  const evaluated = new Set<string>();
  let running = false;
  for (const m of allText.matchAll(
    /\n|\beval\b|\b(?:ba|z|da|k)?sh\s+-c\s+|\$\{?(?=([A-Za-z_][A-Za-z0-9_]*))/g,
  )) {
    if (m[1]) {
      if (running) evaluated.add(m[1]);
    } else {
      running = m[0] !== "\n";
    }
  }
  for (const m of allText.matchAll(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["']?\s*\|\s*(?:sudo\s+)?(?:\$\{?SUDO\}?\s+)?(?:ba|z|da|k)?sh\b/g,
  )) {
    evaluated.add(m[1]!);
  }

  const values = new Map<string, string>();
  for (const m of allText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\+?=(?=\(?\s*["']?([^\n)]{0,80}))/g)) {
    if (!values.has(m[1]!)) values.set(m[1]!, m[2]!);
  }
  return { evaluated, values };
}

/**
 * Reads the arguments of a command, or nothing once the script has had its text
 * read this many times over.
 *
 * Arguments cover each other only where commands nest, so an installer spends
 * about one pass. A script nesting them thousands deep would have every level
 * read again; past the limit its commands are taken for payloads, so that
 * nesting never hides one.
 */
const MAX_ARGUMENT_PASSES = 4;
type ReadArgs = (t: string, from: number, to: number) => string | null;

function argumentReader(allText: string): ReadArgs {
  let left = MAX_ARGUMENT_PASSES * allText.length;
  return (t, from, to) => {
    left -= Math.max(0, to - from);
    return left < 0 ? null : t.slice(from, to);
  };
}

function classifyFetches(commands: Command[], code: Line[]) {
  const downloads = new Map<number, Line>();
  const payload = new Map<number, Line>();
  const metadata = new Map<number, Line>();
  const delegated = new Map<number, { line: Line; manager: string }>();
  const allText = code.map((l) => l.text).join("\n");
  const variables = readVariables(allText);
  const readArgs = argumentReader(allText);

  for (const cmd of commands) {
    const t = cmd.text;

    for (const m of t.matchAll(DOWNLOAD)) {
      const sc = scanOf(cmd);
      const i = m.index!;
      const line = lineAt(cmd, i);
      if (payload.has(line.n)) continue;
      const start = sc.seg[i]!;
      if (sc.comment[i] || commandAt(sc, start).message) continue;
      if (endsWith(PROBES_TOOL, t.slice(start, i)) || /^\s+(-V|--version)\b/.test(t.slice(i + m[1]!.length))) continue;
      downloads.set(line.n, line);
      const kind = fetchKind(sc, i, m[1]!, variables, readArgs);
      (kind === "payload" ? payload : metadata).set(line.n, line);
    }

    // In text order, because the last manager named on a line is the one kept.
    const named = new Set(Array.from(t.matchAll(NAMES_MANAGER), (m) => scanOf(cmd).seg[m.index!]!));
    for (const start of [...named].sort((a, b) => a - b)) {
      const sc = scanOf(cmd);
      if (sc.comment[start]) continue;
      const pm = packageManagerInstall(sc, start, variables, readArgs);
      if (!pm) continue;
      const line = lineAt(cmd, start);
      if (pm === "unregistered") {
        payload.set(line.n, line);
        downloads.set(line.n, line);
      } else {
        delegated.set(line.n, { line, manager: pm });
      }
    }
  }

  // A line that both reads metadata and fetches a payload is a payload line.
  for (const n of payload.keys()) metadata.delete(n);
  const byLine = <T>(m: Map<number, T>) => [...m.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  return {
    downloads: byLine(downloads),
    payload: byLine(payload),
    metadata: byLine(metadata),
    delegated: byLine(delegated),
  };
}

function fetchKind(
  sc: Scan,
  i: number,
  tool: string,
  variables: Variables,
  readArgs: ReadArgs,
): FetchKind {
  const t = sc.text;
  const start = sc.seg[i]!;
  const end = segmentEnd(sc, start);

  if (sc.proc[i]) return "payload"; // bash <(curl ...), source <(curl ...)
  const args = readArgs(t, i + tool.length, end);
  if (args === null || writesFile(tool, args)) return "payload";

  const piped = pipelineKind(sc, end, readArgs);
  if (piped === "payload") return "payload";

  if ((sc.depth[i] ?? 0) > 0) {
    // Captured by $(...). Run directly by its outer command, or captured into
    // a variable the script later evaluates, it is still a payload.
    const open = start - 2;
    const outerStart = sc.seg[open] ?? 0;
    const captured = endsWith(CAPTURED_INTO, t.slice(outerStart, open));
    if (captured) return variables.evaluated.has(captured[1]!) ? "payload" : "metadata";
    if (CONSUMES_PAYLOAD.test(commandAt(sc, outerStart).word)) return "payload";
    return pipelineKind(sc, segmentEnd(sc, outerStart), readArgs) === "payload" ? "payload" : "metadata";
  }
  return piped === "metadata" ? "metadata" : "payload";
}

/**
 * What the pipeline after the command ending at `end` does with its input.
 * One consumer that runs, extracts or writes what it receives makes it a
 * payload. Only a pipeline made entirely of parsers (jq, grep, node -e) reads
 * metadata; any other consumer is presumed to keep what it was given.
 */
function pipelineKind(sc: Scan, end: number, readArgs: ReadArgs): FetchKind | "none" {
  const t = sc.text;
  const passed: number[] = [];
  let kind: FetchKind | "none" = "none";
  for (let k = end; kind !== "payload" && t[k] === "|" && t[k + 1] !== "|"; ) {
    const known = sc.pipelines.get(k);
    if (known) {
      kind = known;
      break;
    }
    passed.push(k);
    const { word, end: wordEnd } = commandAt(sc, k + 1);
    const segEnd = segmentEnd(sc, k + 1);
    const parses = /^(python3?|node|perl|ruby)$/.test(word) && PARSES_STDIN.test(t.slice(wordEnd));
    const args = readArgs(t, wordEnd, segEnd);
    const keeps =
      args === null || redirectsToFile(args) || (!parses && (CONSUMES_PAYLOAD.test(word) || !PARSES_TEXT.test(word)));
    kind = keeps ? "payload" : "metadata";
    k = segEnd;
  }
  for (const k of passed) sc.pipelines.set(k, kind);
  return kind;
}

function redirectsToFile(args: string): boolean {
  return /(^|[^0-9&>])>{1,2}\s*(?!&|\/dev\/null)[^\s]/.test(args) || /(^|\s)of=/.test(args);
}

function writesFile(tool: string, args: string): boolean {
  if (redirectsToFile(args)) return true;
  switch (tool) {
    case "curl":
      return /(^|\s)(-[A-Za-z]*[oO]|--output|--remote-name|--output-dir)(?=[\s="'$]|$)/.test(args);
    case "wget":
      return !/(^|\s)(-[A-Za-z]*O\s*-|--output-document=?\s*-)(\s|$)/.test(args);
    case "aria2c":
      return true;
    default:
      return /-OutFile\b/i.test(args);
  }
}

/**
 * The package manager a simple command installs through, "unregistered" when
 * it installs a URL or archive directly (no registry hash applies), or null.
 */
function packageManagerInstall(
  sc: Scan,
  start: number,
  variables: Variables,
  readArgs: ReadArgs,
): string | "unregistered" | null {
  const { word, end } = commandAt(sc, start);
  if (!Object.hasOwn(PACKAGE_MANAGERS, word) && !/^python3?$/.test(word)) return null;
  const rest = readArgs(sc.text, end, segmentEnd(sc, start));
  if (rest === null) return "unregistered";
  let manager = word;
  let args = rest;
  const viaModule = /^\s+-m\s+(pip)\b/.exec(rest);
  if (/^python3?$/.test(word) && viaModule) {
    manager = "pip";
    args = rest.slice(viaModule[0].length);
  }
  const verbs = PACKAGE_MANAGERS[manager];
  if (!verbs) return null;

  let verb = positionalArgs(args).join(" ");
  // `npm "${install_args[@]}"`: the verb lives in the array's assignment.
  const expanded = /^["']?\$\{?([A-Za-z_][A-Za-z0-9_]*)(\[@\])?\}?/.exec(verb);
  if (expanded) {
    const value = variables.values.get(expanded[1]!);
    if (value === undefined) return null;
    verb = value;
  }
  if (!verbs.test(verb)) return null;
  if (UNREGISTERED_ARTEFACT.test(args)) return "unregistered";
  if (NPM_FAMILY.test(manager) && namesHostedShorthand(args)) return "unregistered";
  return manager;
}

/** Env var names that look like they carry a credential. */
export function credentialShaped(names: string[]): string[] {
  return names.filter((n) =>
    /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|AUTH|PRIVATE_?KEY|ACCESS_?KEY|SESSION)/.test(n),
  );
}

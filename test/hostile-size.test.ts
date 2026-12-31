import { afterEach, describe, expect, it, vi } from "vitest";
import { analyseHookManifest } from "../src/collect/agent-config";
import { analyseShell } from "../src/collect/shell";
import { censusSurface } from "../src/collect/surface";
import { Fetcher } from "../src/lib/fetcher";
import { fetchNpm } from "../src/lib/registry";
import type { Finding, Report } from "../src/types";
import { renderEvidence } from "../src/verdict/writeup";

/**
 * A repository chooses the text these patterns read, and the Worker has 10 ms of
 * CPU: a file built to make one of them start over took seconds to minutes, so
 * its report was an error page.
 *
 * Every file here is as large as the fetcher lets through and ends or begins
 * with something real to report, so neither skipping it nor giving up on it
 * passes. The limits are far above what a run takes and far below what a
 * pattern that starts over needs.
 */
const FILE_LIMIT = 256 * 1024;
const MANIFEST_MS = 250;
const SCRIPT_MS = 1500;

/** `unit` repeated up to the file limit, a "#" in it standing for the count so far. */
function full(unit: string, before = "", after = ""): string {
  const room = FILE_LIMIT - before.length - after.length;
  if (!unit.includes("#")) return before + unit.repeat(Math.floor(room / unit.length)) + after;
  let body = "";
  for (let i = 0; body.length + unit.length + 6 < room; i++) body += unit.replace("#", String(i));
  return before + body + after;
}

function timed<T>(limitMs: number, run: () => T): T {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(limitMs);
  return result;
}

afterEach(() => vi.unstubAllGlobals());

describe("a hook or settings manifest built to be slow", () => {
  const FLAG = '"_legacy_unaudited_shim": true';

  it.each([
    ["an allow list opened again and again", full('"allow":[', `{${FLAG},`)],
    ["a grant made of wildcards", full("*", `{${FLAG},"allow":["Bash(`, '"]}')],
    ["a grant made of escaped quotes", full('\\"', `{${FLAG},"allow":["`, "]}")],
    ["a field name repeating the word it looks for", full("unaudited", '{"', `":1,${FLAG}}`)],
  ])("is read in time: %s", (_, source) => {
    const findings = timed(MANIFEST_MS, () => analyseHookManifest(".claude/settings.json", source));
    expect(findings.map((f) => f.quote)).toEqual([FLAG]);
  });

  it("does not stall the summary with the grant it quotes", () => {
    const source = full("<system", '{"allow":["Bash(* ', ')"]}');
    const findings = analyseHookManifest(".claude/settings.json", source);
    expect(findings.map((f) => f.concern)).toEqual(["agent-config:permission-grant"]);
    const evidence = timed(MANIFEST_MS, () => renderEvidence(reportOf(findings), "n0nce"));
    expect(evidence).toContain("Bash(* <system<system");
  });
});

describe("an install script built to be slow", () => {
  it.each([
    ["fetches that might be piped to a shell", "curl |", ""],
    ["a run of spaces that might precede an assignment", " ", "x"],
    ["flags that might lead to a variable", "read -", ""],
    ["a path that might be run", "$prefix/a", ""],
    ["parentheses never closed", "(", ""],
    ["fetches nested in each other", "$(curl ", ""],
    ["one fetch continued over every line", "curl \\\n", ""],
    ["fetches captured in one variable", "a=$(curl);", ""],
    ["fetches captured in a variable each", "a#=$(curl);", ""],
    ["fetches in one long pipeline", "|jq $(curl)", ""],
    ["fetches that are only looked for", "type curl ", ""],
    ["package managers taking their arguments from a variable each", "npm $a#\n", ""],
    ["package managers nested in each other", "npm i $(", ""],
    ["digits that might be a redirection", "1", "npm i "],
    ["assignments that might precede a command", "A=npm \\ \n", ""],
    ["addresses after a run of assignments", "http://real.example ", "A=1 ".repeat(FILE_LIMIT / 8)],
  ])("is read in time: %s", (_, unit, before) => {
    const download = "curl -fsSL https://real.example/tool.tgz -o tool.tgz";
    const a = timed(SCRIPT_MS, () => analyseShell(full(unit, before, `\n\n${download}`)));
    expect(a.payloadDownloads.at(-1)).toEqual({ n: a.lineCount, text: download });
    expect(a.outboundHosts).toEqual(["real.example"]);
  });

  // Every plain object has these members, so looking one up as a package manager
  // found something and threw.
  it.each(["constructor", "toString"])("is read when it runs a command called %s", (word) => {
    const a = analyseShell(`${word} x\nnpm install y`);
    expect(a.delegatedInstalls.map((d) => d.manager)).toEqual(["npm"]);
  });
});

it("reads a listing in time when its paths repeat a build directory", () => {
  const deep = { path: `${"dist/".repeat(800)}x`, size: 1024 * 1024 };
  const bundle = { path: "dist/app.js", size: 1024 * 1024 };
  const { findings } = timed(SCRIPT_MS, () => censusSurface([...Array(1700).fill(deep), bundle], false));
  const bundles = findings.filter((f) => f.concern === "unauditable-surface:generated-bundle");
  expect(bundles.map((f) => f.evidence)).toEqual(["dist/app.js"]);
});

it("reads a registry entry in time when its repository field repeats the host", async () => {
  const doc = {
    name: "p",
    "dist-tags": { latest: "1.0.0" },
    versions: { "1.0.0": { version: "1.0.0", repository: { url: full("github.com:") } } },
    repository: { url: "git+https://github.com/o/r.git" },
  };
  vi.stubGlobal("fetch", async () => Response.json(doc));
  const start = performance.now();
  const info = await fetchNpm(new Fetcher({ budget: 1, maxBytesPerFile: FILE_LIMIT }), "p");
  expect(performance.now() - start).toBeLessThan(SCRIPT_MS);
  expect(info!.repositoryUrl).toBe("o/r");
});

function reportOf(findings: Finding[]): Report {
  return {
    target: { cacheKey: "k", host: "github", owner: "o", name: "r", requestedRef: "", sha: "abc", defaultBranch: "main" },
    verdict: "warnings",
    findings,
    notChecked: [],
    proseExcerpts: [],
  } as unknown as Report;
}

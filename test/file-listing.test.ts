import { afterEach, describe, expect, it, vi } from "vitest";
import { collect } from "../src/collect/index";
import { Fetcher } from "../src/lib/fetcher";
import { cacheKeyFor } from "../src/lib/target";
import type { Evidence, Report, TreeEntry } from "../src/types";
import { elevationSchematic } from "../src/ui/elevation";

/**
 * Reports said "No agent configuration files are present", "Every one of the 0
 * files in the repository is readable text" and "No install script is
 * committed", all graded clean, when GitHub had refused the file listing or cut
 * it short. A visitor was shown an absence nobody had established. A refused
 * release lookup did the same, as "This repository publishes no GitHub release".
 */

const API = "https://api.github.com/repos/o/r";
const TREE = `${API}/git/trees/abc123?recursive=1`;

// Read from a listing GitHub truncated: these are its real paths and sizes, and
// neither an agent configuration file nor an install script came before the cut.
const TEXT_FILES: TreeEntry[] = [
  { path: ".clang-format", size: 34 },
  { path: "CONTRIBUTING.md", size: 638 },
  { path: "README.md", size: 2255 },
  { path: "clang/README.md", size: 1135 },
];
const BINARY: TreeEntry = { path: "clang/test/C/C23/Inputs/bits.bin", size: 10 };

// GitHub's replies to a spent rate limit, a rejected token and a missing release.
const rateLimited = () =>
  Response.json(
    { message: "API rate limit exceeded for 203.0.113.7." },
    { status: 403, headers: { "x-ratelimit-remaining": "0" } },
  );
const badCredentials = () => Response.json({ message: "Bad credentials" }, { status: 401 });
const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });
const INSTALLER = `#!/bin/sh
set -eu
curl -fsSL -o /tmp/tool.tar.gz "https://github.com/o/r/releases/latest/download/tool.tar.gz"
tar -xzf /tmp/tool.tar.gz -C "$HOME/.local/bin"
`;

const listing = (entries: TreeEntry[], truncated: boolean) => () =>
  Response.json({ tree: entries.map((e) => ({ ...e, type: "blob" })), truncated });
const refused = () => Response.json({ message: "API rate limit exceeded" }, { status: 403 });
const published = () =>
  Response.json({
    tag_name: "v23.1.8",
    assets: [{ name: "project-23.1.8.src.tar.xz.sig", size: 438 }],
  });

async function collectWith(
  treeResponse: () => Response,
  releaseResponse: () => Response = published,
): Promise<Evidence> {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === TREE) return treeResponse();
    if (url === `${API}/releases/latest`) return releaseResponse();
    if (url.endsWith("/install.sh")) return new Response(INSTALLER);
    return new Response("", { status: 404 });
  });

  const now = new Date().toISOString();
  return collect(new Fetcher({ budget: 34, maxBytesPerFile: 256 * 1024 }), {
    target: {
      cacheKey: cacheKeyFor("o", "r", "abc123"),
      host: "github",
      owner: "o",
      name: "r",
      requestedRef: "",
      sha: "abc123",
      defaultBranch: "main",
    },
    meta: {
      fullName: "o/r",
      description: null,
      isFork: false,
      parentFullName: null,
      parentArchived: null,
      archived: false,
      stars: 1,
      openIssues: 0,
      pushedAt: now,
      createdAt: now,
      homepage: null,
      license: "MIT",
    },
  });
}

describe("what a report says about releases", () => {
  // The note was only ever written beside an installer, so the tree has one.
  const withInstaller = listing([...TEXT_FILES, { path: "install.sh", size: INSTALLER.length }], false);
  const releaseNotes = (evidence: Evidence) =>
    evidence.notChecked.filter((note) => /GitHub release|releases could not be read/.test(note));
  const schematic = (evidence: Evidence) => elevationSchematic(evidence as unknown as Report);

  it.each([
    ["rate-limited", rateLimited],
    ["refused", badCredentials],
  ])("says they could not be read when the lookup is %s", async (_, response) => {
    const evidence = await collectWith(withInstaller, response);
    expect(releaseNotes(evidence)).toEqual([expect.stringContaining("releases could not be read")]);
    expect(schematic(evidence)).toContain("release not checked");
  });

  it("says there is none when GitHub answers that there is none", async () => {
    const evidence = await collectWith(withInstaller, notFound);
    expect(releaseNotes(evidence)).toEqual([expect.stringContaining("publishes no GitHub release")]);
    expect(schematic(evidence)).toContain("release not checked");
  });
});

const LISTING_CHECKS = ["agent-config", "unauditable-surface", "install-path"];
const fromListing = (evidence: Evidence) =>
  evidence.findings
    .filter((f) => LISTING_CHECKS.includes(f.check))
    .map((f) => `${f.severity} ${f.concern}`);

afterEach(() => vi.unstubAllGlobals());

describe("what a report says about files it could not list", () => {
  it.each([
    ["refused", refused, "file listing could not be read"],
    ["truncated", listing(TEXT_FILES, true), "truncated the file listing for this repository after 4 files"],
  ])("states no absence as a finding when the listing is %s", async (_, response, limit) => {
    const evidence = await collectWith(response);
    expect(fromListing(evidence)).toEqual([]);

    const gaps = evidence.notChecked.join("\n");
    expect(gaps).toContain(limit);
    expect(gaps).toMatch(/project-23\.1\.8\.src\.tar\.xz\.sig.*install script that uses them is not known/);
  });

  it("reports the binaries a truncated listing names, without speaking for the rest", async () => {
    const evidence = await collectWith(listing([...TEXT_FILES, BINARY], true));
    const census = evidence.findings.find((f) => f.concern === "unauditable-surface:census")!;
    expect(census.severity).toBe("note");
    expect(census.statement).toMatch(/^1 of the 5 files GitHub listed/);
  });

  it("still states the absences a full listing establishes", async () => {
    expect(fromListing(await collectWith(listing(TEXT_FILES, false)))).toEqual([
      "clean agent-config:auto-discovery",
      "clean unauditable-surface:census",
      "clean install-path:verification",
    ]);
  });
});

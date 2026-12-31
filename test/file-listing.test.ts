import { afterEach, describe, expect, it, vi } from "vitest";
import { collect } from "../src/collect/index";
import { Fetcher } from "../src/lib/fetcher";
import { cacheKeyFor } from "../src/lib/target";
import type { Evidence, TreeEntry } from "../src/types";

/**
 * Reports said "No agent configuration files are present", "Every one of the 0
 * files in the repository is readable text" and "No install script is
 * committed", all graded clean, when GitHub had refused the file listing or cut
 * it short. A visitor was shown an absence nobody had established.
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

const listing = (entries: TreeEntry[], truncated: boolean) => () =>
  Response.json({ tree: entries.map((e) => ({ ...e, type: "blob" })), truncated });
const refused = () => Response.json({ message: "API rate limit exceeded" }, { status: 403 });

async function collectWith(treeResponse: () => Response): Promise<Evidence> {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === TREE) return treeResponse();
    if (url === `${API}/releases/latest`) {
      return Response.json({
        tag_name: "v23.1.8",
        assets: [{ name: "project-23.1.8.src.tar.xz.sig", size: 438 }],
      });
    }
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

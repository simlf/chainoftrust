// @ts-nocheck: the project typechecks against workers-types only, which has no
// declarations for the node:child_process and node:http this test needs.
// Intent: the chainoftrust-gate Action (actions/gate) fails below a threshold
// or when the target is unanalysed, and makes only free GET reads (the
// llms.txt posture: no submission scripting).
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let server: Server;
let base = "";
const requests: { method: string; url: string }[] = [];

// Bodies mirror handleVerdictLookup's JSON shape in src/index.ts.
const verdictBody = (verdict: string, outdated: string | null = null) => ({
  verdict,
  findings: verdict === "clean" ? [] : [{ check: "install-path", severity: "high" }],
  outdated,
});

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const u = req.url ?? "";
    if (u.includes("/clean/")) return send(200, verdictBody("clean"));
    if (u.includes("/warn/")) return send(200, verdictBody("warnings"));
    if (u.includes("/bad/")) return send(200, verdictBody("do-not-install"));
    if (u.includes("/old/")) return send(200, verdictBody("clean", "expired"));
    if (u.includes("/broken/")) return send(500, { error: "boom" });
    return send(404, { error: "not_analysed" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => server.close());

function run(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const out = join(dir, "out");
  // Async spawn: the stub server shares this event loop.
  return new Promise<{ code: number | null; text: string; outputs: string }>((resolve) => {
    {
      const p = spawn("bash", ["actions/gate/gate.sh"], {
        env: { PATH: process.env.PATH ?? "", COT_API_BASE: base, GITHUB_OUTPUT: out, ...env },
      });
      let text = "";
      p.stdout.on("data", (d) => (text += d));
      p.stderr.on("data", (d) => (text += d));
      p.on("close", (code) => {
        let outputs = "";
        try {
          outputs = readFileSync(out, "utf8");
        } catch {}
        resolve({ code, text, outputs });
      });
    }
  });
}

describe("chainoftrust-gate action", () => {
  it("passes a clean repository", async () => {
    const r = await run({ COT_TARGET: "clean/pkg" });
    expect(r.code).toBe(0);
    expect(r.outputs).toContain("verdict=clean");
  });

  it("fails do-not-install", async () => {
    expect((await run({ COT_TARGET: "bad/pkg" })).code).toBe(1);
  });

  it("passes warnings by default and fails them with fail-on=warnings", async () => {
    expect((await run({ COT_TARGET: "warn/pkg" })).code).toBe(0);
    expect((await run({ COT_TARGET: "warn/pkg", COT_FAIL_ON: "warnings" })).code).toBe(1);
  });

  it("fails an unanalysed target, and only warns when allowed", async () => {
    const r = await run({ COT_TARGET: "nobody/known" });
    expect(r.code).toBe(1);
    expect(r.outputs).toContain("verdict=unanalysed");
    const allowed = await run({ COT_TARGET: "nobody/known", COT_ALLOW_UNANALYSED: "true" });
    expect(allowed.code).toBe(0);
    expect(allowed.text).toContain("not a clean result");
  });

  it("flags an outdated report and fails on it only when asked", async () => {
    const r = await run({ COT_TARGET: "old/pkg" });
    expect(r.code).toBe(0);
    expect(r.text).toContain("outdated (expired)");
    expect((await run({ COT_TARGET: "old/pkg", COT_FAIL_ON_OUTDATED: "true" })).code).toBe(1);
  });

  it("fails when the site answers an error, since nothing was cleared", async () => {
    expect((await run({ COT_TARGET: "broken/pkg" })).code).toBe(1);
  });

  it("rejects malformed input before any request", async () => {
    const before = requests.length;
    expect((await run({ COT_TARGET: "not a repo" })).code).toBe(2);
    expect((await run({ COT_TARGET: "clean/pkg", COT_SHA: "zz" })).code).toBe(2);
    expect(requests.length).toBe(before);
  });

  it("only ever issues one GET to the verdict API per run", async () => {
    requests.length = 0;
    await run({ COT_TARGET: "nobody/known" });
    await run({ COT_TARGET: "clean/pkg", COT_SHA: "abc1234", COT_PKG: "npm:x@1.0.0" });
    expect(requests.map((q) => q.method)).toEqual(["GET", "GET"]);
    expect(requests[0]?.url).toBe("/api/v1/verdict/github/nobody/known");
    expect(requests[1]?.url).toBe("/api/v1/verdict/github/clean/pkg/abc1234?pkg=npm%3Ax%401.0.0");
  });
});

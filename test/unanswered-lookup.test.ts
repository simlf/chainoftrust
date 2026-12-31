import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";

/**
 * Source: a reported bug. Public repositories were answered "No public
 * repository" while GitHub was rate-limiting the site, and the same submission
 * passed seconds later. A refused lookup has to say so and offer a retry; only
 * the host's own "there is nothing there" may be reported as an absence.
 *
 * Replies recorded from api.github.com and the registries on 2026-12-31, the
 * caller's address replaced and the repository trimmed to the fields read. The
 * rate-limited one is its search limit, the only one cheap enough to reach.
 */
interface Reply {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

const RATE_LIMITED: Reply = {
  status: 403,
  headers: { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "0", "x-ratelimit-used": "10" },
  body: {
    message:
      "API rate limit exceeded for 203.0.113.7. (But here's the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.)",
    documentation_url:
      "https://docs.github.com/rest/overview/resources-in-the-rest-api#rate-limiting",
  },
};
const BAD_CREDENTIALS: Reply = {
  status: 401,
  body: { message: "Bad credentials", documentation_url: "https://docs.github.com/rest", status: "401" },
};
const NOT_FOUND: Reply = {
  status: 404,
  headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "55" },
  body: { message: "Not Found", status: "404" },
};
const MOVED: Reply = {
  status: 301,
  headers: { location: "https://api.github.com/repositories/15062869" },
  body: { message: "Moved Permanently", url: "https://api.github.com/repositories/15062869" },
};
const UNKNOWN_REF: Reply = {
  status: 422,
  headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "54" },
  body: { message: "No commit found for SHA: no-such-branch", status: "422" },
};
const REPOSITORY: Reply = {
  status: 200,
  body: {
    full_name: "simlf/chainoftrust",
    description: null,
    fork: false,
    archived: false,
    default_branch: "main",
    stargazers_count: 0,
    open_issues_count: 5,
    pushed_at: "2026-12-30T23:14:07Z",
    created_at: "2026-08-09T16:37:04Z",
    homepage: null,
    license: { spdx_id: "MIT" },
  },
};

const REPO_URL = "https://api.github.com/repos/simlf/chainoftrust";

/** A URL with no reply fails the way an unreachable host does: fetch rejects. */
function upstream(replies: Record<string, Reply | undefined>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const reply = replies[String(input)];
      if (!reply) throw new TypeError("fetch failed");
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json; charset=utf-8", ...reply.headers },
      });
    }),
  );
}

/**
 * Only the counters exist here. Any statement on reports throws, so a refused
 * lookup that went on to read or publish one would answer 500, not 503.
 */
function countersOnly() {
  const counters = new Map<string, number>();
  const db = {
    prepare(sql: string) {
      if (!sql.includes("rate_limits")) throw new Error(`unexpected statement: ${sql}`);
      let key = "";
      const stmt = {
        bind(...args: unknown[]) {
          key = String(args[0]);
          return stmt;
        },
        async run() {},
        async first() {
          const count = (counters.get(key) ?? 0) + 1;
          counters.set(key, count);
          return { count };
        },
      };
      return stmt;
    },
  };
  return { db, counters };
}

async function submit(fields: Record<string, string>) {
  const { db, counters } = countersOnly();
  const env: Env = {
    DB: db as never,
    MODEL_BUDGET_CENTS_PER_MONTH: "300",
    MODEL_ID: "claude-haiku-4-5",
    FRESH_ANALYSES_PER_IP_PER_DAY: "5",
    CONTACT_EMAIL: "contact@chainoftrust.dev",
  };
  const res = await worker.fetch(
    new Request("https://chainoftrust.dev/analyse", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: new URLSearchParams(fields),
    }),
    env,
  );
  const html = await res.text();
  const panel = /<div class="errorpanel">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  return { status: res.status, panel, counters: [...counters.keys()] };
}

/** What a browser would send if the visitor pressed the panel's button. */
function resubmission(panel: string): Record<string, string> | null {
  if (!/<form method="post" action="\/analyse">[\s\S]*<button type="submit">/.test(panel)) return null;
  return Object.fromEntries(
    [...panel.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a lookup the host never answered", () => {
  it.each([
    {
      when: "GitHub rate-limits the repository lookup",
      target: "simlf/chainoftrust",
      replies: { [REPO_URL]: RATE_LIMITED },
      says: "GitHub is limiting how many lookups this site can make right now",
    },
    {
      when: "GitHub rate-limits the commit lookup that follows",
      target: "simlf/chainoftrust",
      replies: { [REPO_URL]: REPOSITORY, [`${REPO_URL}/commits/main`]: RATE_LIMITED },
      says: "GitHub is limiting how many lookups this site can make right now",
    },
    {
      when: "GitHub refuses the site's credentials",
      target: "simlf/chainoftrust",
      replies: { [REPO_URL]: BAD_CREDENTIALS },
      says: "GitHub refused this lookup",
    },
    {
      when: "GitHub cannot be reached",
      target: "simlf/chainoftrust",
      replies: {},
      says: "GitHub did not answer this lookup",
    },
    {
      when: "the npm registry cannot be reached",
      target: "npm:rea-agents",
      replies: {},
      says: "The npm registry did not answer this lookup",
    },
    {
      when: "PyPI cannot be reached",
      target: "pypi:uv",
      replies: {},
      says: "PyPI did not answer this lookup",
    },
  ])("says so and offers the same submission again when $when", async ({ target, replies, says }) => {
    upstream(replies);

    const { status, panel, counters } = await submit({ target });

    expect(status).toBe(503);
    expect(panel).toContain(says);
    expect(panel).not.toMatch(/No (public repository|commit found|npm package|pypi package)/);
    expect(resubmission(panel)).toEqual({ target });
    expect(counters, "one submission counted, no analysis slot").toEqual([
      expect.stringMatching(/^resolve:/),
    ]);
  });

  it("keeps a refresh a refresh when it is tried again", async () => {
    // Dropped, the retry would land back on the old report instead of
    // analysing the newer commit the visitor asked for.
    upstream({ [REPO_URL]: RATE_LIMITED });

    const { panel } = await submit({ target: "simlf/chainoftrust", refresh: "1" });

    expect(resubmission(panel)).toEqual({ target: "simlf/chainoftrust", refresh: "1" });
  });
});

describe("a lookup the host answered with nothing there", () => {
  it.each([
    {
      when: "the repository does not exist",
      target: "simlf/chainoftrust",
      replies: { [REPO_URL]: NOT_FOUND },
      says: "No public repository at github.com/simlf/chainoftrust.",
    },
    {
      when: "the repository was renamed",
      target: "facebook/jest",
      replies: { "https://api.github.com/repos/facebook/jest": MOVED },
      says: "If it was renamed or moved, submit its current address.",
    },
    {
      when: "the branch does not exist",
      target: "https://github.com/simlf/chainoftrust/tree/no-such-branch",
      replies: { [REPO_URL]: REPOSITORY, [`${REPO_URL}/commits/no-such-branch`]: UNKNOWN_REF },
      says: "No commit found for ref &quot;no-such-branch&quot;.",
    },
  ])("is reported as missing, with no retry, when $when", async ({ target, replies, says }) => {
    upstream(replies);

    const { status, panel } = await submit({ target });

    expect(status).toBe(404);
    expect(panel).toContain(says);
    expect(resubmission(panel)).toBeNull();
  });
});

# chainoftrust

[![chainoftrust](https://chainoftrust.dev/badge/github/simlf/chainoftrust.svg)](https://chainoftrust.dev/r/github/simlf/chainoftrust)

**Should I let my agent install this?**

Install-time trust reports for agent-facing tooling: CLIs, MCP servers, agent
skills, plugins and `curl | sh` installers. Paste a repository URL and get a
report on what installing it would actually do.

Free, no account required. Verdicts are public.

## What it checks

Not a vulnerability scanner. Where an existing tool is authoritative it is
cited rather than duplicated: OpenSSF Scorecard for maintenance hygiene, Socket
for registry package alerts. The question here is what a piece of software asks
permission to do when you install it.

| Check | Question |
|---|---|
| **Install path** | Does an installer exist, does the release publish checksums or signatures, and **can the verification code actually run**? Package-manifest lifecycle scripts and the build commands of a [herdr](https://herdr.dev) plugin fold in here. |
| **Agent config** | Does the repository ship hooks, skills, MCP registrations or plugin manifests, which plugin commands run without being invoked, and does an installer write into `~/.claude` and friends? |
| **Registry provenance** | For any target that publishes to npm or PyPI (named directly, or declared in the root manifest and pointing back at the repository), does the registry entry bind the published files to the build that produced them, and was it published through trusted publishing? |
| **Blast radius** | Which environment variables and hosts does the install path touch, and are any of them credential-shaped? |
| **Trust root** | How concentrated are publishing rights, and what is the repository's real lineage? |
| **Unauditable surface** | How much of what you would receive cannot be reviewed by reading it? |

Two of these carry the product. **Install-path reachability** is the difference
between "the word checksum appears" and "the verification branch can execute":
the second found four distinct defects across four projects where the first
found none. **Agent-config auto-discovery** fires on file presence alone, before
any install step, which is a mechanism no existing scanner models.

Every finding cites the file, line or API field it came from. On the report
page a cited file links to that path at the analysed commit, and, when the
file was one this analysis read, a collapsed toggle shows the cited code. Every report ends
with what was **not** checked, which is as load-bearing as the findings: it is
the difference between this and a scanner that implies completeness.

## Analysis sandbox

Repository content is untrusted input, and this product exists partly because
merely cloning a repository can register its skills into the harness that
cloned it.

So there is no clone. Files are read one at a time over HTTPS into Worker
memory. A Worker has no shell, no filesystem and no process spawning, which
makes "never execute the target" structural rather than a rule somebody has to
remember. Egress is restricted to five hosts, redirects are not followed, and
there is a fetch budget and a per-file byte cap.

Repository prose does reach the model, because the validation showed the best
findings live there. It reaches it inside a nonce-fenced block labelled
untrusted, with envelope-imitating text flattened, and a system prompt that
says the block is data. Three independent measures, tested in
`test/verdict.test.ts`.

## Running it

```bash
npm install
npx wrangler d1 create chainoftrust       # paste the id into wrangler.jsonc
npm run db:migrate:local
npm run dev                               # http://localhost:8787
```

Works with no secrets. The written summary at the top of a report runs in one
of three modes, selected by which API key is configured:

| Mode | Selected by | Summary call |
|---|---|---|
| **openrouter** | `OPENROUTER_API_KEY` set (wins when both are) | OpenAI-compatible chat completions, to `OPENROUTER_BASE_URL` (default OpenRouter), with `MODEL_ID` as that host's model id |
| **anthropic** | only `ANTHROPIC_API_KEY` set | Anthropic Messages API, with `MODEL_ID` as the Anthropic model id |
| **none** | neither key set | No call. Deterministic verdict and all findings, no written summary |

Despite the variable name, `OPENROUTER_BASE_URL` accepts any OpenAI-compatible
`/chat/completions` host, not just OpenRouter. Production runs it against
Chutes (`https://llm.chutes.ai/v1`, `MODEL_ID` `deepseek-ai/DeepSeek-V4-Flash-0731-TEE`),
picked for its low per-token cost. Switching providers is that one variable
plus `MODEL_ID`, not a code change.

The **none** row is degraded mode: a supported mode, not an outage. A provider
error or timeout degrades that one report the same way rather than failing it.
Whatever the provider, the model only weighs findings the deterministic
collectors established, and repository prose reaches it only inside the
nonce-fenced untrusted block described above. Summary cost is per fresh
report and model-dependent: an evidence bundle is roughly 1k-5k tokens, so
price it at your chosen model's rate.

```bash
npm test          # the whole suite runs offline, no network
npm run typecheck
```

## Deploying it

Infrastructure as code. `wrangler.jsonc` and `migrations/` are committed, and
there are no dashboard steps.

```bash
npx wrangler d1 create chainoftrust       # one time; paste the id in
npm run db:migrate:remote
npx wrangler secret put OPENROUTER_API_KEY # optional, enables the write-up via OpenRouter
npx wrangler secret put ANTHROPIC_API_KEY # optional, enables the write-up via Anthropic
npx wrangler secret put GITHUB_TOKEN      # optional, raises the API rate limit
npx wrangler secret put RATE_LIMIT_SALT   # optional, salts the stored IP digests
npm run deploy
```

`.github/workflows/deploy.yml` deploys the Worker on a push to `main`, using the
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets of the `production`
environment. That token reaches only this Worker and its routes, with no D1
rights, so CI never applies migrations. Before deploying, the workflow compares
the commits going out with the last successful Deploy run (GitHub API only) and
fails if anything under `migrations/` was added or changed.

### Running a migration

1. From a machine with the owner's wrangler login, and on their word:
   `npx wrangler d1 migrations apply chainoftrust --remote`
2. Run the Deploy workflow manually (Actions, Deploy, Run workflow) with
   `migrations_applied` checked. A plain re-run would fail again, because the
   guard compares against the last successful Deploy and still sees the
   migration. The checkbox is the owner's word that step 1 ran; the guard does
   not read D1's state.

### Cost controls

Read `docs/cloudflare-spend-controls.md` before exposing this publicly. The
summary: **Cloudflare has no hard spend cap.** Budget alerts are informational
and fire a day late. The Workers Free plan is the only configuration with a
real ceiling, because it refuses requests instead of billing for them.

What this repository does instead:

- `limits.cpu_ms` and `limits.subrequests` in `wrangler.jsonc`, both well below
  the platform defaults, as denial-of-wallet guards.
- `MODEL_BUDGET_CENTS_PER_MONTH`, a hard monthly ceiling checked before every
  model call. On reaching it the service **degrades to a deterministic verdict
  without prose** rather than refusing service or spending more.
- Cache by commit SHA. A current report for a commit is never analysed again,
  and a cache hit never costs an analysis. Reading an existing verdict at its
  own address costs nothing at all: those URLs do no upstream work and are not
  rate limited.
- A stored report is recomputed, lazily, on its next submission when it was
  produced by an older version of the checks (`ANALYSER_VERSION` in
  `src/verdict/version.ts`, which also says when to bump it) or is older than
  `REPORT_MAX_AGE_DAYS`. That recomputation is a fresh analysis charged to the
  submitter like any other, and replaces the old row, so the next submission
  is a plain hit again. A submitter with no analyses left, or a recomputation
  that fails, gets the stale report instead. A recomputation that produces no
  written summary keeps the old one when the findings are unchanged. Nothing
  recomputes on a schedule or on a read: a stale report is still readable,
  marked as stale, with a button to resubmit it.
- A repository that has moved to a newer commit still serves its last report by
  default, with a notice and an explicit "analyse the newer commit" action, so
  pasting the same URL twice never re-spends. That action is throttled to at
  most once per hour per repository, so hammering it cannot burn fresh
  analyses. An explicit commit or ref pasted in the URL always bypasses this,
  since that is already the deliberate act.
- 5 fresh analyses per IP per UTC day. An analysis that fails before a report is
  stored gives its slot back, up to a daily refund allowance. Past that a
  failure costs the slot.
- 100 submissions per IP per UTC day. Every submission to the form resolves its
  target at GitHub or a registry before anything else happens, so that is the
  counter that bounds the upstream work one address can drive, whether or not
  the report turns out to be cached. It is never given back.
- A lookup that GitHub or a registry refuses, rate-limits or leaves unanswered
  comes back as a 503 that says so, with a button to try again. It counts as a
  submission and costs no analysis. "No public repository" is only said when
  GitHub itself answered that there is none.

The draft's rule was "cache hits unlimited and exempt". This narrows it rather
than discarding it: the draft was written before the resolution step existed, and
resolving a submission has to reach GitHub or a registry to learn which commit is
being asked about, which is real work done on someone else's behalf. So the free
and unlimited half now lives where it is literally true, on the verdict URLs.

The default budget of 300 cents/month is deliberately below the draft's 30 EUR
envelope. Raise the variable to spend more.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MODEL_BUDGET_CENTS_PER_MONTH` | `300` | Hard ceiling on model spend per UTC month |
| `MODEL_ID` | `claude-haiku-4-5` | Small model for the write-up, in the selected provider's id scheme (OpenRouter: `anthropic/claude-haiku-4.5` and friends) |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Where the OpenAI-compatible call goes; only read in openrouter mode. Pointing it elsewhere is an egress decision |
| `MODEL_RATE_MICRO_CENTS` | | `input,output` token rate in micro-cents for the budget guard. The built-in table only knows Anthropic models and prices anything else at its most expensive rate, so set this when `MODEL_ID` names anything else |
| `FRESH_ANALYSES_PER_IP_PER_DAY` | `5` | A cache hit costs none of these |
| `REPORT_MAX_AGE_DAYS` | `30` | A stored report older than this is recomputed on its next submission, even with the checks unchanged |
| `CONTACT_EMAIL` | | Shown in the footer for corrections |

Secrets: `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`,
`RATE_LIMIT_SALT`. All optional;
absent degrades behaviour rather than breaking it. Without `RATE_LIMIT_SALT`
the rate limiter's IP digests are salted with the UTC day alone, which rotates
them daily but leaves them enumerable by anyone who can read the table.

## CI cost

The test workflow (`ci.yml`) runs on pull requests only, not again on push to
`main`. The deploy workflow debounces merges: its first job waits in the
`main-debounce` environment, and each newer push to `main` cancels the run still
waiting there, so a burst of merges within ten minutes deploys once, for the
last one. A deploy job already running is never cancelled; a newer one queues
behind it. A manual `workflow_dispatch` skips the wait. The environment needs its
10-minute wait timer set once:

```bash
gh api -X PUT repos/<owner>/<repo>/environments/main-debounce -F wait_timer=10
```

## For agents

`GET /llms.txt` is a plain-text summary of everything below, written for a
model reading it directly: the URL shapes, what the verdict tiers mean, and
an explicit section on what is not checked. Point an assistant at it before
asking it to check chainoftrust for a package.

## The API

Verdicts are public and machine-readable, so an agent can read one before
installing something.

```
GET /r/github/:owner/:name            latest report for a repository
GET /r/github/:owner/:name/:sha       report pinned to a commit
GET /api/v1/verdict/github/:owner/:name[/:sha]     same, as JSON
```

A report on an npm or PyPI package carries a `?pkg=npm:name@version` (or
`pypi:`) qualifier on its pinned URL, because one commit can back several
published packages.

Add `?format=json` to any report URL, or send `Accept: application/json` on a
plain report URL. JSON responses are CORS-open and cached for an hour, except
a stale one: a report from older checks or past its maximum age carries
`"outdated": "outdated-checks"` or `"expired"` (null otherwise) and is not
cacheable. Reports
are generated on submission from the site, not on demand from the API, so an
unanalysed target returns 404 rather than triggering work; that 404 body
names the form that starts an analysis and notes that submitting one costs
the operator real money, so an agent should prefer an existing report over
triggering a new one and never script repeated submissions.

### Badge

An embeddable verdict badge, for a README:

```
GET /badge/github/:owner/:name.svg
```

```md
[![chainoftrust](https://chainoftrust.dev/badge/github/OWNER/REPO.svg)](https://chainoftrust.dev/r/github/OWNER/REPO)
```

Drawn deterministically from the same tier data the report page's
chain-of-trust drawing reads (`src/ui/pages.ts`), one D1 read, no client-side
script. A repository with no report yet gets an honest "not analyzed" badge
linking to the intake form instead of the report; fetching the badge never
starts an analysis, so a README embed can be viewed by any number of visitors
at zero cost. Cached an hour once a verdict exists, a minute otherwise, since
the not-analyzed case is the one most likely to change soon.

## Design decisions

**A plain Worker with server-rendered HTML, not SvelteKit.** Two pages, one
form, no client-side state, no hydration. The rendered bundle is one Worker
with no framework runtime, no build step beyond esbuild, and nothing shipped to
the browser except HTML, inline CSS and two self-hosted font families served as
Worker static assets (`public/fonts`): no JavaScript at all, which the CSP
enforces, and zero third-party requests. Given that the product's whole claim
is about what software is allowed to reach, a page that ships zero script and
zero third-party requests is the argument, not just the implementation.

The visual direction is "Containment Blueprint": the site is drawn as an
engineering sheet, the sandbox's guarantees are rendered as design elements,
and each report draws the chain of trust itself, one link per check, broken
where trust fails. Where an installer was found, the report also draws it as
a surveyed elevation, release through daemon, with the severed checksum path
dashed and unchecked stages hatched. Both SVGs are generated deterministically
from the findings, like the verdict.

**A small model, by design and by instruction.** The draft budgets the free
tier as deterministic collectors plus a small model for the write-up, and the
validation measured evidence bundles at 560 to 4,500 tokens. The model never
discovers anything; it weighs and explains findings the collectors already
established. `MODEL_ID` is a variable and the provider behind it is selected by
which key is set, so trading up, down or sideways is a config change, not a
deploy of new code.

**Verdict tiers are arithmetic over distinct concerns.** Not per finding: a
project shipping `install.sh` and `install.ps1` states the same defect twice,
and counting both tipped a mainstream project over the do-not-install line on
nothing but platform coverage. See `src/verdict/score.ts`.

**`do-not-install` is deliberately hard to reach.** All eight targets in the
validation landed on clean or warnings. A tier that fires easily is a tier
nobody believes, and a wrong verdict attached to a named public project is the
failure this product cannot afford.

## Not decided yet

- Pricing and paid tiers.
- The public index and seeded verdicts. The dispute policy now exists (served
  at `/disputes`, source `src/ui/disputes.ts`), which was the gate; the index
  itself is not built. See `docs/seed-dataset.md`.

## Licence

MIT. See `LICENSE`.

### CI gate

`actions/gate` is a GitHub Action that reads one verdict from the JSON API
above and fails the job on `do-not-install` (optionally `warnings`) or when the
target is unanalysed. It makes one free GET and never submits an analysis. See
`actions/gate/README.md`.

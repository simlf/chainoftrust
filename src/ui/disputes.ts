import { esc, page } from "./layout";

/**
 * The dispute policy, served at /disputes. It is the gate on publishing any
 * verdict about a third-party repository (see docs/seed-dataset.md). Response
 * times here are commitments made in public: change them in code review, not
 * casually. The tier rule below must stay true of src/verdict/score.ts, which
 * takes findings and nothing else.
 */
export const DISPUTES_PATH = "/disputes";

export function disputesPage(opts: { contact: string }): Response {
  const mail = `<a href="mailto:${esc(opts.contact)}">${esc(opts.contact)}</a>`;
  const body = `
<div class="dwghead">
  <span><a href="/"><b>chainoftrust.dev</b></a> &middot; install-time trust reports</span>
  <span>DISPUTE POLICY</span>
</div>
<h1>Disputing a report</h1>
<p class="lede">If a report about your repository is wrong, tell us. Every finding cites the file and lines or the API field it came from, so a dispute is a question of fact that either of us can check.</p>

<div class="dim-divider">How to contest a finding</div>
<p>Email ${mail}. Include the report URL, the finding you contest, and what you believe is true instead. A link to the file, line, release or registry page that shows it is the fastest evidence. Maintainers, contributors and anyone else may write. We may ask you to show you can speak for the repository when the change you ask for is a response in its name (see below).</p>

<div class="dim-divider">What we commit to</div>
<ul>
<li>We acknowledge your email within 3 working days.</li>
<li>We tell you what we decided, and why, within 10 working days of acknowledging it. If a fix needs more time, we say so and give a date.</li>
<li>While a dispute about a specific finding is open, we will add a notice to that report saying the finding is contested.</li>
<li>One person runs this site. These are targets we publish and hold ourselves to, not a service agreement.</li>
</ul>

<div class="dim-divider">Corrections and re-analysis</div>
<p>These are two different outcomes, chosen by what was wrong.</p>
<ul>
<li><b>Correction notice.</b> The finding was a fair reading of what the repository said when it was analysed, but a fact has since changed or was misleading, or we described it badly. The report is not edited. We attach a dated notice to it saying what is corrected.</li>
<li><b>Re-analysis.</b> The repository changed after the report (a new commit fixed the issue), or you point to a check that read the repository wrongly. A report is pinned to one commit, so a fixed repository is re-analysed at its new commit and gets a new report. The old report stays reachable at its own commit and is marked as superseded.</li>
</ul>

<div class="dim-divider">Disputes never move a tier by themselves</div>
<p>The tier (clean, warnings, do-not-install) is computed from the findings by fixed rules. Nobody, including us, the maintainer or anyone paying, can change it by asking. A tier changes in exactly two ways: the repository changes and is re-analysed, or we change a collector or the scoring and re-analyse everything that change affects. If a dispute shows a collector or the scoring is wrong, we fix that, say so publicly, and every affected report is recomputed. We never edit a single report's tier by hand.</p>

<div class="dim-divider">Publisher response</div>
<p>The maintainer of an analysed repository may send a short written response, for example &ldquo;finding X is mitigated by Y&rdquo;. We link it from the report, clearly labelled as the publisher's own words and not ours. It has no effect on the tier. It is free, and it cannot be bought: no payment, sponsorship or relationship buys a different verdict or a mark beside it.</p>

<p><a href="/">Back to the start</a></p>`;
  return page({
    title: "Disputing a report · chainoftrust.dev",
    body,
    contact: opts.contact,
    path: DISPUTES_PATH,
    description:
      "How to contest a finding in a chainoftrust.dev report, how fast we respond, and why a dispute never changes a verdict tier by itself.",
  });
}

# chainoftrust gate

A thin CI client for [chainoftrust.dev](https://chainoftrust.dev). It reads one
public verdict from the free JSON API and fails the job when the repository is
`do-not-install` (or `warnings`, if you ask) or has no report yet.

```yaml
- uses: simlf/chainoftrust/actions/gate@v1
  with:
    repository: owner/name
    # sha: <commit>         pin the report to a commit
    # fail-on: warnings     also fail on warnings
```

The `uses:` path above is the repository's `actions/gate` directory. If the
action is published from its own repository for the Marketplace, replace it
with that repository's name.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `repository` | required | `owner/name` to check |
| `sha` | latest | Pin to a commit |
| `pkg` | none | `npm:name@version` or `pypi:name@version`; needs `sha` |
| `fail-on` | `do-not-install` | `do-not-install` or `warnings` |
| `allow-unanalysed` | `false` | Pass with a warning when no report exists |
| `fail-on-outdated` | `false` | Also fail on a report from older checks or past its maximum age |

Outputs: `verdict` (`clean`, `warnings`, `do-not-install`, `unanalysed`),
`outdated`, `report-url`.

## Behaviour you should know

- **Unanalysed is not clean.** The API answers 404 for a target nobody has
  analysed, and the action fails on it by default. `allow-unanalysed: true`
  turns that into a warning, not a pass-as-clean.
- **Free tier only, one GET.** The action never submits a repository for
  analysis, never retries and never loops, because each analysis costs the
  site's operator real money. To get a report, a person submits the repository
  once at <https://chainoftrust.dev/>.
- **A verdict covers the install path only.** It is not a vulnerability scan.
  Read the findings and the not-checked section of the report it links.
- If the site cannot be reached or answers an error, the job fails: no verdict
  was read, so nothing was cleared.
- It needs `bash`, `curl` and `jq`, all present on GitHub-hosted runners.

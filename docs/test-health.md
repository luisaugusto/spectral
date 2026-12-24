# Test health architecture

Spectral reads existing Actions artifacts into a local normalized store. Repository and workflow-run/attempt/artifact identities are retained, and duplicate deliveries/imports do not generate duplicate runs. Ledger compact XCTest reports and conventional JUnit reports are supported. The monitor records incomplete, missing and expired reports rather than treating them as zero tests or passing runs. Full application coverage, raw Xcode coverage and other report scope remain distinct. The monitor never downloads source or executes test-report content while importing.

The default-branch and all-runs lanes differ: a merge-group test can be valuable performance history without ever becoming a main-branch commit. Wall duration is separate from summed runner occupancy. Costs are estimates when rates or runtime evidence are available, not invoice amounts. Failed and canceled attempts still contribute to known compute cost. Baselines compare matching workflow and execution environment, using sufficient earlier successful reports; missing baselines remain unknown. Keep the existing coverage gate and CI rules intact; a change to test selection or test infrastructure must be reviewed separately.

## Local ingestion and webhook boundary

Select a repository and sync; this registers it for read-only catch-up polling (roughly five minutes while Spectral is running). A signed `workflow_run` receiver accepts completed events at `POST /api/webhooks/github`. Set `SPECTRAL_GITHUB_WEBHOOK_SECRET` to a random value of at least 32 characters in your local process environment. The receiver verifies the raw-payload SHA-256 HMAC and delivery identity, stores only the minimal repository/run/attempt identity before acknowledging, deduplicates delivery IDs, and retries artifact retrieval. It verifies the current authenticated GitHub repository identity before fetching reports. Other events, unmonitored repos, and invalid signatures do not trigger work. It never executes an agent or starts a CI job.

The current Spectral app is intentionally bound to `127.0.0.1`. GitHub cannot reach a localhost URL; **do not expose Spectral's local UI or API to the internet**. A production webhook requires a separate HTTPS ingress/relay and a durable queue (for example a future hosted Spectral dashboard + worker). Configure GitHub's repository or organization webhook with JSON, `workflow_run`, and the same secret only once the relay is available. The relay must only forward this specific signed webhook path (rewrite Host to `127.0.0.1:4317` when forwarding to a local worker), never general Spectral routes; retain pending events while the worker is offline and restrict downstream repo retrieval to authorized repositories. The current local receiver and polling fallback work without a cloud deployment; no external webhook is automatically registered. GitHub's [private-system webhook guidance](https://docs.github.com/en/webhooks/using-webhooks/delivering-webhooks-to-private-systems) and [delivery best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) describe the public ingress requirements. Polling reconciles missed webhook deliveries when Spectral returns online.

## Agent actions

Only explicit operator clicks on validated test-health evidence can start these workflows. Investigation uses the selected repo's actual report history, requires source run citations, and publishes recommendations as a GitHub issue; no source changes. Optimization creates a PR from a pinned default-branch revision, compares the selected test before/after using the same targeted command, and requires evidence of passing and improved timing. It cannot weaken assertions, coverage, CI, or unrelated tests. Workflow/Git configuration changes are subject to the existing saved-diff approval. A stale branch or unverifiable improvement blocks publication. NoMac retains existing spend and duration caps.

## Historical baseline and configuration

Import a preserved Ledger report bundle before opening Spectral (no API call or paid run): `node scripts/import-ledger-baseline.mjs /path/to/private-baseline.json`. The CLI validates identities and case counts, imports into the same local store used by the server, and records the monitored repository for read-only reconciliation. Do not commit the bundle.

Most repositories need only upload a compact XCTest or JUnit test report in Actions; supported reports are auto-detected. Optional `testHealth` in `.spectral/preferences.json` can provide `artifactNames` (extra artifact names) and `runnerRates` (USD/hour by exact normalized runner label, e.g. `{"nomac":0.90}`). Unpriced runner labels remain unknown. The illustrative default for NoMac is $0.90/hour, not the user's bill. Preserved job log ranges estimate occupancy rather than full workflow time.

Trend alerts compare adjacent calendar buckets from the same cohort, with at least two comparable observations per side. Starting thresholds: coverage drop ≥2 percentage points, successful workflow wall duration or runner occupancy +10% and ≥2 minutes, cost per attempt +20% and ≥$0.10 (holding estimate basis constant). Cost per attempt distinguishes regression from higher volume. Test-case regressions compare up to 20 earlier successful attempts, ≥5 samples, +25% and ≥3 seconds and above historical p95; relative expense also flags cases at this run's same test-group p95, with an absolute five-second floor. These are configurable-policy starting points, not industry standards. Informational missing-data warnings do not start investigations.

### Comparing workflow lanes and estimating test improvements

The initial run source is **Merge queue**, including after a repository change; choose **All runs** or **Default branch** to inspect other sources. The recent-workflow chart displays each attempt on the visible table page in chronological order, using real job-window durations or clearly marked approximate run timestamps. Unknown durations are shown as N/A, not zero. The same lane, source, branch, and pagination filters apply to both the chart and the table.

The default **Test suites** lane requires a parsed test/coverage report, a
declared result artifact, or evidence an actual test job or step executed.
Skipped full-suite jobs, words such as TestFlight, and check-only workflows do
not contribute to suite averages. Select **Fast checks** for executed quick or
quality-check jobs, or **All workflows** to include metadata-only runs too.
This does not discard history. The classifier uses report and job/step evidence,
not a repository-specific workflow name or a runtime cutoff; unrecognized jobs
remain metadata-only rather than being assumed to have run tests. Missing or
expired report evidence is explicitly labelled. Existing incomplete imported
reports receive a bounded metadata recheck independently of the latest-run list.

Savings estimates come from existing reports without launching an agent. For a
measured regression, the potential work reduction is latest case duration minus
its comparable historical median. A relatively expensive but stable case has
only an illustrative 10%-faster scenario, not a predicted improvement. Neither
case-level estimate is billed savings or additive workflow wall time, especially
when workers overlap. A paid case investigation or fix requires at least one
verified prior comparable successful run and a usable report. Run-wide
investigation requires an actionable timing regression or comparable trend,
not merely a relatively expensive test.

The overview ranks test suites by their sum of measured case work and share of
the recorded work. It is not elapsed or billed time. Suite regressions require
complete successful reports, identical suite case IDs, outcomes and execution
counts, and the same execution cohort; selected or unknown selection also
requires matching whole-report inventories. Inventory growth is not a timing
regression. Expensive suites may be investigated with at least one verified
matching baseline, or opened in run details without starting a paid job.
Individual case health and focused Fix actions remain in run details.

The cost trend is the mean estimated cost per priced workflow attempt in each
calendar period, including failed and canceled attempts when priced. Partially
priced attempts include only known priced runners and are counted explicitly;
unknown estimates are excluded, genuine priced zeroes retained. Empty periods
are omitted from the cost graph and comparison uses the previous observed
priced period. Summed known cost remains available in the trend data, but is
not the average cost chart or an invoice.

### Workspace navigation

The project's board and Test Monitoring have local hash routes. Reload,
browser Back and Forward, and copied local deep links restore the selected tab,
repository, workflow lane, run source, branch, trend period, and page. Run
details preserve exact run ID and attempt; Back to test health restores the
same parent filters. No route opens the project board. Malformed routes fall
back safely; routes never contain API tokens or report records.

## Spectral's Node tests

Run `npm test` with Node 22 or later. There are no package dependencies to
install. To reproduce the CI report with Node 24 from the repository root:

```sh
(
  export HOME="$(mktemp -d)"
  export SPECTRAL_DATA="$HOME/fictional-project"
  mkdir -p test-results
  npm test -- --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination=test-results/junit.xml
)
```

**Node tests** runs one Ubuntu job on pull requests, merge groups and pushes
to main. The fixtures use temporary data and simulated services. No live
GitHub or NoMac credentials are needed. The test step returns npm's exit
status. On success or failure, download **node-junit-RUN_ID-attempt-N** from
the Actions run's Artifacts section within 14 days. Only `junit.xml` is
uploaded. Cancellation or a crash before the reporter finishes can leave
no usable report.

The job downloads that attempt's artifact, compares the XML byte for byte
and checks the importer with a reconstructed ZIP and fictional Actions
metadata. A successful report is also replayed as synthetic prior history
in a temporary store. This check never writes to the operator's history.

For a live check, select Spectral in **Test Monitoring**, choose **All runs**
and **Test suites**, then **Sync reports**. Open the matching run and attempt.
Compare case IDs (`test/<name>` for top-level Node tests), outcomes and
seconds against the XML. Suite work sums case times. Compare elapsed time
against the Actions job window separately. Check a failed attempt for failed
cases and a downloadable report. Compare successful runs of the same event
and runner class once history accumulates. Missing baselines and unmeasured
coverage remain unavailable. This workflow does not collect coverage.

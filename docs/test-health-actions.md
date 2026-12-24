# Test Health: investigation and repair

The Test Health dashboard is read-only until the operator explicitly selects
**Investigate** on an unhealthy trend or **Fix** on an unhealthy test. A live
action uses one capped disposable NoMac session and the existing repository
write-access, GitHub identity and source pinning checks. The worker does not
receive local credentials or write to GitHub directly.

## Investigate

Spectral constructs a bounded snapshot of verified current and comparable
historical workflow reports from the selected repository. Research uses
repository source, report metadata and job-scoped read-only Actions logs under
the authenticated caller. The worker must produce findings, evidence and
specific solutions including validation steps, citing the selected run and
at least one distinct verified historical run attempt. The host verifies
citations and default branch and publishes one issue with explicit source
links. It does not create a branch, change source, label existing issues or
start more test runs. If the source changes or evidence is insufficient,
nothing is published.

## Fix a slow test

The worker targets the selected test, preserving assertions, test inventory,
platform behavior and existing CI/coverage gates. It uses the job-scoped
`measure_test` tool, not a claim in the model's prose:

- Measure the baseline on the clean pinned checkout. Use a focused verbose
  supported test runner that names the selected test. Xcode must use its
  `test` action with an exact `-only-testing` selector and reported case
  duration to ensure changed source is rebuilt rather than timing stale binaries.
- Stage only the intended changes. Measure the candidate with the identical
  command, same HEAD and runner, and the exact staged tree. Both commands must
  exit successfully and show the selected test passed. The bridge sends the
  host observation metadata, never raw command arguments/output or credentials.
- A passing pair must show a meaningful improvement (at least five percent
  and 0.01 seconds for reported case timing, or 0.1 seconds for targeted command
  elapsed). The host checks that the candidate tree equals the actual patch
  being published, and rejects obvious new test skips, focus-only tests or
  vacuous assertions. Semantic equivalence still requires normal PR review.
- This is one paired measurement, not a statistically established CI speedup.
  If per-case timing is unavailable, the PR labels focused-command elapsed time
  as a host-observed sample; it is not billed runner time. Normal full CI and
  coverage checks remain authoritative. An unsupported runner, failed test,
  ambiguous output, mismatched source or no demonstrated improvement blocks
  publication. It never automatically repeats a paid benchmark.

The supported measurement runners cover focused XCTest, Swift, pytest,
unittest, Node/JavaScript and common other language test commands. They
require an explicit selected-case identifier and successful verbose output;
generic shell commands and skip/update flags are rejected. Each phase has a
15-minute command cap and only one real measured pair is allowed. Where a
runner cannot expose meaningful comparable proof, investigate instead.

The host opens a dedicated test-health PR referencing the verified source
runs. It does not create a separate issue, attach an unrelated issue, bypass
branch rules or merge. CI and Git configuration edits remain behind the
existing exact-diff review. Measurement evidence is bound to that review.
If the default branch moves after the measurement, a fresh run is necessary;
the old evidence cannot be automatically applied to a new source base.

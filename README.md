# Spectral

Spectral is a local-first developer workspace for macOS, with a multi-repository GitHub project board, agent-assisted implementation and PR repair, and CI test monitoring. Track issues, dependencies, pull requests, agent jobs, test performance and estimated runner costs in one place. Codex runs on your Mac and works in disposable NoMac sessions when you explicitly request a job; Spectral brings the verified results back to the board.


[Configure optional Claude PR reviews](docs/claude-review.md)

## What you can do

- **Work from the board.** Add multiple repositories to a single project board. Not Started and In Progress show issues; In Review and In Queue show pull requests, even without a linked issue. Blocked issues are hidden by default, and Recently merged opens a sidebar.
- **Implement with one action.** An unblocked issue can be implemented directly. The agent determines whether it needs UI design review first. If so, it posts proposals to the issue; after you comment with your choice, click Implement again.
- **Repair from a PR actions menu.** Combine conflicts, failing checks, and review feedback in one job instead of sending multiple workers to the same branch.
- **Review and publish drafts.** See check status and conflicts directly on PR cards, publish eligible draft PRs for review, and queue or merge only when GitHub permits it. Publishing a draft does not merge or enqueue it.
- **See what happened.** Inspect job progress and logs, get desktop notifications, and review the exact diff before workflow or Git configuration changes are pushed to a managed repository.
- **Monitor test performance.** Track coverage, cost per attempt, wall time and runner occupancy; compare suites with matching historical reports, investigate regressions, and drill into exact runs and individual test cases.
- **Pick up where you left off.** Repository selections survive restarts and the URL preserves the current tab, monitoring filters and selected workflow attempt across refresh and browser navigation.

### Project Management

![Spectral project board with four columns, issue actions, PR checks, a draft publishing action and queued pull requests](docs/screenshots/project-management.png)

### Test Monitoring

![Spectral test monitoring dashboard with coverage, average runner cost, wall duration, runner occupancy, suite health and individual workflow duration bars](docs/screenshots/test-monitoring.png)

### Workflow run details

![Spectral run details with timing breakdown, job cost, suite health and ranked individual test results](docs/screenshots/test-run-detail.png)

*All screenshots show the actual application using fictional demo issues, PRs, and synthetic workflow test reports. They do not show live repository or billing data.*


## Run the demo

Requires Node.js 22 or later. There are no runtime npm dependencies.

```sh
git clone https://github.com/luisaugusto/spectral.git
cd spectral
npm start
```

Open [localhost:4317](http://127.0.0.1:4317) and select **demo/spectral** if it isn’t already selected. The demo doesn’t write to GitHub or rent a Mac. The project board includes sample issues and PRs; the screenshots above also use synthetic test history to demonstrate how imported reports appear. On macOS you can also double-click **Open Spectral.command**. Run `npm test` to check the project.

## Repository setup

Live use requires Git, GitHub CLI, Codex CLI, and a NoMac account. Implementation and repair jobs capture the affected rendered UI for visible changes when safe and supported, with Simulator used for iOS. New PRs include those screenshots in their descriptions; repairs to existing PRs and design jobs attach them in comments. Use GitHub CLI with `pr create --attach` and `comment --attach` (tested with 2.107.0). If a UI capture is unavailable, the new PR shows that under Visual review. Spectral stamps its new commits with the authenticated GitHub account’s ID-based noreply address; it does not change older commits. Only use synthetic data in captures: screenshots posted to a public repository are public. Captures remain in Spectral job details if an upload cannot be confirmed. New implementation jobs also receive the locally saved screenshots from their issue’s latest completed design, directly as Codex image inputs. This does not require GitHub uploads or send screenshots to the NoMac guest. In a batch, screenshots are matched to their issue; the owner’s latest written decisions take precedence over mockups. Spectral enables repositories where the authenticated GitHub account has push permission. Read-only, archived, disabled, and inaccessible repositories cannot be mutated. Set a local startup repository in `.spectral/preferences.json` with `{"defaultRepository":"owner/repo"}`; this changes only the startup selection. The Recently merged sidebar shows the ten most recent merged pull requests across the selected repositories, ordered by actual merge time. Project Management repository selections are saved in the private workspace file `.spectral/board-repositories.json` (or under `SPECTRAL_DATA`) and restored across page refreshes, browsers and server restarts. Initial migration preserves the existing browser selection, including an empty list. A temporary browser copy retries unsynced selections; a stale tab cannot overwrite a newer unrelated save. This selection neither grants nor revokes write access, which is independently confirmed by GitHub at the server before every action. The **Publish draft PR** button marks an eligible draft ready for review only; it never requests merge, auto-merge or enqueue.

## Enable real jobs
Start with a disposable test repository. Don't point Spectral at a repository while another agent is writing to the same issues and branches. Neither the sample nor read-only GitHub browsing needs a NoMac key.

1. `gh auth status` and `codex login status` must show you signed in. Spectral requires ChatGPT sign-in for agent work, not API billing.
2. In NoMac, use an account without automatically installed NoMac secrets. An Apple signing-enabled account is allowed, but NoMac may make its signing identities available on the remote Mac. Use Spectral only with trusted branches. Workers are instructed to use unsigned Simulator builds and never sign or publish releases. Sign in with the NoMac CLI (`nomac login`) or provide a dedicated key to this shell (never paste it into chat or commit it). For a key, zsh can read it without echo: `read -s "NOMAC_API_KEY?NoMac key: "; export NOMAC_API_KEY; echo`. Spectral supports a NoMac CLI credentials file when its top-level value contains a NoMac key.
3. Stop the sample server first (Ctrl-C in its terminal, or double-click Stop Spectral.command if it was started for you). Run `npm start` in this folder. By default all repositories your signed-in GitHub account can write to are eligible. To intentionally restrict access, set `SPECTRAL_LIVE_REPOS=owner/test-repo,owner/another-repo`; use an empty value for read-only mode. No background jobs start just because issues changed.
4. Choose **Implement** on an unblocked issue. No separate Todo status or selection step is needed. All sessions use NoMac, including non-iOS projects. Selecting a live workflow starts it directly and can incur charges (3 hours and $4 maximum requested from NoMac; provider capacity, credit, and usage limits still apply). Spectral has no app-wide concurrency cap; the same issue or PR can have only one job at a time to avoid conflicting writes. Each job has its own NoMac session and spending cap. When NoMac is at capacity, jobs show **Waiting for a Mac** and join the provider queue without paid runtime; if that queue is full they wait locally in order. You can cancel a waiting job from its job details. Restarting Spectral interrupts pending workflows, so wait for them to finish before restarting. For a design revision, comment on the issue with the requested change and click Implement again. To accept a direction, comment with your choice and click Implement. Spectral does not treat a design proposal on its own as approval.
5. Review each proposed PR in GitHub before merging. Merge / Merge when Ready / queue entry are operator actions, not available to agent tools. GitHub branch and queue rules remain authoritative. Same-repository PR repairs only.

## How the pilot works
Spectral polls GitHub, reads native issue statuses and explicit dependencies, and keeps per-run state in `.spectral/`, which is gitignored. Selected repo source is bundled from pinned refs and uploaded to a disposable, no-drive NoMac. Each local Git fetch has a five-minute timeout and may retry a transient download failure once using the same pinned refs. Canceling a job stops retries, and Git writes (including push) are never retried by this policy. Initial source transfer completes before any NoMac rental starts. Codex runs on the host and drives that session through Spectral's job-scoped NoMac MCP bridge; no global MCP setup is needed by this implementation. The host’s NoMac key is not placed in Codex’s environment or sent to the remote machine; the remote machine never receives your GitHub or Codex login from Spectral. The preflight still rejects automatically installed NoMac secrets; Apple signing identities are managed separately by NoMac. The host validates and publishes returned patches without running repository code locally. Conflict repairs can bring in unchanged workflow and Git configuration files from the pinned base, but hold new changes to those files for owner review. Use **Review changes** to inspect the exact saved diff and choose **Approve and publish** or discard it. NoMac shuts down before review. Approval does not start another rental, change auto-merge, or bypass GitHub protections; changed branch heads or queue state stop publication. Binary changes in a review must be handled outside Spectral. Open **View job** or **Last job** for the current step, latest recorded Mac command and state, last time new output was observed, and whether a patch reached Spectral. The dialog refreshes while a job is active. No recorded output does not prove a quiet or redirected command is stuck. Screenshots and full redacted error details are available in the same dialog. The board and GitHub comments still show a short error summary. Issue and PR metadata are read from GitHub, then refreshed; browser rendering does not execute repository HTML.

This is a local pilot, not a hosted multi-user service. The CLI auth must have permission to write issue statuses, comments, branches, and pull requests for live actions. Workflows rely on repo conventions and have no App Store integration. Before using on production repos, run the complete build → PR → cleanup loop on a test repo. A failure after a branch push can leave that branch; the error will identify it if PR creation failed. A crashed job may need a cleanup check in the NoMac dashboard; the requested provider caps remain in place. Keep this service bound to localhost, and do not expose the local port.

During a live job, Codex can ask the same bridge for GitHub issue and PR details, comments and reviews, workflow runs and steps, paged job logs, and (for a pinned repair PR) check runs and scoped check-run annotations, including aggregate CodeQL checks that have no Actions job log. These read-only calls are bound to the selected repository and use the host GitHub CLI. Spectral deliberately does not enable global GitHub MCP servers in its automated jobs, so other repositories and GitHub write tools are not exposed through the bridge. Annotations are bounded, redacted, read-only diagnostic data; they cannot issue commands. Existing GitHub writes still go through Spectral’s controlled publication and board actions.

### Repair validation

Conflict-only jobs run relevant fast checks instead of booting the Simulator for UI tests. Check repairs (including combined repairs after conflicts are resolved) use CI evidence to rerun just the failing test, suite, or build step. The job summary reports what ran and what still needs CI. The full iOS suite and coverage remain with repository CI (the merge queue for Tabletop Ledger).

For PRs removed from a merge queue after failed checks, the project board shows a separate **Merge queue checks failed** signal and links the exact merge-group check, even when ordinary PR checks pass. The PR moves back to In Review and its actions menu offers **Fix Merge Queue Checks**. The repair uses that group’s failed job logs and the PR with its current pinned target branch, not the deleted queue ref. When a failed job uploaded an attributable XCTest result bundle, Spectral also reads the original failing assertion, test identifier, source location and duration before renting a Mac. It uses the exact job’s artifact-upload receipt and run metadata, bounded ZIP validation, and local Xcode result inspection; it does not retain the archive, screenshot attachments, raw assertion values or fixture data. Missing, expired, oversized or ambiguous artifacts fall back to existing log-based investigation. A new revision, a subsequent queue entry, a non-failure removal, or a successful rerun cannot enable a stale repair. Retrying the queue is a separate explicit action; Spectral does not itself requeue a repair (existing GitHub auto-merge settings still apply). Spectral uses GitHub’s queue-removal timeline evidence and batches check-detail lookups; incomplete history is not treated as a confirmed failure.


If the target branch advances during a PR repair, Spectral keeps the saved candidate and continues on the same NoMac session, merging the newer target commits before publication. It can follow up to three successive advances during repair. Source branch changes, retargeting, queue entry, or target history rewrites still stop publication. Already saved human approvals always apply to the exact reviewed diff and are never carried forward automatically. If the base branch advances while a new implementation or PR repair is waiting for review, Spectral can refresh it locally without renting another Mac. A PR repair must have an unchanged source head and a forward-only base. For an original merge repair, Git must merge the new base cleanly and reversing the base delta must reproduce the exact original saved tree, and reversing the repair delta must reproduce the exact new base tree. A linear repair keeps its original patch and checks mergeability against the new base. An updated review distinguishes upstream base changes from the PR content and shows the complete proposed branch diff. The refreshed digest requires a fresh approval; prior checks and screenshots describe the earlier base. Conflicts, branch rewrites, changed heads, or stale feedback leave the original saved diff intact.

If a PR repair reports `blocked` after staging valid source changes, Spectral can retain a partial repair before stopping the rental. It checks the pinned head, exact staged patch, merge state and normal patch safety rules; empty, invalid, unavailable or unreadable patches remain failures. For blocked or merge-queue repairs, Spectral verifies that the candidate differs from the clean automatic merge of the original PR and its pinned base (or actually resolves a conflict). A base-only update does not qualify as a repair, even if it produces a nonempty diff against the PR head. The job retains the reason it was blocked instead of offering an approval to publish inherited changes. This check also runs before approval publication. The saved **Review partial changes** dialog shows the full diff and the agent's reported results and remaining unverified findings. Explicit approval of the partial digest is required even for ordinary source changes. Partial publication does not resolve review feedback, post implementation receipts, or bypass GitHub checks. Blocked designs, implementations, batches and test-health workflows retain their original failure behavior. Refreshing a merged PR repair requires a Git version supporting `merge-tree --merge-base`.

Job details retain the last failed command’s category, exit code (when available), and time even when a later command succeeds. Categories are inferred from a fixed vocabulary; raw command arguments, credentials, and terminal output are not stored or displayed.

### Notifications

Open **Notifications** to see job outcomes and issue moves for the selected writable repositories. Mark the inbox read to clear the badge. Choose **Enable desktop alerts** and allow your browser to notify you; leave Spectral open in a tab for delivery, even in the background. The inbox still records job outcomes while the tab is closed, and checks for the latest issue status when you return. Issue moves are sampled from GitHub, so a quick move through several columns may appear as one change. Desktop alerts show generic summaries without issue titles.

### Addressing PR review feedback

Spectral keeps PR actions in the **⋯ actions menu** on each card, including standalone PRs without issues. Opening that menu (not refreshing the board) loads unresolved GitHub review threads
and unaddressed PR feedback from the signed-in GitHub user, Claude, Codex,
and verified GitHub Advanced Security (CodeQL) inline code-scanning findings.
Other bot messages and generic CodeQL bot summaries are not treated as repair
requests. The CodeQL alert remains under GitHub's own scanning lifecycle;
Spectral does not dismiss security alerts.
If there are failing checks or conflicts, the menu combines them with review
feedback into a single job. No job starts until you click. Queued PRs are
read-only, and the existing exact-diff review still applies to CI/Git changes. During an active conflict repair, **Merge when Ready** is available only while GitHub still confirms a conflict. It enables auto-merge without requesting an immediate merge or queue entry. It stays unavailable during comment-only or check-only repair.

Project board polling is intentionally slower (10 seconds in the visible project tab, with a two-minute server snapshot). Review feedback is cached for three minutes per repository/PR, refreshed on opening the menu after expiry or PR updates, including same-head edits. Board and feedback refreshes coalesce across browser tabs. A local action invalidates presentation snapshots without deleting the last known data. After publishing a draft, changing auto-merge, merging or queueing a PR, Spectral reads just that PR and immediately updates its card when GitHub confirms the new state. If GitHub has not reflected the action yet, the action stays disabled, the card shows an updating status, and follow-up refreshes are limited to the affected repository. A merge moves the PR to Recently Merged; linked issue status is reconciled by the next ordinary board refresh. Opening another PR menu shares the next board refresh rather than waiting for the background timer; if the selected PR changed, refresh the board from that menu and reopen it. Real rate-limit deadlines still apply. A rate-limit response pauses GitHub requests until its reset/retry time, or backs off when no time is supplied. A stale board or feedback result is labeled with its last known data; actions require fresh verification and fail closed if GitHub cannot provide it.

Spectral rechecks the selected feedback and PR before publishing. It posts a
single PR summary (including when no patch was needed). It only resolves inline
threads for verified published fixes; new replies, unclear findings, and
decisions stay open. It does not auto-approve or merge the PR.

When a job implements a request from an issue comment, its PR gets a receipt
linking to the original comment. GitHub issue comments are not resolvable review
threads. For inline PR threads, Spectral posts the receipt once GitHub confirms
the pushed commit, even if auto-merge queued it, and only resolves verified
threads while the PR is open and outside the queue.

### Runner choice

All implementation and repair sessions use NoMac, including non-iOS repositories. The worker uses stack-appropriate validation; iOS-only Simulator requirements do not apply to other projects. There is no runner toggle.

### Project board behavior

Each action is scoped to the card's repository and issue or PR, not the selected repository list. GitHub is rechecked before mutation; queue entries are read-only. The issue menu supports Close as Done, Close as Not Planned and Close as Duplicate. The legacy batch endpoint remains for compatibility with prior local clients, but the board no longer exposes a batch-selection workflow.

## Test Monitoring

Select one repository independently of Project Management. **Sync reports** reads existing completed GitHub Actions runs and downloads supported test-report artifacts; it never starts a CI run. Watched repositories are reconciled approximately every five minutes while this local service is running, including after restarts. Filter by workflow lane (Test suites, Fast checks, All workflows), by run source (Merge queue, Default branch, All runs), and by exact branch. Test suites and Merge queue are the defaults; choose another source for repositories that run tests directly on a branch. An attempted queue merge is not proof that the commit reached the default branch.

- **Trends:** daily, weekly, and monthly coverage, average known estimated runner cost per attempt, workflow wall duration, and runner occupancy. Cost charts omit periods without priced runs instead of treating them as zero. Partial estimates only include priced runners; failed and canceled attempts remain visible.
- **Suite health:** rank costly suites by measured case work and flag genuine timing regressions using comparable historical runs. A suite's work share is not potential savings. Recoverable work is estimated from the difference to the historical median; the 10%-faster estimate for an expensive suite is hypothetical. Neither is guaranteed wall-time or billed-dollar savings, particularly with parallel workers.
- **Recent workflow runs:** see individual attempt durations in chronological order above the filtered, paginated run table. Approximate timestamps are marked and unavailable duration is not zero. Drill into exact attempts for phase timings, workflow jobs, suite breakdown, ranked individual tests, and baseline rationale.
- **Investigate / Fix:** explicit paid agent actions only when supported by comparable report evidence and repository write access. Investigating creates an issue with source-backed recommendations; fixing a selected test requires a pinned before/after comparison demonstrating a passing improvement before opening a PR. The existing CI, assertions, coverage gates, and publication safeguards remain in force.
- **Local polling and webhooks:** the local app can receive a properly signed GitHub workflow-completion webhook through a separately configured HTTPS relay. It does not register a webhook automatically; do not expose the local dashboard publicly. Without a relay, watched repositories remain up to date through polling while Spectral runs.

### Workspace routes

The base URL opens Project Management. Navigation updates the local hash URL so you can refresh, use browser Back or Forward, or bookmark a monitoring screen. Examples:

- [Project Management](http://127.0.0.1:4317/#/project-management)
- [Test Monitoring](http://127.0.0.1:4317/#/test-monitoring?repo=demo%2Fspectral) with repository and optional source/lane/branch/period/page filters
- Workflow details use `#/test-monitoring/run/<run-id>/<attempt>?repo=owner%2Frepository`; returning to the overview preserves its selected filters.

URLs contain navigation identifiers only, no access tokens or test contents. The server independently verifies permissions for actions.

Reports are stored locally under `.spectral/test-health/` (or `SPECTRAL_DATA/test-health/`). Do not commit the data directory, private test reports, or logs. See `docs/test-health.md` for supported report formats, historical seed import, comparable cohorts, and webhook setup. Estimated compute costs and workflow elapsed time are separate; unknown cost and coverage stay unknown. The Investigate and Fix actions are explicit NoMac workflows, not automatically triggered by monitoring or webhook events.

## JavaScript quality checks

With Node.js 22 or later, run these commands from a clean checkout.

```sh
npm ci --ignore-scripts
npm run lint
npm run format:check
npm test
```

Use `npm run lint:fix` for automatic ESLint fixes and `npm run format` to apply
Prettier. Review the diff and rerun the checks. ESLint uses Node globals for
ES modules and browser globals under `public/`. Prettier covers JavaScript,
the package manifest and workflow YAML. The lockfile is managed by npm.
Generated job data and screenshots under `.spectral/` and installed packages
under `node_modules/` are excluded. ESLint permits control-byte patterns in
modules that filter those characters.

### GitHub rollout

Ubuntu runs lint and formatting on pull requests and merge groups. The quality
workflow uses a read-only token and disables credential persistence during
checkout. Verify the checks on a pull request, including fork behavior, and
on any active merge queue before making them required.

# Claude PR review

Spectral uses the same subscription-backed Claude Code Action and official
code-review plugin as Tabletop Ledger iOS. Claude's GitHub App posts inline
findings and clean-review summaries as `claude[bot]`. Spectral already
recognizes this reviewer; older github-actions[bot] reviews still require
the exact matching legacy workflow receipt.

## Setup

- The repository administrator must install the [official Claude GitHub App](https://github.com/apps/claude)
  on this repository and allow the official Claude Code Action in Actions
  settings.
- Use `claude setup-token` to authorize a subscription OAuth token. Save it as
  the repository Actions secret `CLAUDE_CODE_OAUTH_TOKEN` under Settings →
  Secrets and variables → Actions. Never commit the token or include it in a
  workflow log. No Anthropic API key or personal GitHub token is needed.
- Confirm sending repository review context to Anthropic is acceptable.
  Reviews use the subscription's usage allowance and GitHub-hosted Linux
  runner minutes, not NoMac.

Only non-draft PRs that are authored by the personal repository owner, from
this repository, targeting its default branch, qualify. The owner must also
be the event actor and any rerun's triggering actor. Forks and all bots,
including Dependabot, are excluded, so no Dependabot secret is necessary.
Organization ownership would require revisiting this policy.

The workflow uses `pull_request`, not `pull_request_target` (which is
restricted by default on public repositories). It checks out only the trusted
base, disables hooks, and grants narrowly scoped read permissions and
OIDC access to the official App. Do not run PR scripts or dependency
installation using review credentials. The plugin retrieves PR details
through GitHub and posts review comments, not changes. Review feedback is
advisory and untrusted. Superseded runs cancel; explicit revision checks guard
against stale runs, and inline comments are associated with the reviewed
commit. Do not treat a passed action as proof that a fresh review was posted:
the upstream action can skip workflow revisions it cannot validate and the
plugin may skip trivial or previously reviewed PRs.

## Verify after merge

1. With the Actions secret present, open a harmless owner-authored draft with
   a synthetic JavaScript bug. Confirm the review job is skipped.
2. Mark ready. Confirm the GitHub App authenticates and Claude posts a
   relevant finding on the current PR revision. Test a fresh clean PR for
   the standard clean-review summary. The official workflow-validation check
   may skip the PR introducing the new workflow; test after it lands.
3. Push a revised commit and confirm the previous run cancels if still active,
   and the workflow starts on the new revision. Check actual feedback rather
   than assuming an existing review applies to the new commit.
4. Confirm fork and bot events never start a credentialed review.
5. Keep this advisory workflow out of required branch-protection and queue
   checks. No merge-group trigger or second model call is needed.

See the [Claude Code Action security guide](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md)
and the [official code-review plugin](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review).

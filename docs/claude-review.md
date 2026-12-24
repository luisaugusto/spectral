# Claude PR review

After owner review, land the workflow on the default branch. It uses
`pull_request_target`, so a PR adding it cannot test the new workflow itself.
Configure a dedicated, budget-limited Anthropic API key as the repository
Actions secret `ANTHROPIC_API_KEY` under Settings → Secrets and variables →
Actions. Confirm the repository allows the official Claude Code Action and
that sending repository diffs to Anthropic is acceptable. No personal GitHub
token, installed Claude app or OIDC grant is needed for this token path.

Only non-draft PRs from this repository targeting its default branch qualify.
The personal repository owner must author the PR, trigger the event and
initiate any rerun. All bots are excluded. Organization ownership would
require revisiting this policy. Keep the workflow on GitHub-hosted runners.
Never switch checkout to the PR head or execute PR scripts. The review job
reads a diff with a read-only GitHub token. A separate job with issue write
access posts the final text as github-actions[bot] without checking out code
or receiving the API key. Treat feedback as advisory and untrusted.

Each eligible open, push, reopen or transition to ready can incur API token
charges and Actions minutes. Superseded runs are cancelled, but consumed tokens
still count. Large diffs may exceed GitHub or model limits. There is no
merge-group trigger. Use the PR feedback for queue decisions without a
second model call.

## Verify before considering branch protection

1. Keep review optional. With the secret absent, an eligible event should
   fail at configuration with the secret name. If authentication fails later,
   check key validity, project limits and billing without printing the key.
2. Open a harmless owner-authored draft with a synthetic JavaScript regression.
   Confirm the job skips. Mark ready and verify a relevant comment tagged with
   the current commit. Fix the regression and push. Check for a new review
   of the updated SHA, then close and reopen to verify the reopen trigger.
3. Confirm fork and bot events skip before checkout or secret use. Confirm
   merge groups do not start a review. Keep this advisory workflow out of
   required queue checks. A successful run indicates delivery, not approval.

# Workflow runner and Implement stages

NoMac remains Spectral's only supported local-first runner. There is no runner
toggle or Codex Cloud configuration. Unexpected runner requests are rejected
before contacting GitHub or renting a Mac.

## Codex Cloud

The installed Codex CLI 0.172.0-alpha.2 still advertised experimental
`codex cloud exec --env <ENV_ID> --branch <BRANCH>`, `status`, `list`,
and `diff`. However, OpenAI merged
[removal of these commands and their Cloud task client](https://github.com/openai/codex/pull/65173)
into the official CLI on December 2, 2026. Their former presence in the
CLI is not a supported API for new Cloud environments.

Spectral does not use unpublished service endpoints, copy ChatGPT credentials,
or assume that an environment shown in the Codex UI is dispatchable from an
external local program. A supported Cloud adapter would need to confirm that
the caller and repository may use the selected environment, launch the exact
pinned source, confirm completion/cancellation, retrieve the result and diff,
and validate the patch through Spectral's **existing** publication and
exact-diff review path. NoMac is not started if Cloud was selected.

A separate OpenAI API-billed agent runtime is a different integration; no API
key, Cloud task, or new billing arrangement is required here.

NoMac can execute ordinary non-iOS repositories too. Its isolated Mac does
not require Simulator for server-side, web, CLI, or other workflows. Use those
repositories' own build and test stacks, safe local synthetic UI captures
where appropriate, and never sign or deploy from a worker.

## One Implement workflow

The Implement action opens one authorized NoMac workflow. The agent inspects
the current issue, discussion and code, choosing design first for changes to
visible UI or interaction. Design returns a proposal and synthetic screenshots
where possible; Spectral posts them to the issue and does not publish source.
For non-UI changes it implements and validates directly.

After receiving a proposal, comment on the issue with a clear direction and
click Implement again. Spectral reads the latest Spectral design proposal
posted by the authenticated GitHub account, subsequent comments from the same
account, and the design ready label. That is evidence of a possible decision,
not automatic consent. The agent must cite the exact owner reply choosing
the design, or produce another design when the answer is unclear or asks for
a revision. New implementation can use the latest completed design job's
locally saved screenshots as references. Written owner decisions take priority.

A design-only response never reaches the patch publication path. A visible
implementation without a verified decision is rejected, and the owner reply
fingerprint is reverified immediately before publication. The exact saved
diff review for workflow and Git configuration changes remains mandatory.
A batch must account for every selected issue; no partial implementation is
published while a selected UI issue is awaiting a design decision.

Standalone same-repository PR repairs use the verified PR head, body, review
feedback and PR discussion. They have no associated issue and must not post
issue-comment receipts or change unrelated issue statuses.

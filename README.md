# Spectral

A standalone, local-first GitHub issue board for macOS. No particular repository, board, or Symphony installation is required. It runs on 127.0.0.1 and uses your own authenticated GitHub CLI. No npm dependencies. Node.js 22+, Git, GitHub CLI, and Codex CLI are required for live work.

## Try it
Double-click **Open Spectral.command** in this folder, or run `npm start` and open <http://127.0.0.1:4317>. Keep the local server open. If the initial session was started in the background, use **Stop Spectral.command** to stop it before restarting with live access. The sample repo **demo/spectral** is fully interactive and doesn't touch GitHub or rent a Mac. Select a real repository to read its issues and checks. This preview pulls open issues by default; use **Include closed** for history. Use the PR badge, not card buttons, to open each PR's own action menu. A queued PR has no actions.

## Enable real jobs
Start with a disposable test repository. Don't point Spectral at a repository while another agent is writing to the same issues and branches. Neither the sample nor read-only GitHub browsing needs a NoMac key.

1. `gh auth status` and `codex login status` must show you signed in. Spectral requires ChatGPT sign-in for agent work, not API billing.
2. In NoMac, use an account without automatic secrets or Apple signing identities for this unsigned pilot. Sign in with the NoMac CLI (`nomac login`) or provide a dedicated key to this shell (never paste it into chat or commit it). For a key, zsh can read it without echo: `read -s "NOMAC_API_KEY?NoMac key: "; export NOMAC_API_KEY; echo`. Spectral supports a NoMac CLI credentials file when its top-level value contains a NoMac key.
3. Stop the sample server first (Ctrl-C in its terminal, or double-click Stop Spectral.command if it was started for you). Run `SPECTRAL_LIVE_REPOS=owner/test-repo npm start` in this folder. Multiple repo names can be comma-separated. Other repos stay read-only. No background jobs start just because issues changed.
4. Move an issue from Backlog to Todo, then select **Start Design** or **Implement**. Each live agent request asks before starting a billable session (30 minutes and $0.65 maximum requested from NoMac; plan/credit limits still apply). Start with one small task. For a design revision, comment on the issue and select Start Design again. To accept a direction, comment with your choice and click Implement.
5. Review each proposed PR in GitHub before merging. Merge / Merge when Ready / queue entry are operator actions, not available to agent tools. GitHub branch and queue rules remain authoritative. Same-repository PR repairs only.

## How the pilot works
Spectral polls GitHub, reads native issue statuses and explicit dependencies, and keeps per-run state in `.spectral/`, which is gitignored. Selected repo source is bundled from pinned refs and uploaded to a disposable, no-drive NoMac. Codex runs on the host and drives that session through Spectral's job-scoped NoMac MCP bridge; no global MCP setup is needed by this implementation. The host’s NoMac key is not placed in Codex’s environment or sent to the remote machine; the remote machine never receives your GitHub or Codex login from Spectral. NoMac's account must not auto-install production credentials. The host validates and publishes returned patches without running repository code locally. It does not make workflow files editable through the repair worker. Screenshots are available locally under **Last job**, not attached to a public issue. Issue and PR metadata are read from GitHub, then refreshed; browser rendering does not execute repository HTML.

This is a local pilot, not a hosted multi-user service. The CLI auth must have permission to write issue statuses, comments, branches, and pull requests for live actions. Workflows rely on repo conventions and have no App Store integration. Before using on production repos, run the complete build → PR → cleanup loop on a test repo. A failure after a branch push can leave that branch; the error will identify it if PR creation failed. A crashed job may need a cleanup check in the NoMac dashboard; the requested provider caps remain in place. Keep this service bound to localhost, and do not expose the local port.

Run automated tests with `npm test`.

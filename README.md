# The pr extension

An extension of [feature-workflow](https://github.com/ahmetatar/feature-workflow): the run does not end at the
push. A feature done on the agent's machine can still fail the required check on its pull request, which runs every
done feature's tests. With this extension the agent stays on the PR until that check passes. It waits for CI, fixes
what fails and pushes again, at most a set number of times. Then it hands the PR to the human. It never merges, and
CI runs no agent: everything runs on the agent's machine.

```
/plugin install fw-pr@feature-workflow
fw ext add pr
```

Needs the GitHub CLI (`gh`), logged in, where the agent runs, and the check (by default `fw check`, the job of
`ci.fw.yml`) required on the base branch.

## How it runs

Once the feature is done and pushed, the Stop hook asks the agent for what it still owes, once per commit and
session:

| HEAD | The Stop hook says |
|---|---|
| no result yet | CI NOT SEEN: run `fw pr wait` in the background and end the turn |
| `fw pr wait` running for it | nothing: the agent is woken when it ends |
| passed | nothing: done, the human reviews and merges |
| failed, within `fixes` | CI RED: the pr-repair skill (reproduce, fix, verify again, push, wait) |
| failed more than `fixes` times on the PR, neither passed nor failed, timed out, or GitHub did not answer | HAND OFF: a comment on the PR, "Blocked on" in `progress.md`, no more fixes |

`fw pr wait` (exit 0 passed, 1 failed, 2 the human's) polls the check on HEAD through `gh`. It waits until the check
exists, so it never reads the result of an earlier commit. It counts the failed runs of the check on every commit of
the PR (from GitHub, not from a counter the agent keeps), records the result in the git folder (`fw-pr.json`), and
prints the end of the failed log. When GitHub does not answer (a network error, an outage, a 5xx), `fw pr wait`
tries `gh` again itself, 5 times with a growing pause; then it ends with exit 2, the human's, and never counts that
as a failure to fix. The Stop hook reads only that record, never the network. After a hand-off, the loop
is off on the branch until `fw pr wait` records another result. A human turns it back on by allowing more `fixes`, or
by running `fw pr wait` once the cause is gone.

In a phase run of fw (`fw start --phase`), the agent does not move on to the next feature while `fw pr wait` runs:
once CI has passed, or the PR is handed to the human, the run goes on.

A fix changes the code, so the feature is no longer done for HEAD. The core loop then has the agent verify it again
(gates, AC tests, the evaluator) before it can push.

## Settings

`"extensions": { "pr": { ... } }` in `.feature-workflow/config.json`:

| Key | Default | |
|---|---|---|
| `check` | `"fw check"` | the required check's name (a job joining parallel parts: its name) |
| `fixes` | `3` | how many fixes the agent may push for one PR |
| `timeoutMinutes` | `60` | how long `fw pr wait` waits |

## Limits

- The agent's session must stay open while CI runs. A machine that sleeps pauses the wait. A session that ends loses
  nothing: the next one is asked to wait for the same commit again.
- Like the core's hook, it is a brake, not a wall. The required check is what keeps a red PR from merging. An agent
  that rewrites the PR's history (a force push) drops the earlier failures from the count.

Tests: `npm test`, against a checkout of fw in `../feature-workflow` or `FW_ROOT`. A release is a tag `v<version>`
matching `package.json` and `.claude-plugin/plugin.json`.

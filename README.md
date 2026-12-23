# The pr extension

An extension of [acproof](https://github.com/ahmetatar/acproof): the run does not end at the
push. A feature done on the agent's machine can still fail the required check on its pull request, which runs every
done feature's tests. With this extension the agent stays on the PR until that check passes. It waits for CI, fixes
what fails and pushes again, at most a set number of times. Then it hands the PR to the human. It never merges, and
CI runs no agent: everything runs on the agent's machine.

```
/plugin install acproof-pr@acproof
acproof ext add pr
```

Needs the GitHub CLI (`gh`), logged in, where the agent runs, and the check (by default `acproof check`, the job of
`ci.acproof.yml`) required on the base branch.

## How it runs

Once the feature is done and pushed, the Stop hook asks the agent for what it still owes, once per commit and
session:

| HEAD | The Stop hook says |
|---|---|
| no result yet | CI NOT SEEN: run `acproof pr wait` in the background and end the turn |
| `acproof pr wait` running for it | nothing: the agent is woken when it ends |
| passed | nothing: done, the human reviews and merges |
| failed, within `fixes` | CI RED: the pr-repair skill (reproduce, fix, verify again, push, wait) |
| failed more than `fixes` times on the PR, neither passed nor failed, timed out, or GitHub did not answer | HAND OFF: a comment on the PR, "Blocked on" in `progress.md`, no more fixes |

`acproof pr wait` (exit 0 passed, 1 failed, 2 the human's) polls the check on HEAD through `gh`. It waits until the
check exists, so it never reads the result of an earlier commit. It counts the failed runs of the check on every commit
of the PR (from GitHub, not from a counter the agent keeps), records the result in the git folder (`acproof-pr.json`),
and prints the end of the failed log. When GitHub does not answer (a network error, an outage, a 5xx), `acproof pr wait`
tries `gh` again itself, 5 times with a growing pause; then it ends with exit 2, the human's, and never counts that as a
failure to fix. The Stop hook reads only that record, never the network. After a hand-off, the loop is off on the branch
until `acproof pr wait` records another result. A human turns it back on by allowing more `fixes`, or by running
`acproof pr wait` once the cause is gone.

In a phase run of acproof (`acproof start --phase`), the agent does not move on to the next feature while
`acproof pr wait` runs: once CI has passed, or the PR is handed to the human, the run goes on.

A fix changes the code, so the feature is no longer done for HEAD. The core loop then has the agent verify it again
(gates, AC tests, the evaluator) before it can push.

## While the human merges a phase

Two pull requests that pass alone can break the base together. So have the base branch require pull requests to be up to
date before merging (a ruleset's `strict_required_status_checks_policy`): GitHub then refuses one that was not checked
with what was merged before it. That holds whether or not a session is open. `acproof pr watch` does the updating, so the
human only reviews and merges, in any order.

When a phase run ends, the Stop hook checks the base out and asks the agent to run `acproof pr watch` in the background.
Once a minute it looks at the phase's open pull requests on GitHub. After a merge (or any other commit on the base) it:

1. fast-forwards the local base;
2. has GitHub merge the base into each pull request still open (nothing is merged locally);
3. watches the check on the result: green, it goes on; red or a conflict, it ends and the agent fixes that one.

It ends when every pull request is merged or closed. The agent spends nothing while it runs.

| What happens | Then |
|---|---|
| It crashes or is killed | the agent is woken, and the Stop hook asks for a new one: 3 times while nothing changes, then the human is told |
| The session is closed or dies | it notices within a minute and ends; the next session in the repository is asked for a new one when its first turn ends |
| The machine shuts down | the same: its record does not count once its process is gone, even if another program has its pid |
| Merges happen meanwhile | the new one reads everything from GitHub, so it catches up |
| No network, GitHub down, a rate limit, a sleeping machine | it keeps trying, without waking the agent |
| GitHub refuses an update (rights), or `gh` is logged out | it ends, and the agent tells the human |
| No session is ever opened again | GitHub still refuses an outdated pull request; its "Update branch" button updates it |

Each merge runs CI again on every pull request still open. The evaluator does not run again unless the check asks for it:
the branch and the base changed the same file. A rule that dismisses approvals on new commits also dismisses them on an
update.

## Settings

`"extensions": { "pr": { ... } }` in `.acproof/config.json`:

| Key | Default | |
|---|---|---|
| `check` | `"acproof check"` | the required check's name (a job joining parallel parts: its name) |
| `fixes` | `3` | how many fixes the agent may push for one PR |
| `timeoutMinutes` | `60` | how long `acproof pr wait` waits, and `acproof pr watch` for one check |

## Limits

- The agent's session must stay open while CI runs, and while the human merges for `acproof pr watch` to help. A machine that sleeps pauses the wait. A session that ends loses
  nothing: the next one is asked to wait for the same commit again.
- Like the core's hook, it is a brake, not a wall. The required check is what keeps a red PR from merging. An agent
  that rewrites the PR's history (a force push) drops the earlier failures from the count.

Tests: `npm test`, against a checkout of acproof in `../acproof` or `ACPROOF_ROOT`. Changes go under "Unreleased" in
`CHANGELOG.md`. A release is `gh workflow run bump.yml`: it takes the version from that section, runs the tests, pushes
the tag `v<version>`, publishes `@acproof/pr` to npm and creates the GitHub release.

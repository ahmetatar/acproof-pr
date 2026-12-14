---
name: pr-repair
description: 'Fix what CI fails on a feature''s pull request after the push, or hand the PR to the human. Use when fw pr wait or the Stop hook says CI RED or HAND OFF. Triggers: "CI failed", "fw check failed on the PR", "CI RED", "HAND OFF", "fix the PR".'
---

# PR repair

The feature was done here, and the required check (`fw check`) failed on its pull request. It runs more than you ran locally: every done feature's AC tests, the full regression, on a clean machine. The pr extension lets you push a set number of fixes (`fw pr status`); after that the PR is the human's.

## Fix

1. Read what `fw pr wait` printed: the run's URL and the end of its failed log (all of it: `gh run view --job <id> --log-failed`). Name the failing gate, feature and AC.
2. Reproduce it here with what CI ran (`.github/workflows/`, usually `fw check --base origin/<base> --rerun all --regression all`). Then decide which case it is:
   - **This branch's code broke another feature's AC test**: fix the code. Approved tests are locked; never weaken, skip or retry one.
   - **The base branch moved** and the branch no longer merges or passes with it: merge the base in (`git merge origin/<base>`), resolve, build again.
   - **Two approved specs want opposite things**: no code satisfies both. Hand off.
   - **Passes here, fails only in CI**: find the cause (environment, order, timing, a missing install step). Only a cause you can fix in the code is yours; a flaky test, the CI setup or the workflow files are the human's. Hand off.
3. Commit the fix. The feature is no longer done for this code: build and verify it again as the implement skill says (`fw gates`, `fw verify`, the evaluator) until `fw status <id>` exits 0.
4. Push, then run `fw pr wait` in the background and end your turn.

## Hand off

When the Stop hook or `fw pr wait` says HAND OFF, or a case above is the human's:

1. Comment on the pull request (`gh pr comment`): what failed, the run's URL, what you tried, and the decision you need.
2. Write the same under "Blocked on" in the feature's `progress.md`, commit, push, and stop.

## Rules

- Never merge the pull request, close it, or change its base.
- Never change `.github/workflows/`, `config.json`, a lock or a report to make CI pass.
- Each push is one fix; push only a fix you reproduced and believe in.

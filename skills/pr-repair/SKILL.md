---
name: pr-repair
description: 'Fix what CI fails on a feature''s pull request after the push, or hand the PR to the human. Use when acproof pr wait, acproof pr watch or the Stop hook says CI RED, CONFLICT or HAND OFF. Triggers: "CI failed", "acproof check failed on the PR", "CI RED", "HAND OFF", "fix the PR".'
---

# PR repair

The feature was done here, and the required check (`acproof check`) failed on its pull request. It runs more than you ran locally: every done feature's AC tests, the full regression, on a clean machine. The pr extension lets you push a set number of fixes (`acproof pr status`); after that the PR is the human's.

## Fix

1. `acproof start <id> --build`: the Stop hook then keeps you on the feature until the fix is verified. When the branch has newer commits on the remote (`acproof pr watch` has GitHub merge the base in), `git pull --ff-only` first. Then read what `acproof pr wait` or `watch` printed: the run's URL and the end of its failed log (all of it: `gh run view --job <id> --log-failed`). Name the failing gate, feature and AC.
2. Reproduce it here with what CI ran (`.github/workflows/`, usually `acproof check --base origin/<base> --rerun all --regression all`). Then decide which case it is:
   - **This branch's code broke another feature's AC test**: fix the code. Approved tests are locked; never weaken, skip or retry one.
   - **The base branch moved** and the branch no longer merges or passes with it: merge the base in (`git merge origin/<base>`), resolve, build again.
   - **"the branch changed … after its verified commit"** once the base was merged in: both changed the same file, so the verdicts are for other code. Nothing may need fixing: verify again (step 3).
   - **Two approved specs want opposite things**: no code satisfies both. Hand off.
   - **Passes here, fails only in CI**: find the cause (environment, order, timing, a missing install step). Only a cause you can fix in the code is yours; a flaky test, the CI setup or the workflow files are the human's. Hand off.
3. Commit the fix. The feature is no longer done for this code: build and verify it again as the implement skill says (`acproof gates`, `acproof verify`, the evaluator) until `acproof status <id>` exits 0.
4. Push, then run `acproof pr wait` in the background and end your turn. When other pull requests of the phase are still open, the Stop hook then asks for `acproof pr watch` again.

## Hand off

When the Stop hook or `acproof pr wait` says HAND OFF, or a case above is the human's:

1. Comment on the pull request (`gh pr comment`): what failed, the run's URL, what you tried, and the decision you need.
2. Write the same under "Blocked on" in the feature's `progress.md`, commit, push, and stop.

## Rules

- Never merge the pull request, close it, or change its base.
- Never change `.github/workflows/`, `config.json`, a lock or a report to make CI pass.
- Each push is one fix; push only a fix you reproduced and believe in.

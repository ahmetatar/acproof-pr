# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions before 2.0.0, released as
the fw-pr plugin, are in the git history.

## [Unreleased]

## [2.2.0] - 2026-12-25

### Changed

- The pr-repair skill opens the feature's build with `acproof start <id> --build`, which acproof's Stop hook now needs to
  keep the agent on a fix (needs acproof 1.10.0).

## [2.1.0] - 2026-12-23

### Added

- `acproof pr watch`: after a phase run, keeps the phase's open pull requests up to date while the human merges them.
  After each merge it fast-forwards the local base, has GitHub merge the base into the open ones, and wakes the agent when
  a check fails or a pull request conflicts. The Stop hook asks for it, also in a later session when the last one was cut
  off (needs acproof 1.6.0; an older one never asks).

### Fixed

- `acproof pr wait` ends when its Claude Code session is gone, so the next session can wait instead.
- After a restart of the machine, another program with the pid of the last `acproof pr wait` no longer counts as one.
- `acproof pr wait` refuses a branch that is behind its remote: the pull request's check runs on the newer commits.
- A process killed while it records a result no longer loses the results of every branch.

## [2.0.1] - 2026-12-22

### Fixed

- In a phase run, a feature whose pull request's CI was not waited for, or failed, is asked for even when the agent has
  gone on to another feature's branch (needs acproof 1.4.0; an older one behaves as before).

## [2.0.0] - 2026-12-17

### Changed

- Renamed with the core to acproof: the plugin `acproof-pr`, the npm package `@acproof/pr`, and acproof in place of
  fw everywhere. Needs acproof 1.0.0.

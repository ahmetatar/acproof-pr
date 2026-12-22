# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions before 2.0.0, released as
the fw-pr plugin, are in the git history.

## [Unreleased]

## [2.0.1] - 2026-12-22

### Fixed

- In a phase run, a feature whose pull request's CI was not waited for, or failed, is asked for even when the agent has
  gone on to another feature's branch (needs acproof 1.4.0; an older one behaves as before).

## [2.0.0] - 2026-12-17

### Changed

- Renamed with the core to acproof: the plugin `acproof-pr`, the npm package `@acproof/pr`, and acproof in place of
  fw everywhere. Needs acproof 1.0.0.

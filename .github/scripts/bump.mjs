#!/usr/bin/env node
/**
 * Cuts a version: node .github/scripts/bump.mjs <auto|patch|minor|major>
 *
 * Reads "## [Unreleased]" in CHANGELOG.md and refuses when it lists nothing. "auto" takes the level from it: a
 * "### Removed" section or the word BREAKING is major, "### Added", "### Changed" or "### Deprecated" minor, anything
 * else patch. Writes the new version into package.json and .claude-plugin/plugin.json, turns the Unreleased entries
 * into "## [<version>] - <date>" under an empty Unreleased, and prints version=<version> to GITHUB_OUTPUT.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const level = process.argv[2] ?? 'auto';
const changelog = readFileSync('CHANGELOG.md', 'utf8');
const unreleased = /^## \[Unreleased\]\n([\s\S]*?)(?=^## \[|(?![\s\S]))/m.exec(changelog);
if (!unreleased || !/^- /m.test(unreleased[1])) fail('CHANGELOG.md lists nothing under "## [Unreleased]": nothing to release.');
const notes = unreleased[1];

const auto = /^### Removed/m.test(notes) || /\bBREAKING\b/.test(notes)
  ? 'major'
  : /^### (Added|Changed|Deprecated)/m.test(notes) ? 'minor' : 'patch';
const bump = level === 'auto' ? auto : level;
if (!['patch', 'minor', 'major'].includes(bump)) fail(`unknown level ${JSON.stringify(level)}: auto, patch, minor or major`);

const FILES = ['package.json', '.claude-plugin/plugin.json'];
const current = JSON.parse(readFileSync(FILES[0], 'utf8')).version;
const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
if (!parts) fail(`package.json's version ${JSON.stringify(current)} is not x.y.z`);
const [major, minor, patch] = parts.slice(1).map(Number);
const version = bump === 'major' ? `${major + 1}.0.0` : bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;

for (const file of FILES) {
  const json = JSON.parse(readFileSync(file, 'utf8'));
  if (json.version !== current) fail(`${file} says ${json.version}, package.json ${current}: fix that first`);
  json.version = version;
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

const date = new Date().toISOString().slice(0, 10);
writeFileSync('CHANGELOG.md', changelog.replace('## [Unreleased]\n', `## [Unreleased]\n\n## [${version}] - ${date}\n`));

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
console.log(`${current} -> ${version} (${bump}${level === 'auto' ? ', from CHANGELOG.md' : ''})`);

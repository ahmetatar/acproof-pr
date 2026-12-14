#!/usr/bin/env node
// A stand-in for the GitHub CLI: answers from the JSON file in FAKE_GH and logs each call to it.
//   pr    the pull request ({ number, url, state, commits }), or null: none
//   runs  { <sha>: [check run, ...] }: one per call, the last one again and again
//   log   what gh run view --log-failed prints
//   fail     how many of the next calls fail as GitHub does when it does not answer (HTTP 502)
//   apiDown  every gh api call fails so
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_GH;
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls = [...(state.calls ?? []), args.join(' ')];
const save = () => writeFileSync(file, JSON.stringify(state));
const out = (text) => {
  save();
  process.stdout.write(text);
  process.exit(0);
};

if (args[0] === '--version') out('gh version 2.0.0 (fake)\n');
if (state.fail > 0 || (state.apiDown && args[0] === 'api')) {
  if (state.fail > 0) state.fail -= 1;
  save();
  process.stderr.write('HTTP 502: Bad Gateway (https://api.github.com/)\n');
  process.exit(1);
}
if (args[0] === 'pr' && args[1] === 'view') {
  if (!state.pr) {
    save();
    process.stderr.write('no pull requests found for branch\n');
    process.exit(1);
  }
  out(JSON.stringify(state.pr));
}
if (args[0] === 'api') {
  const m = /^repos\/\{owner\}\/\{repo\}\/commits\/([0-9a-f]+)\/check-runs\?check_name=(.+)$/.exec(args[1]);
  if (!m) process.exit(2);
  const list = state.runs?.[m[1]] ?? [];
  const run = list.length > 1 ? list.shift() : list[0];
  const name = decodeURIComponent(m[2]);
  out(JSON.stringify({ check_runs: run && run.name === name ? [run] : [] }));
}
if (args[0] === 'run' && args[1] === 'view') out(state.log ?? '');
save();
process.exit(2);

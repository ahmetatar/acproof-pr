import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ACPROOF_ROOT, approvedFeature, makeRepo, stopInput, verifyAndPass } from './acproof.js';

const FAKE_GH = fileURLToPath(new URL('gh.js', import.meta.url));
const ACPROOF = join(ACPROOF_ROOT, 'bin/acproof.js');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

describe('acproof pr watch', { concurrency: false }, () => {
  let repo;
  let remote;
  let bin;
  let ghState;
  let children;
  beforeEach(() => {
    children = [];
    repo = makeRepo();
    remote = mkdtempSync(join(tmpdir(), 'acproof-pr-remote-'));
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    repo.git('remote', 'add', 'origin', remote);
    bin = mkdtempSync(join(tmpdir(), 'acproof-pr-bin-'));
    symlinkSync(FAKE_GH, join(bin, 'gh'));
    ghState = join(bin, 'state.json');
    donePhase();
  });
  afterEach(() => {
    for (const c of children) c.kill('SIGKILL');
    repo.cleanup();
    rmSync(remote, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  const env = () => ({ PATH: `${bin}:${process.env.PATH}`, FAKE_GH: ghState, ACPROOF_PR_WATCH_POLL: '0.1', ACPROOF_PR_POLL: '0', ACPROOF_PR_RETRY_MS: '1' });
  const acproof = (args) => repo.acproof(args, { env: env() });
  const stop = (session = 's1') => repo.acproof(['hook'], { input: stopInput(repo, session), env: env() });
  const file = (name) => join(repo.dir, '.git', name);
  const json = (name) => JSON.parse(readFileSync(file(name), 'utf8'));
  const gh = (change) => writeFileSync(ghState, JSON.stringify({ ...JSON.parse(readFileSync(ghState, 'utf8')), ...change }));
  const inRemote = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Human', '-c', 'user.email=h@example.com', ...args], { cwd: remote, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const branch = () => repo.git('branch', '--show-current');
  const PRS = { 1: { branch: 'feature/a' }, 2: { branch: 'feature/b' } };

  /** Phase 0 (a, b) built, pushed, each pull request green; on feature/b, the phase run still open. */
  function donePhase() {
    assert.equal(acproof(['ext', 'add', 'pr']).code, 0);
    repo.write('docs/features/PLAN.md', '# Plan\n\n## Intent\n\nAn app.\n\n## Features\n\n### `a` A\n\nA.\n\n### `b` B\n\nB.\n');
    repo.commit('plan and pr');
    repo.git('push', '-q', 'origin', 'main');
    for (const id of ['a', 'b']) {
      repo.git('switch', '-q', '-c', `feature/${id}`, 'main');
      approvedFeature(repo, id);
    }
    assert.equal(acproof(['start', '--phase', '0']).code, 0);
    const results = {};
    for (const [i, id] of ['a', 'b'].entries()) {
      repo.git('switch', '-q', `feature/${id}`);
      repo.write('feature.txt', 'on\n');
      repo.write(`${id}.txt`, `${id}\n`);
      repo.commit('build');
      assert.equal(verifyAndPass(repo, id).code, 0);
      repo.commit('report');
      repo.git('push', '-q', '-u', 'origin', 'HEAD');
      results[`feature/${id}`] = { sha: repo.git('rev-parse', 'HEAD'), pr: i + 1, result: 'green', reds: 0 };
    }
    writeFileSync(file('acproof-pr.json'), JSON.stringify(results));
    writeFileSync(ghState, JSON.stringify({ remote, prs: PRS, conclusion: 'success' }));
  }

  /** The human merges a pull request on GitHub. */
  function merge(n) {
    const { branch: b } = PRS[n];
    const tree = inRemote('merge-tree', '--write-tree', 'main', b);
    const commit = inRemote('commit-tree', tree, '-p', 'main', '-p', b, '-m', `merge #${n}`);
    // the state first: a watch reads it before it fetches main, so it never sees main moved by a pull request still open
    const { prs } = JSON.parse(readFileSync(ghState, 'utf8'));
    gh({ prs: { ...prs, [n]: { ...PRS[n], state: 'MERGED' } } });
    inRemote('update-ref', 'refs/heads/main', commit);
  }

  /** acproof pr watch in the background, as the agent runs it. */
  function start(command = process.execPath, args = [ACPROOF, 'pr', 'watch']) {
    const child = spawn(command, args, { cwd: repo.dir, env: { ...process.env, CLAUDE_CONFIG_DIR: repo.claudeConfig, ...env() } });
    children.push(child);
    child.text = '';
    child.stdout.on('data', (d) => { child.text += d; });
    child.stderr.on('data', (d) => { child.text += d; });
    child.ended = new Promise((done) => child.on('exit', done));
    return child;
  }
  async function until(what, check) {
    for (const end = Date.now() + 20_000; Date.now() < end;) {
      if (check()) return;
      await sleep(50);
    }
    assert.fail(`timed out: ${what}`);
  }

  it('from the end of the phase to the last merge: base back, the open one updated and checked, the local base moved', async () => {
    const ask = stop();
    assert.equal(ask.code, 2);
    assert.match(ask.err, /^PULL REQUESTS OPEN: #1, #2 wait for the human's merge.*\nRun `acproof pr watch` in the background/);
    assert.equal(branch(), 'main');

    const w = start();
    await until('the first look', () => /Watching #1, #2/.test(w.text) && json('acproof-pr-watching.json').seenAt);
    assert.equal(stop().code, 0, 'it runs: nothing to ask');
    assert.equal(stop('s2').code, 0, 'nor another session');
    assert.match(acproof(['pr', 'watch']).err, /already running/);
    const before = inRemote('rev-parse', 'feature/b');
    merge(1);
    await until('b is ready again', () => /#2 \(feature\/b\) is up to date with main and passed: ready to merge/.test(w.text));
    assert.match(w.text, /#1 \(feature\/a\) was merged\.\nUpdated the local main: \d+ commits?\.\nmain moved: #2 \(feature\/b\) is being updated/);
    assert.notEqual(inRemote('rev-parse', 'feature/b'), before);
    assert.equal(repo.git('rev-parse', 'main'), inRemote('rev-parse', 'main'));
    assert.equal(repo.read('a.txt'), 'a\n', 'main is checked out: its files moved too');
    merge(2);
    assert.equal(await w.ended, 0);
    assert.match(w.text, /Every watched pull request is merged or closed/);
    assert.equal(stop().code, 0);
    assert.equal(stop('s9').code, 0, 'nothing left for a later session');
  });

  it('killed at any moment: the next stop, or the next session, starts a new one that catches up with the merges', async () => {
    assert.equal(stop().code, 2);
    const w = start();
    await until('the first look', () => /Watching/.test(w.text));
    w.kill('SIGKILL');
    await w.ended;
    merge(1); // while nothing watches
    const again = stop('s2');
    assert.equal(again.code, 2);
    assert.match(again.err, /was cut off\. Nothing is lost/);
    // a restarted machine: the pid is another program's now
    const dead = json('acproof-pr-watching.json');
    writeFileSync(file('acproof-pr-watching.json'), JSON.stringify({ ...dead, pid: process.pid, started: Date.parse('2020-01-01') }));
    assert.equal(stop('s3').code, 2);
    const second = start();
    await until('caught up', () => /#2 \(feature\/b\) is up to date with main and passed/.test(second.text));
    assert.match(second.text, /#1 \(feature\/a\) was merged/);
  });

  it('ends when its session is gone, so the next one is asked', async () => {
    assert.equal(stop().code, 2);
    const session = start('sh', ['-c', `"${process.execPath}" "${ACPROOF}" pr watch & wait`]);
    await until('the first look', () => /Watching/.test(session.text));
    session.kill('SIGKILL');
    await until('it ended', () => json('acproof-pr-watching.json').endedAt);
    assert.equal(stop('s2').code, 2);
  });

  it('a watch that never stays up is asked for 3 times, then the agent may stop', () => {
    assert.equal(stop().code, 2);
    assert.doesNotMatch(stop().err, /last time/);
    assert.match(stop().err, /This is the last time it is asked for.*"Update branch" button/);
    assert.equal(stop().code, 0);
    assert.equal(stop().code, 0);
    assert.equal(stop('s2').code, 2, 'a new session is asked');
  });

  it('red after an update: ends with the fix, survives the session, and does not hold the others up once given up', () => {
    assert.equal(stop().code, 2);
    merge(1);
    gh({ conclusion: 'failure', log: 'a and b do not go together\n' });
    const r = acproof(['pr', 'watch']);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /"acproof check" failed on #2 .*\n\nThe end of its failed.*\na and b do not go together\n\nFix 1 of 3\. Fix it: .*acproof start b, git pull --ff-only, then the pr-repair skill/);

    // the machine went off before the agent did anything
    const next = stop('s2');
    assert.equal(next.code, 2);
    assert.match(next.err, /^CI RED: "acproof check" failed on feature\/b .*\nIt is not checked out: .*acproof start b first\.\nThe branch has newer commits on the remote: git pull --ff-only/);
    assert.match(stop('s2').err, /^PULL REQUESTS OPEN/, 'it gave up on b');
    gh({ conclusion: 'success' });
    assert.equal(repo.git('switch', '-q', 'feature/b'), '');
    assert.match(acproof(['pr', 'wait']).err, /newer commits on the remote.*git pull --ff-only first/);
  });

  it('a conflict is the agent\'s; an update GitHub refuses is the human\'s; an outage is neither', async () => {
    assert.equal(stop().code, 2);
    gh({ refuse: true });
    merge(1);
    const refused = acproof(['pr', 'watch']);
    assert.equal(refused.code, 2);
    assert.match(refused.out, /GitHub refuses to update #2 \(feature\/b\) with main: .*HTTP 403/);

    // main changes b.txt too
    repo.git('fetch', '-q');
    repo.git('switch', '-q', '--detach', 'origin/main');
    repo.write('b.txt', 'other\n');
    repo.commit('other');
    repo.git('push', '-q', 'origin', 'HEAD:main');
    repo.git('switch', '-q', 'main');
    gh({ refuse: false, fail: 7 });
    const conflict = acproof(['pr', 'watch']);
    assert.equal(conflict.code, 1, conflict.out + conflict.err);
    assert.match(conflict.out, /GitHub does not answer; trying again until it does/);
    assert.match(conflict.out, /#2 \(feature\/b, [0-9a-f]{12}\) conflicts with main\. Fix it/);
    assert.match(stop('s2').err, /^CONFLICT: pull request #2 \(feature\/b, /);
  });
});

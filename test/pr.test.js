import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ACPROOF_ROOT, approvedFeature, makeRepo, stopInput, verifyAndPass } from './acproof.js';

const { sdk } = await import(join(ACPROOF_ROOT, 'src/sdk.js'));
const extension = (await import('../extension.js')).default(sdk);

const FAKE_GH = fileURLToPath(new URL('gh.js', import.meta.url));
const CONFIG = '.acproof/config.json';
const run = (id, conclusion, status = 'completed') => ({ id, name: 'acproof check', status, conclusion, html_url: `https://ci/runs/${id}` });

describe('the pr extension', () => {
  let repo;
  let remote;
  let bin;
  let ghState;
  beforeEach(() => {
    repo = makeRepo();
    remote = mkdtempSync(join(tmpdir(), 'acproof-pr-remote-'));
    spawnSync('git', ['init', '-q', '--bare', remote]);
    repo.git('remote', 'add', 'origin', remote);
    bin = mkdtempSync(join(tmpdir(), 'acproof-pr-bin-'));
    symlinkSync(FAKE_GH, join(bin, 'gh'));
    ghState = join(bin, 'state.json');
  });
  afterEach(() => {
    repo.cleanup();
    rmSync(remote, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  const env = () => ({ PATH: `${bin}:${process.env.PATH}`, FAKE_GH: ghState, ACPROOF_PR_POLL: '0', ACPROOF_PR_RETRY_MS: '1' });
  const gh = (state) => writeFileSync(ghState, JSON.stringify(state));
  const ghCalls = () => JSON.parse(readFileSync(ghState, 'utf8')).calls ?? [];
  const acproof = (args) => repo.acproof(args, { env: env() });
  const stop = (session = 's1') => repo.acproof(['hook'], { input: stopInput(repo, session) });
  const head = () => repo.git('rev-parse', 'HEAD');
  const pr = (...shas) => ({ number: 7, url: 'https://gh/pr/7', state: 'OPEN', commits: shas.map((oid) => ({ oid })) });

  /** The pr extension on, with settings; the search feature done on its branch and pushed. */
  function donePushed(settings = {}) {
    const add = acproof(['ext', 'add', 'pr']);
    assert.equal(add.code, 0, add.err);
    const config = JSON.parse(repo.read(CONFIG));
    config.extensions.pr = { ...config.extensions.pr, ...settings };
    repo.write(CONFIG, JSON.stringify(config, null, 2));
    repo.commit('pr extension');
    approvedFeature(repo);
    repo.git('switch', '-q', '-c', 'feature/search');
    repo.write('feature.txt', 'on\n');
    repo.commit('build');
    assert.equal(verifyAndPass(repo).code, 0);
    repo.commit('report');
    assert.equal(stop().code, 2, 'the core asks for the push first');
    repo.git('push', '-q', '-u', 'origin', 'HEAD');
  }

  /** A new commit that keeps the feature done (a progress note), pushed. */
  function pushNote(text) {
    repo.write('docs/features/search/progress.md', `## ${text}\n`);
    repo.commit(text);
    repo.git('push', '-q');
  }

  it('acproof ext add says what it needs, and adds to the setup and implement skills', () => {
    const r = acproof(['ext', 'add', 'pr']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /The GitHub CLI \(gh\) is installed: check it is logged in/);
    assert.match(r.out, /Make "acproof check" a required check on the base branch/);
    assert.match(acproof(['notes', 'implement']).out, /^## The pr extension\n\nAfter the push, open the PR;.*acproof pr wait.*pr-repair skill\..*acproof pr watch.*Never merge/s);
    assert.match(acproof(['notes', 'setup']).out, /gh auth status/);
  });

  it('the Stop hook asks once to wait for CI on a done, pushed HEAD, and not while acproof pr wait runs', () => {
    donePushed();
    const r = stop();
    assert.equal(r.code, 2);
    assert.match(r.err, /^CI NOT SEEN: search is done here and HEAD \([0-9a-f]{12}\) is pushed, but "acproof check" has not been seen to pass on it\./);
    assert.match(r.err, /Run `acproof pr wait` in the background \(Bash with run_in_background\)/);
    assert.equal(stop().code, 0, 'once per commit and session: an agent that cannot wait is not trapped');
    assert.equal(stop('s2').code, 2, 'a new session is asked again');
    writeFileSync(join(repo.dir, '.git/acproof-pr-wait.json'), JSON.stringify({ pid: process.pid, sha: head(), branch: 'feature/search' }));
    assert.equal(stop('s3').code, 0, 'acproof pr wait is running for HEAD: it wakes the agent');
    writeFileSync(join(repo.dir, '.git/acproof-pr-wait.json'), JSON.stringify({ pid: 999999, sha: head(), branch: 'feature/search' }));
    assert.equal(stop('s3').code, 2, 'a wait whose process is gone does not count');

    assert.equal(extension.waiting(sdk.loadProject(repo.dir)), null, 'a phase run moves on');
    writeFileSync(join(repo.dir, '.git/acproof-pr-wait.json'), JSON.stringify({ pid: process.pid, sha: head(), branch: 'feature/search' }));
    assert.equal(extension.waiting(sdk.loadProject(repo.dir)), `acproof pr wait on feature/search (${head().slice(0, 12)})`, 'a phase run waits');
    rmSync(join(repo.dir, '.git/acproof-pr-wait.json'));

    repo.write('docs/features/search/progress.md', '## not pushed\n');
    repo.commit('not pushed');
    assert.match(stop('s4').err, /^DONE HERE, NOT PUSHED/);
    assert.equal(stop('s4').code, 0, 'an unpushed HEAD: no wait for CI, which cannot see it');
  });

  it('in a phase run, asks once for the CI of a done feature the agent has gone on from', () => {
    assert.equal(acproof(['ext', 'add', 'pr']).code, 0);
    repo.write('docs/features/PLAN.md', '# Plan\n\n## Intent\n\nAn app.\n\n## Features\n\n### `a` A\n\nA.\n\n### `b` B\n\nB.\n');
    repo.commit('plan and pr');
    for (const id of ['a', 'b']) {
      repo.git('switch', '-q', '-c', `feature/${id}`, 'main');
      approvedFeature(repo, id);
    }
    const build = (id) => {
      repo.write('feature.txt', 'on\n');
      repo.commit('build');
      assert.equal(verifyAndPass(repo, id).code, 0);
      repo.commit('report');
      repo.git('push', '-q', '-u', 'origin', 'HEAD');
    };
    assert.equal(acproof(['start', '--phase', '0']).code, 0);
    build('a');
    const a = head();
    assert.equal(acproof(['start', 'b']).code, 0, 'without waiting for the CI of a');
    build('b');
    assert.match(stop().err, /^CI NOT SEEN: b is done here and HEAD/);
    const owed = stop();
    assert.equal(owed.code, 2);
    assert.match(owed.err, /^CI NOT SEEN: a is done here and feature\/a \([0-9a-f]{12}\) is pushed.*\nIt is not checked out: commit what is left here, then acproof start a first\.\nRun `acproof pr wait`/);
    assert.equal(stop().code, 0, 'each asked once: the agent is not trapped between the two');
    assert.equal(stop().code, 0);

    writeFileSync(join(repo.dir, '.git/acproof-pr.json'), JSON.stringify({ 'feature/a': { sha: a, pr: 7, result: 'red', conclusion: 'failure', run: 'https://ci/runs/1', reds: 1 } }));
    const red = extension.phaseStop(sdk.loadProject(repo.dir), { id: 'a', branch: 'feature/a', session: 's9' });
    assert.match(red, /^CI RED: "acproof check" failed on feature\/a \([0-9a-f]{12}\): https:\/\/ci\/runs\/1\nIt is not checked out/);
    writeFileSync(join(repo.dir, '.git/acproof-pr.json'), JSON.stringify({ 'feature/a': { sha: a, pr: 7, result: 'green' } }));
    assert.equal(extension.phaseStop(sdk.loadProject(repo.dir), { id: 'a', branch: 'feature/a', session: 's10' }), null);
  });

  it('leaves an unfinished, unpushed or local feature to the core', () => {
    acproof(['ext', 'add', 'pr']);
    repo.commit('pr');
    approvedFeature(repo);
    assert.equal(acproof(['start', 'search', '--build']).code, 0);
    assert.match(stop().err, /^NOT FINISHED/);
    repo.git('remote', 'remove', 'origin');
    repo.write('feature.txt', 'on\n');
    repo.commit('build');
    assert.equal(verifyAndPass(repo).code, 0);
    repo.commit('report');
    assert.equal(stop().code, 0, 'no remote: nothing to wait for');
  });

  it('acproof pr wait waits until the check exists and finishes on HEAD; passed ends the loop', () => {
    donePushed();
    gh({ pr: pr(head()), runs: { [head()]: [null, run(1, null, 'in_progress'), run(1, 'success')] } });
    const r = acproof(['pr', 'wait']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Waiting for "acproof check" on [0-9a-f]{12} \(pull request #7\) \.\.\.\n"acproof check" passed on [0-9a-f]{12} \(https:\/\/ci\/runs\/1\)\. Done: the human reviews and merges pull request #7\.\n$/);
    assert.equal(ghCalls().filter((c) => c.startsWith('api ')).length, 3, 'looked until it finished');
    assert.equal(stop().code, 0);
    assert.match(acproof(['pr', 'status']).out, /^HEAD: green \(success\), pull request #7, 0 failed runs of the check on it, 3 fixes allowed\./);
  });

  it('failed: prints the log and asks for a fix; each failed run on the PR counts, then it hands off and stops asking', () => {
    donePushed({ fixes: 1 });
    const first = head();
    gh({ pr: pr(first), runs: { [first]: [run(1, 'failure')] }, log: 'step 1\nAC-02 of login failed\n' });
    const r = acproof(['pr', 'wait']);
    assert.equal(r.code, 1);
    assert.match(r.out, /"acproof check" failed on [0-9a-f]{12}: https:\/\/ci\/runs\/1\n\nThe end of its failed steps' log \(all of it: gh run view --job 1 --log-failed\):\nstep 1\nAC-02 of login failed\n\nFix 1 of 1: follow the pr-repair skill\./);
    const red = stop();
    assert.equal(red.code, 2);
    assert.match(red.err, /^CI RED: "acproof check" failed on HEAD \([0-9a-f]{12}\): https:\/\/ci\/runs\/1\nFix 1 of 1: follow the pr-repair skill/);
    assert.equal(stop().code, 0, 'once per commit and session');

    pushNote('a fix');
    gh({ pr: pr(first, head()), runs: { [first]: [run(1, 'failure')], [head()]: [run(2, 'failure')] } });
    const again = acproof(['pr', 'wait']);
    assert.equal(again.code, 2);
    assert.match(again.out, /It failed 2 times on pull request #7, and the agent may push 1 fixes: hand it to the human \(pr-repair skill, "Hand off"\)\./);
    const off = stop();
    assert.equal(off.code, 2);
    assert.match(off.err, /^HAND OFF: "acproof check" on HEAD \([0-9a-f]{12}\) is the human's now: it failed 2 times on pull request #7, and the agent may push 1 fixes\./);
    assert.match(off.err, /"Blocked on" in docs\/features\/search\/progress\.md; push no more fixes/);

    pushNote('blocked on the human');
    assert.equal(stop('s2').code, 0, 'handed off: the loop is off on the branch');
    const config = JSON.parse(repo.read(CONFIG));
    config.extensions.pr.fixes = 3;
    repo.write(CONFIG, JSON.stringify(config));
    repo.git('commit', '-qam', 'the human allows more fixes');
    assert.equal(verifyAndPass(repo).code, 0);
    repo.commit('report');
    repo.git('push', '-q');
    assert.match(stop('s2').err, /^CI NOT SEEN/, 'more fixes allowed: the loop is on again');
  });

  it('a check that neither passed nor failed, or did not finish in time, is the human\'s', () => {
    donePushed({ timeoutMinutes: 0.0001 });
    gh({ pr: pr(head()), runs: { [head()]: [run(1, 'cancelled')] } });
    const cancelled = acproof(['pr', 'wait']);
    assert.equal(cancelled.code, 2);
    assert.match(cancelled.out, /"acproof check" ended cancelled on [0-9a-f]{12} \(https:\/\/ci\/runs\/1\), neither passed nor failed: hand it to the human/);
    assert.match(stop().err, /^HAND OFF: .* it ended cancelled\./);

    gh({ pr: pr(head()), runs: { [head()]: [run(2, null, 'queued')] } });
    const slow = acproof(['pr', 'wait']);
    assert.equal(slow.code, 2);
    assert.match(slow.out, /"acproof check" did not finish on [0-9a-f]{12} within 0\.0001 minutes: hand it to the human/);
    assert.match(stop('s2').err, /^HAND OFF: .* it did not finish in time\./);
  });

  it('acproof pr wait tries gh again itself when GitHub does not answer; after 5 tries it is the human\'s, never a fix', () => {
    donePushed();
    gh({ pr: pr(head()), runs: { [head()]: [run(1, 'success')] }, fail: 4 });
    const r = acproof(['pr', 'wait']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(ghCalls().map((c) => c.split(' ')[0]), ['pr', 'pr', 'pr', 'pr', 'pr', 'api'], 'four failures, the fifth try answers');

    pushNote('another commit');
    gh({ pr: pr(head()), runs: { [head()]: [run(2, 'failure')] }, apiDown: true });
    const down = acproof(['pr', 'wait']);
    assert.equal(down.code, 2);
    assert.match(down.out, /GitHub did not answer gh api repos\/\{owner\}\/\{repo\}\/commits\/[0-9a-f]+\/check-runs\?check_name=acproof%20check after 5 tries: HTTP 502: Bad Gateway[^\n]*\. Whether "acproof check" passed on [0-9a-f]{12} is unknown: hand it to the human/);
    assert.equal(ghCalls().filter((c) => c.startsWith('api ')).length, 5);
    assert.match(stop().err, /^HAND OFF: .* GitHub did not answer, so whether it passed is unknown\./);
    assert.match(acproof(['pr', 'status']).out, /^HEAD: unreachable, pull request #7, 0 failed runs/, 'not counted as a failure');

    gh({ pr: pr(head()), fail: 5 });
    const noPr = acproof(['pr', 'wait']);
    assert.equal(noPr.code, 2);
    assert.match(noPr.err, /GitHub did not answer gh pr view after 5 tries: HTTP 502.*Hand it to the human/);

    gh({ pr: null });
    acproof(['pr', 'wait']);
    assert.equal(ghCalls().length, 1, 'no pull request: a retry does not change it');
  });

  it('acproof pr wait refuses what CI cannot see, a missing pull request, a second wait, and bad settings', () => {
    donePushed();
    gh({ pr: null });
    const none = acproof(['pr', 'wait']);
    assert.equal(none.code, 1);
    assert.match(none.err, /no pull request found for feature\/search: open it \(gh pr create\)/);

    gh({ pr: { ...pr(head()), state: 'MERGED' } });
    assert.match(acproof(['pr', 'wait']).err, /pull request #7 is merged: there is nothing to wait for/);

    gh({ pr: pr(head()) });
    writeFileSync(join(repo.dir, '.git/acproof-pr-wait.json'), JSON.stringify({ pid: process.pid, sha: head(), branch: 'feature/search' }));
    assert.match(acproof(['pr', 'wait']).err, /acproof pr wait is already running \(pid \d+/);
    rmSync(join(repo.dir, '.git/acproof-pr-wait.json'));

    repo.write('docs/features/search/progress.md', '## not pushed\n');
    repo.commit('not pushed');
    const local = acproof(['pr', 'wait']);
    assert.equal(local.code, 1);
    assert.match(local.err, /is not on the remote: push it first/);

    // a PATH with git and nothing else: /usr/bin holds gh on CI runners
    const gitOnly = mkdtempSync(join(tmpdir(), 'acproof-pr-gitonly-'));
    symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), join(gitOnly, 'git'));
    const noGh = repo.acproof(['pr', 'wait'], { env: { PATH: gitOnly } });
    repo.git('push', '-q');
    assert.match(repo.acproof(['pr', 'wait'], { env: { PATH: gitOnly } }).err, /the GitHub CLI \(gh\) is not installed here/);
    rmSync(gitOnly, { recursive: true });
    assert.equal(noGh.code, 1);

    const config = JSON.parse(repo.read(CONFIG));
    config.extensions.pr.fixes = -1;
    repo.write(CONFIG, JSON.stringify(config));
    assert.match(acproof(['pr', 'wait']).err, /"fixes" in "extensions"\."pr" in \.acproof\/config\.json is how many fixes/);
  });
});

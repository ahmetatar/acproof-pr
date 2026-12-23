import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * The pr extension's work: wait for the required check on the pull request's head (acproof pr wait), and tell the Stop
 * hook what the agent still owes once the feature is done and pushed: the wait, a fix, or the hand-off to the human.
 *
 * Every GitHub read goes through the GitHub CLI (gh), in acproof pr wait only; the Stop hook reads the files it leaves
 * in the git folder and never the network:
 *   acproof-pr.json       per branch, the last result: { sha, pr, url, result, conclusion, run, reds, at, closed?, gaveUp? }
 *   acproof-pr-wait.json  the acproof pr wait running now: { pid, started, sha, branch, startedAt }
 *   acproof-pr-stop.json  what the Stop hook last asked: { session, asked: { <branch>: { sha, kind } } }, so it asks once
 *                         per commit and session
 * acproof pr watch (watch.js) keeps its own next to them.
 */

/** acproof's sdk (extension.js binds it before anything here runs). */
export let acproof;

/** @param {any} sdk acproof's sdk */
export function bind(sdk) {
  acproof = sdk;
}

/** The settings and their defaults: "extensions": { "pr": { ... } } in config.json. */
export const DEFAULTS = Object.freeze({ check: 'acproof check', fixes: 3, timeoutMinutes: 60 });

/** Seconds between two looks at the check (ACPROOF_PR_POLL overrides it). */
const POLL_SECONDS = 30;

/** A check run's conclusion: green lets the PR merge, red is the agent's to fix, anything else a human's. */
const GREEN = new Set(['success', 'neutral', 'skipped']);
const RED = new Set(['failure', 'timed_out']);

/**
 * How often acproof pr wait asks gh again when GitHub does not answer (a network error, an outage, a 5xx, a rate
 * limit), and the first pause between two tries in milliseconds (doubled after each; ACPROOF_PR_RETRY_MS overrides it).
 * Then the wait ends with exit 2: an outage is the human's, never a fix the agent tries.
 */
const GH_TRIES = 5;
const GH_RETRY_MS = 2000;

/** gh failures a retry does not change: not logged in (gh exits 4), no pull request, not found, refused. */
const PERMANENT = /no pull requests found|HTTP 40[134]\b|HTTP 422\b|gh auth login/i;

/** The log lines of a failed check shown to the agent: its end, where the failure is. */
const LOG_LINES = 150;

/**
 * The project's settings for the extension, checked.
 * @returns {{ check: string, fixes: number, timeoutMinutes: number }}
 */
export function settings(project) {
  const c = { ...DEFAULTS, ...project.extensionConfig('pr') };
  const where = `"extensions"."pr" in ${acproof.CONFIG_FILE}`;
  if (typeof c.check !== 'string' || !c.check.trim()) throw new acproof.AcproofError(`"check" in ${where} is the name of the required check to wait for, such as "acproof check".`);
  if (!Number.isInteger(c.fixes) || c.fixes < 0) throw new acproof.AcproofError(`"fixes" in ${where} is how many fixes the agent may push for one pull request (0 or more).`);
  if (typeof c.timeoutMinutes !== 'number' || !(c.timeoutMinutes > 0)) throw new acproof.AcproofError(`"timeoutMinutes" in ${where} is how long acproof pr wait waits for the check (minutes, more than 0).`);
  return { check: c.check, fixes: c.fixes, timeoutMinutes: c.timeoutMinutes };
}

/** A file in the git folder. */
export function gitFile(project, name) {
  const p = acproof.git(['rev-parse', '--git-path', name], project.root);
  return isAbsolute(p) ? p : join(project.root, p);
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Writes the file whole or not at all: a process killed halfway must not lose every branch's record. */
export function writeJson(file, value) {
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`);
  renameSync(temp, file);
}

/** Every branch's last result: { <branch>: record }. */
export function records(project) {
  return readJson(gitFile(project, 'acproof-pr.json')) ?? {};
}

/** Records a branch's result in place of its last one. */
export function recordResult(project, branch, record) {
  writeJson(gitFile(project, 'acproof-pr.json'), { ...records(project), [branch]: record });
}

/** The branches acproof pr watch looks after (watch.js), merged ones included until it ends. */
export function watched(project) {
  return readJson(gitFile(project, 'acproof-pr-watch.json'))?.branches ?? [];
}

/** The record of the last acproof pr watch, running or not. */
export function watchFile(project) {
  return gitFile(project, 'acproof-pr-watching.json');
}

/** Whether a result is the agent's to fix: red within the fixes allowed, or a conflict with the base. */
export function owesFix(r, s) {
  return !r.gaveUp && (r.result === 'conflict' || (r.result === 'red' && r.reds <= s.fixes));
}

/** Whether a result is the human's now. */
export function handedOff(r, s) {
  return r.result !== 'green' && !owesFix(r, s);
}

/** The branch's last result, or null. */
export function lastResult(project, branch) {
  return records(project)[branch] ?? null;
}

/** What ps says of a process, or null (no such process, or no ps here: Windows). UTC: the machine's zone may change. */
function ps(field, pid) {
  const r = spawnSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** When a process started (ms), or null when that cannot be told. */
function processStart(pid) {
  return Date.parse(`${ps('lstart', pid)} UTC`) || null;
}

/** This process, as running() finds it again: after a restart of the machine its pid may be another program's. */
export function selfRecord() {
  return { pid: process.pid, started: processStart(process.pid) };
}

/**
 * The pids above this process, up to the first one. They change when one of them ends: the Claude Code session is
 * among them, and without it nobody is woken when this process ends. Null when ps cannot tell.
 */
export function ancestors() {
  const out = [];
  for (let pid = process.pid; pid > 1;) {
    pid = Number(ps('ppid', pid));
    if (!pid) return out.length ? out : null;
    out.push(pid);
  }
  return out;
}

/** The acproof pr wait (or, with its file, watch) running now ({ pid, sha, branch }), or null. */
export function running(project, file = gitFile(project, 'acproof-pr-wait.json')) {
  const w = readJson(file);
  if (w?.endedAt) return null;
  if (!Number.isInteger(w?.pid) || w.pid <= 0) return null;
  try {
    process.kill(w.pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return null; // EPERM: alive, another user's
  }
  const started = w.started ? processStart(w.pid) : null;
  if (started && Math.abs(started - w.started) > 5000) return null; // the pid is another program's now
  return w;
}

/** How many commits a branch (default: the one checked out) is ahead of its upstream; null when never pushed. */
function ahead(project, branch = '') {
  try {
    return Number(acproof.git(['rev-list', '--count', `${branch}@{upstream}..${branch || 'HEAD'}`], project.root));
  } catch {
    return null;
  }
}

/** GitHub did not answer gh after every try: the human's (exit 2). */
export class Unreachable extends Error {}

/**
 * gh's output. A failure a retry may change is tried again, GH_TRIES times in all, with a growing pause; then it throws
 * Unreachable. Throws an AcproofError when gh is missing (exit 2) or fails in a way a retry does not change (exit 1).
 */
export function gh(project, args) {
  let pause = Number(process.env.ACPROOF_PR_RETRY_MS ?? GH_RETRY_MS);
  let why = '';
  for (let tries = 1; ; tries += 1) {
    const r = spawnSync('gh', args, { cwd: project.root, encoding: 'utf8', timeout: 120_000 });
    if (r.error?.code === 'ENOENT') {
      throw new acproof.AcproofError('the GitHub CLI (gh) is not installed here: the pr extension reads the pull request and its checks with it. Install it and log in (gh auth login).', acproof.EXIT.NEEDS_HUMAN);
    }
    if (r.status === 0 && !r.error) return r.stdout;
    why = (r.stderr || r.stdout || String(r.error ?? '')).trim();
    if (r.status === 4 || PERMANENT.test(why)) throw new acproof.AcproofError(`gh ${args.join(' ')} failed: ${why}`);
    if (tries >= GH_TRIES) throw new Unreachable(`GitHub did not answer gh ${args[0]} ${args[1]} after ${GH_TRIES} tries: ${why}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    pause *= 2;
  }
}

/** The latest run of the check on a commit, or null when it has none yet. */
export function latestRun(project, sha, check) {
  const data = JSON.parse(gh(project, ['api', `repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(check)}`]));
  const runs = (data.check_runs ?? []).filter((r) => r.name === check);
  return runs.sort((a, b) => b.id - a.id)[0] ?? null;
}

/** green, red or stopped (cancelled, needs action ...: a human's). */
export function verdict(conclusion) {
  if (GREEN.has(conclusion)) return 'green';
  if (RED.has(conclusion)) return 'red';
  return 'stopped';
}

/** The end of the failed steps' log, or null when gh cannot give it. */
export function failedLog(project, run) {
  try {
    const lines = gh(project, ['run', 'view', '--job', String(run.id), '--log-failed']).trimEnd().split('\n');
    return lines.slice(-LOG_LINES).join('\n');
  } catch {
    return null;
  }
}

/** How many of the pull request's commits before `sha` the check failed on. */
export function redsBefore(project, pr, sha, check) {
  let reds = 0;
  for (const { oid } of pr.commits ?? []) {
    if (oid === sha) continue;
    const earlier = latestRun(project, oid, check);
    if (earlier?.status === 'completed' && verdict(earlier.conclusion) === 'red') reds += 1;
  }
  return reds;
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * acproof pr wait: waits until the check finishes on HEAD, records the result and prints what comes next.
 * @returns {Promise<number>} 0 green; 1 red, the agent fixes it; 2 the human's (too many fixes, stopped, timed out,
 *   GitHub not answering after GH_TRIES tries)
 */
export async function wait(project) {
  const s = settings(project);
  const branch = acproof.git(['branch', '--show-current'], project.root);
  if (!branch) throw new acproof.AcproofError('HEAD is not on a branch: acproof pr wait waits for the pull request of the branch checked out.');
  const sha = acproof.git(['rev-parse', 'HEAD'], project.root);
  const short = sha.slice(0, 12);
  if (ahead(project) !== 0) throw new acproof.AcproofError(`${short} is not on the remote: push it first (git push -u origin HEAD); CI checks only what is pushed.`);
  if (acproof.git(['rev-parse', '@{upstream}'], project.root) !== sha) throw new acproof.AcproofError(`${branch} has newer commits on the remote than ${short}: git pull --ff-only first; the pull request's check runs on those.`);
  const other = running(project);
  if (other) throw new acproof.AcproofError(`acproof pr wait is already running (pid ${other.pid}, for ${String(other.sha).slice(0, 12)}): end your turn; you are woken when it ends.`);

  let pr;
  try {
    pr = JSON.parse(gh(project, ['pr', 'view', '--json', 'number,url,state,commits']));
  } catch (e) {
    if (e instanceof Unreachable) throw new acproof.AcproofError(`${e.message}. Hand it to the human: write it under "Blocked on" in progress.md, commit, and stop.`, acproof.EXIT.NEEDS_HUMAN);
    if (e instanceof acproof.AcproofError && e.code === acproof.EXIT.NEEDS_HUMAN) throw e;
    throw new acproof.AcproofError(`no pull request found for ${branch}: open it (gh pr create), then run acproof pr wait again. (${e.message})`);
  }
  if (pr.state !== 'OPEN') throw new acproof.AcproofError(`pull request #${pr.number} is ${String(pr.state).toLowerCase()}: there is nothing to wait for.`, acproof.EXIT.NEEDS_HUMAN);

  const waitFile = gitFile(project, 'acproof-pr-wait.json');
  const parents = ancestors();
  writeJson(waitFile, { ...selfRecord(), sha, branch, startedAt: new Date().toISOString() });
  let run;
  let timedOut = false;
  let unreachable = null;
  let reds = 0;
  try {
    acproof.print(`Waiting for "${s.check}" on ${short} (pull request #${pr.number}) ...`);
    const poll = 1000 * Number(process.env.ACPROOF_PR_POLL ?? POLL_SECONDS);
    const deadline = Date.now() + s.timeoutMinutes * 60_000;
    for (;;) {
      run = latestRun(project, sha, s.check);
      if (run?.status === 'completed') break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await sleep(poll);
      if (parents && ancestors()?.join() !== parents.join()) {
        acproof.print('The session that started this acproof pr wait is gone: nobody would be woken. The next session is asked for a new one.');
        return acproof.EXIT.NEEDS_HUMAN;
      }
    }
    reds = redsBefore(project, pr, sha, s.check);
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    unreachable = e.message;
  } finally {
    if (readJson(waitFile)?.pid === process.pid) rmSync(waitFile, { force: true });
  }

  const result = unreachable ? 'unreachable' : timedOut ? 'timeout' : verdict(run.conclusion);
  if (result === 'red') reds += 1;
  const record = {
    sha, pr: pr.number, url: pr.url, result, conclusion: result === 'unreachable' || timedOut ? null : run.conclusion, run: run?.html_url ?? null, reds,
    at: new Date().toISOString(),
  };
  recordResult(project, branch, record);

  if (result === 'green') {
    acproof.print(`"${s.check}" passed on ${short} (${run.html_url}). Done: the human reviews and merges pull request #${pr.number}.`);
    return acproof.EXIT.OK;
  }
  if (result === 'red') {
    const log = failedLog(project, run);
    acproof.print([
      `"${s.check}" failed on ${short}: ${run.html_url}`,
      ...(log ? ['', `The end of its failed steps' log (all of it: gh run view --job ${run.id} --log-failed):`, log, ''] : []),
      reds > s.fixes
        ? `It failed ${reds} times on pull request #${pr.number}, and the agent may push ${s.fixes} fixes: hand it to the human (pr-repair skill, "Hand off").`
        : `Fix ${reds} of ${s.fixes}: follow the pr-repair skill.`,
    ].join('\n'));
    return reds > s.fixes ? acproof.EXIT.NEEDS_HUMAN : acproof.EXIT.NOT_DONE;
  }
  if (unreachable) {
    acproof.print(`${unreachable}. Whether "${s.check}" passed on ${short} is unknown: hand it to the human (pr-repair skill, "Hand off").`);
    return acproof.EXIT.NEEDS_HUMAN;
  }
  acproof.print(timedOut
    ? `"${s.check}" did not finish on ${short} within ${s.timeoutMinutes} minutes: hand it to the human (pr-repair skill, "Hand off").`
    : `"${s.check}" ended ${run.conclusion} on ${short} (${run.html_url}), neither passed nor failed: hand it to the human (pr-repair skill, "Hand off").`);
  return acproof.EXIT.NEEDS_HUMAN;
}

/**
 * acproof pr status: the branch's last result and whether acproof pr wait is running.
 * @returns {number} 0
 */
export function status(project) {
  const branch = acproof.git(['branch', '--show-current'], project.root);
  const sha = acproof.git(['rev-parse', 'HEAD'], project.root);
  const w = running(project);
  const r = branch ? lastResult(project, branch) : null;
  const lines = [];
  if (w) lines.push(`acproof pr wait is running (pid ${w.pid}) for ${String(w.sha).slice(0, 12)}.`);
  const watching = running(project, watchFile(project));
  if (watching) lines.push(`acproof pr watch is running (pid ${watching.pid}), last look ${watching.seenAt}.`);
  if (!r) lines.push(`No result for ${branch || 'this HEAD'} yet.`);
  else {
    lines.push(`${r.sha === sha ? 'HEAD' : r.sha.slice(0, 12)}: ${r.result}${r.conclusion ? ` (${r.conclusion})` : ''}, pull request #${r.pr}, ${r.reds} failed run${r.reds === 1 ? '' : 's'} of the check on it, ${settings(project).fixes} fixes allowed.`);
    if (r.run) lines.push(r.run);
  }
  acproof.print(lines.join('\n'));
  return acproof.EXIT.OK;
}

/**
 * The Stop hook's question to the extension, once the core lets the agent stop: what it still owes for the PR. Asks
 * each thing once per commit and session, so an agent that cannot do it is not trapped. No network.
 * @param {any} project
 * @param {{ id: string, session: string, done: boolean, branch?: string }} at branch: the feature's, when it is not the
 *   one checked out (a phase run: phaseStop)
 * @returns {string | null}
 */
export function stopReason(project, { id, session, done, branch: other }) {
  if (!done || !acproof.git(['remote'], project.root)) return null;
  if (ahead(project, other) !== 0) return null; // not pushed: the core's push check asks for that
  const branch = other ?? acproof.git(['branch', '--show-current'], project.root);
  const local = acproof.git(['rev-parse', branch || 'HEAD'], project.root);
  // what the pull request has: acproof pr watch merges the base into it on GitHub, not here
  const sha = acproof.git(['rev-parse', `${branch}@{upstream}`], project.root);
  const behind = sha !== local;
  const at = other ? other : 'HEAD';
  if (running(project)?.sha === sha) return null; // it wakes the agent when it ends
  const s = settings(project);
  const r = lastResult(project, branch);
  if (r?.closed && (behind || r.sha === sha)) return null; // merged or closed
  if (behind && watched(project).includes(branch) && !(r?.sha === sha && owesFix(r, s))) return null; // acproof pr watch looks after it
  const progress = project.feature(id).progress;
  const short = sha.slice(0, 12);

  let kind;
  let message;
  if (r?.sha === sha) {
    if (r.result === 'green') return null;
    if (r.result === 'conflict') {
      kind = 'fix';
      message = [
        `CONFLICT: pull request #${r.pr} (${other ?? branch}, ${short}) cannot be merged into ${project.config.base} any more.`,
        `Follow the pr-repair skill: merge origin/${project.config.base} in, resolve, verify ${id} again, push, acproof pr wait.`,
      ];
    } else if (r.result === 'red' && r.reds <= s.fixes) {
      kind = 'fix';
      message = [
        `CI RED: "${s.check}" failed on ${at} (${short}): ${r.run}`,
        `Fix ${r.reds} of ${s.fixes}: follow the pr-repair skill (reproduce it here, fix the cause, verify ${id} again, push, acproof pr wait).`,
      ];
    } else {
      kind = 'handoff';
      const why = r.result === 'red'
        ? `it failed ${r.reds} times on pull request #${r.pr}, and the agent may push ${s.fixes} fixes`
        : r.result === 'timeout' ? 'it did not finish in time'
          : r.result === 'unreachable' ? 'GitHub did not answer, so whether it passed is unknown' : `it ended ${r.conclusion}`;
      message = [
        `HAND OFF: "${s.check}" on ${at} (${short}) is the human's now: ${why}.`,
        `Follow the pr-repair skill, "Hand off": a comment on pull request #${r.pr} and "Blocked on" in ${progress}; push no more fixes.`,
      ];
    }
  } else if (r && r.result !== 'green' && r.result !== 'conflict' && !(r.result === 'red' && r.reds <= s.fixes)) {
    return null; // handed off: the loop is off on this branch until acproof pr wait records another result
  } else {
    kind = 'wait';
    message = [
      `CI NOT SEEN: ${id} is done here and ${at} (${short}) is pushed, but "${s.check}" has not been seen to pass on it.`,
      'Run `acproof pr wait` in the background (Bash with run_in_background) and end your turn: you are woken when CI ends.',
      `If you cannot (no gh, no pull request), write why under "Blocked on" in ${progress}, commit, and stop again.`,
    ];
  }
  const askedFile = gitFile(project, 'acproof-pr-stop.json');
  const asked = readJson(askedFile);
  const before = asked?.session === session ? asked.asked ?? {} : {};
  if (before[branch]?.sha === sha && before[branch].kind === kind) return null;
  writeJson(askedFile, { session, asked: { ...before, [branch]: { sha, kind } } });
  if (behind) message.splice(1, 0, 'The branch has newer commits on the remote: git pull --ff-only on it first.');
  if (other) message.splice(1, 0, `It is not checked out: commit what is left here, then acproof start ${id} first.`);
  return message.join('\n');
}

/** Whether gh is installed here. */
export function hasGh() {
  return !spawnSync('gh', ['--version'], { encoding: 'utf8' }).error;
}

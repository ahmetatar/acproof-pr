import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * The pr extension's work: wait for the required check on the pull request's head (fw pr wait), and tell the Stop
 * hook what the agent still owes once the feature is done and pushed: the wait, a fix, or the hand-off to the human.
 *
 * Every GitHub read goes through the GitHub CLI (gh), in fw pr wait only; the Stop hook reads the files it leaves in
 * the git folder and never the network:
 *   fw-pr.json       per branch, the last result: { sha, pr, url, result, conclusion, run, reds, at }
 *   fw-pr-wait.json  the fw pr wait running now: { pid, sha, branch, startedAt }
 *   fw-pr-stop.json  what the Stop hook last asked: { session, sha, kind }, so it asks once per commit and session
 */

/** fw's sdk (extension.js binds it before anything here runs). */
let fw;

/** @param {any} sdk fw's sdk */
export function bind(sdk) {
  fw = sdk;
}

/** The settings and their defaults: "extensions": { "pr": { ... } } in config.json. */
export const DEFAULTS = Object.freeze({ check: 'fw check', fixes: 3, timeoutMinutes: 60 });

/** Seconds between two looks at the check (FW_PR_POLL overrides it). */
const POLL_SECONDS = 30;

/** A check run's conclusion: green lets the PR merge, red is the agent's to fix, anything else a human's. */
const GREEN = new Set(['success', 'neutral', 'skipped']);
const RED = new Set(['failure', 'timed_out']);

/**
 * How often fw pr wait asks gh again when GitHub does not answer (a network error, an outage, a 5xx, a rate limit), and
 * the first pause between two tries in milliseconds (doubled after each; FW_PR_RETRY_MS overrides it). Then the wait
 * ends with exit 2: an outage is the human's, never a fix the agent tries.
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
  const where = `"extensions"."pr" in ${fw.CONFIG_FILE}`;
  if (typeof c.check !== 'string' || !c.check.trim()) throw new fw.FwError(`"check" in ${where} is the name of the required check to wait for, such as "fw check".`);
  if (!Number.isInteger(c.fixes) || c.fixes < 0) throw new fw.FwError(`"fixes" in ${where} is how many fixes the agent may push for one pull request (0 or more).`);
  if (typeof c.timeoutMinutes !== 'number' || !(c.timeoutMinutes > 0)) throw new fw.FwError(`"timeoutMinutes" in ${where} is how long fw pr wait waits for the check (minutes, more than 0).`);
  return { check: c.check, fixes: c.fixes, timeoutMinutes: c.timeoutMinutes };
}

/** A file in the git folder. */
function gitFile(project, name) {
  const p = fw.git(['rev-parse', '--git-path', name], project.root);
  return isAbsolute(p) ? p : join(project.root, p);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value)}\n`);
}

/** The branch's last result, or null. */
export function lastResult(project, branch) {
  return readJson(gitFile(project, 'fw-pr.json'))?.[branch] ?? null;
}

/** The fw pr wait running now ({ pid, sha, branch }), or null. */
export function running(project) {
  const w = readJson(gitFile(project, 'fw-pr-wait.json'));
  if (!Number.isInteger(w?.pid) || w.pid <= 0) return null;
  try {
    process.kill(w.pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return null; // EPERM: alive, another user's
  }
  return w;
}

/** How many commits HEAD is ahead of its upstream; null when it has none (never pushed). */
function ahead(project) {
  try {
    return Number(fw.git(['rev-list', '--count', '@{upstream}..HEAD'], project.root));
  } catch {
    return null;
  }
}

/** GitHub did not answer gh after every try: the human's (exit 2). */
export class Unreachable extends Error {}

/**
 * gh's output. A failure a retry may change is tried again, GH_TRIES times in all, with a growing pause; then it throws
 * Unreachable. Throws an FwError when gh is missing (exit 2) or fails in a way a retry does not change (exit 1).
 */
function gh(project, args) {
  let pause = Number(process.env.FW_PR_RETRY_MS ?? GH_RETRY_MS);
  let why = '';
  for (let tries = 1; ; tries += 1) {
    const r = spawnSync('gh', args, { cwd: project.root, encoding: 'utf8', timeout: 120_000 });
    if (r.error?.code === 'ENOENT') {
      throw new fw.FwError('the GitHub CLI (gh) is not installed here: the pr extension reads the pull request and its checks with it. Install it and log in (gh auth login).', fw.EXIT.NEEDS_HUMAN);
    }
    if (r.status === 0 && !r.error) return r.stdout;
    why = (r.stderr || r.stdout || String(r.error ?? '')).trim();
    if (r.status === 4 || PERMANENT.test(why)) throw new fw.FwError(`gh ${args.join(' ')} failed: ${why}`);
    if (tries >= GH_TRIES) throw new Unreachable(`GitHub did not answer gh ${args[0]} ${args[1]} after ${GH_TRIES} tries: ${why}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    pause *= 2;
  }
}

/** The latest run of the check on a commit, or null when it has none yet. */
function latestRun(project, sha, check) {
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
function failedLog(project, run) {
  try {
    const lines = gh(project, ['run', 'view', '--job', String(run.id), '--log-failed']).trimEnd().split('\n');
    return lines.slice(-LOG_LINES).join('\n');
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * fw pr wait: waits until the check finishes on HEAD, records the result and prints what comes next.
 * @returns {Promise<number>} 0 green; 1 red, the agent fixes it; 2 the human's (too many fixes, stopped, timed out,
 *   GitHub not answering after GH_TRIES tries)
 */
export async function wait(project) {
  const s = settings(project);
  const branch = fw.git(['branch', '--show-current'], project.root);
  if (!branch) throw new fw.FwError('HEAD is not on a branch: fw pr wait waits for the pull request of the branch checked out.');
  const sha = fw.git(['rev-parse', 'HEAD'], project.root);
  const short = sha.slice(0, 12);
  if (ahead(project) !== 0) throw new fw.FwError(`${short} is not on the remote: push it first (git push -u origin HEAD); CI checks only what is pushed.`);
  const other = running(project);
  if (other) throw new fw.FwError(`fw pr wait is already running (pid ${other.pid}, for ${String(other.sha).slice(0, 12)}): end your turn; you are woken when it ends.`);

  let pr;
  try {
    pr = JSON.parse(gh(project, ['pr', 'view', '--json', 'number,url,state,commits']));
  } catch (e) {
    if (e instanceof Unreachable) throw new fw.FwError(`${e.message}. Hand it to the human: write it under "Blocked on" in progress.md, commit, and stop.`, fw.EXIT.NEEDS_HUMAN);
    if (e instanceof fw.FwError && e.code === fw.EXIT.NEEDS_HUMAN) throw e;
    throw new fw.FwError(`no pull request found for ${branch}: open it (gh pr create), then run fw pr wait again. (${e.message})`);
  }
  if (pr.state !== 'OPEN') throw new fw.FwError(`pull request #${pr.number} is ${String(pr.state).toLowerCase()}: there is nothing to wait for.`, fw.EXIT.NEEDS_HUMAN);

  const waitFile = gitFile(project, 'fw-pr-wait.json');
  writeJson(waitFile, { pid: process.pid, sha, branch, startedAt: new Date().toISOString() });
  let run;
  let timedOut = false;
  let unreachable = null;
  let reds = 0;
  try {
    fw.print(`Waiting for "${s.check}" on ${short} (pull request #${pr.number}) ...`);
    const poll = 1000 * Number(process.env.FW_PR_POLL ?? POLL_SECONDS);
    const deadline = Date.now() + s.timeoutMinutes * 60_000;
    for (;;) {
      run = latestRun(project, sha, s.check);
      if (run?.status === 'completed') break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await sleep(poll);
    }
    for (const { oid } of pr.commits ?? []) {
      if (oid === sha) continue;
      const earlier = latestRun(project, oid, s.check);
      if (earlier?.status === 'completed' && verdict(earlier.conclusion) === 'red') reds += 1;
    }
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
  const recordFile = gitFile(project, 'fw-pr.json');
  writeJson(recordFile, { ...readJson(recordFile), [branch]: record });

  if (result === 'green') {
    fw.print(`"${s.check}" passed on ${short} (${run.html_url}). Done: the human reviews and merges pull request #${pr.number}.`);
    return fw.EXIT.OK;
  }
  if (result === 'red') {
    const log = failedLog(project, run);
    fw.print([
      `"${s.check}" failed on ${short}: ${run.html_url}`,
      ...(log ? ['', `The end of its failed steps' log (all of it: gh run view --job ${run.id} --log-failed):`, log, ''] : []),
      reds > s.fixes
        ? `It failed ${reds} times on pull request #${pr.number}, and the agent may push ${s.fixes} fixes: hand it to the human (pr-repair skill, "Hand off").`
        : `Fix ${reds} of ${s.fixes}: follow the pr-repair skill.`,
    ].join('\n'));
    return reds > s.fixes ? fw.EXIT.NEEDS_HUMAN : fw.EXIT.NOT_DONE;
  }
  if (unreachable) {
    fw.print(`${unreachable}. Whether "${s.check}" passed on ${short} is unknown: hand it to the human (pr-repair skill, "Hand off").`);
    return fw.EXIT.NEEDS_HUMAN;
  }
  fw.print(timedOut
    ? `"${s.check}" did not finish on ${short} within ${s.timeoutMinutes} minutes: hand it to the human (pr-repair skill, "Hand off").`
    : `"${s.check}" ended ${run.conclusion} on ${short} (${run.html_url}), neither passed nor failed: hand it to the human (pr-repair skill, "Hand off").`);
  return fw.EXIT.NEEDS_HUMAN;
}

/**
 * fw pr status: the branch's last result and whether fw pr wait is running.
 * @returns {number} 0
 */
export function status(project) {
  const branch = fw.git(['branch', '--show-current'], project.root);
  const sha = fw.git(['rev-parse', 'HEAD'], project.root);
  const w = running(project);
  const r = branch ? lastResult(project, branch) : null;
  const lines = [];
  if (w) lines.push(`fw pr wait is running (pid ${w.pid}) for ${String(w.sha).slice(0, 12)}.`);
  if (!r) lines.push(`No result for ${branch || 'this HEAD'} yet.`);
  else {
    lines.push(`${r.sha === sha ? 'HEAD' : r.sha.slice(0, 12)}: ${r.result}${r.conclusion ? ` (${r.conclusion})` : ''}, pull request #${r.pr}, ${r.reds} failed run${r.reds === 1 ? '' : 's'} of the check on it, ${settings(project).fixes} fixes allowed.`);
    if (r.run) lines.push(r.run);
  }
  fw.print(lines.join('\n'));
  return fw.EXIT.OK;
}

/**
 * The Stop hook's question to the extension, once the core lets the agent stop: what it still owes for the PR. Asks
 * each thing once per commit and session, so an agent that cannot do it is not trapped. No network.
 * @param {any} project
 * @param {{ id: string, session: string, done: boolean }} at
 * @returns {string | null}
 */
export function stopReason(project, { id, session, done }) {
  if (!done || !fw.git(['remote'], project.root)) return null;
  if (ahead(project) !== 0) return null; // not pushed: the core's push check asks for that
  const sha = fw.git(['rev-parse', 'HEAD'], project.root);
  const branch = fw.git(['branch', '--show-current'], project.root);
  if (running(project)?.sha === sha) return null; // it wakes the agent when it ends
  const s = settings(project);
  const r = lastResult(project, branch);
  const progress = project.feature(id).progress;
  const short = sha.slice(0, 12);

  let kind;
  let message;
  if (r?.sha === sha) {
    if (r.result === 'green') return null;
    if (r.result === 'red' && r.reds <= s.fixes) {
      kind = 'fix';
      message = [
        `CI RED: "${s.check}" failed on HEAD (${short}): ${r.run}`,
        `Fix ${r.reds} of ${s.fixes}: follow the pr-repair skill (reproduce it here, fix the cause, verify ${id} again, push, fw pr wait).`,
      ];
    } else {
      kind = 'handoff';
      const why = r.result === 'red'
        ? `it failed ${r.reds} times on pull request #${r.pr}, and the agent may push ${s.fixes} fixes`
        : r.result === 'timeout' ? 'it did not finish in time'
          : r.result === 'unreachable' ? 'GitHub did not answer, so whether it passed is unknown' : `it ended ${r.conclusion}`;
      message = [
        `HAND OFF: "${s.check}" on HEAD (${short}) is the human's now: ${why}.`,
        `Follow the pr-repair skill, "Hand off": a comment on pull request #${r.pr} and "Blocked on" in ${progress}; push no more fixes.`,
      ];
    }
  } else if (r && r.result !== 'green' && !(r.result === 'red' && r.reds <= s.fixes)) {
    return null; // handed off: the loop is off on this branch until fw pr wait records another result
  } else {
    kind = 'wait';
    message = [
      `CI NOT SEEN: ${id} is done here and HEAD (${short}) is pushed, but "${s.check}" has not been seen to pass on it.`,
      'Run `fw pr wait` in the background (Bash with run_in_background) and end your turn: you are woken when CI ends.',
      `If you cannot (no gh, no pull request), write why under "Blocked on" in ${progress}, commit, and stop again.`,
    ];
  }
  const askedFile = gitFile(project, 'fw-pr-stop.json');
  const asked = readJson(askedFile);
  if (asked?.session === session && asked.sha === sha && asked.kind === kind) return null;
  writeJson(askedFile, { session, sha, kind });
  return message.join('\n');
}

/** Whether gh is installed here. */
export function hasGh() {
  return !spawnSync('gh', ['--version'], { encoding: 'utf8' }).error;
}

import { rmSync } from 'node:fs';
import {
  Unreachable, acproof, ancestors, failedLog, gh, gitFile, handedOff, latestRun, owesFix, readJson, records, recordResult, redsBefore, running,
  selfRecord, settings, sleep, stopReason, verdict, watchFile, watched, writeJson,
} from './pr.js';

/**
 * acproof pr watch: once a phase's pull requests wait for the human's merge, keeps them mergeable. After each merge it
 * fast-forwards the local base, merges the base into the ones still open (on GitHub, never here) and watches the
 * required check on the result. It ends when none is open (0), when the agent has something to fix (1: red, a
 * conflict), or when only a human can go on (2).
 *
 * It may be killed at any moment (a crash, a closed session, a machine that shuts down). So it keeps no state it could
 * lose: every look reads GitHub again, an update is one request GitHub carries out whole or not at all, and what is on
 * disk only says which branches to look at. The Stop hook (pending) asks for a new one while it is not running, in
 * whatever session comes next.
 *   acproof-pr-watch.json        { branches }: whose pull requests to watch, until each is merged or closed
 *   acproof-pr-watching.json     the last acproof pr watch: { pid, started, startedAt, seenAt, endedAt? }
 *   acproof-pr-watch-asked.json  how often the Stop hook asked with nothing changed: { session, key, count, run }
 */

/** Seconds between two looks (ACPROOF_PR_WATCH_POLL overrides it). */
const POLL_SECONDS = 60;
/** GitHub makes the merge commit a while after it takes the request: how long before it is asked again (ms). */
const UPDATE_GRACE = 2 * 60_000;
/** How often GitHub may refuse to update a pull request at one head before it is the human's. */
const UPDATE_TRIES = 3;
/** How often the Stop hook asks for a watch while nothing changes; one that stayed up this long (ms) starts it over. */
const ASKS = 3;
const STAYED_UP = 10 * 60_000;

/** The branches whose pull request is still open as far as is known here. */
function openBranches(project) {
  const all = records(project);
  return watched(project).filter((b) => all[b]?.pr && !all[b].closed);
}

/** Runs git; null when it fails (a lock another git holds, no network): the next look tries again. */
function tryGit(project, args) {
  try {
    return acproof.git(args, project.root);
  } catch {
    return null;
  }
}

/** phaseEnd: the pull requests of the phase's done features are watched from now on. */
export function phaseEnd(project, { features }) {
  const all = records(project);
  const open = features.map((f) => f.branch).filter((b) => all[b]?.pr && !all[b].closed);
  if (!open.length) return;
  writeJson(gitFile(project, 'acproof-pr-watch.json'), { branches: [...new Set([...openBranches(project), ...open])] });
}

/**
 * The pending hook: a fix an open pull request needs, else a watch while none runs. No network.
 * @returns {string | null}
 */
export function pending(project, { session }) {
  if (!watched(project).length) return null;
  const open = openBranches(project);
  if (!open.length) {
    rmSync(gitFile(project, 'acproof-pr-watch.json'), { force: true });
    return null;
  }
  if (running(project, watchFile(project))) return null; // it wakes the agent when it ends
  const s = settings(project);
  const all = records(project);

  for (const branch of open) {
    if (!owesFix(all[branch], s)) continue;
    const id = branch.slice(project.config.featureBranch.length);
    const checkedOut = acproof.git(['branch', '--show-current'], project.root) === branch;
    const reason = stopReason(project, { id, session, done: true, branch: checkedOut ? undefined : branch });
    if (reason) return reason;
    // asked before, and the agent stopped without a new push: it gave up, so the others are not held up by this one
    recordResult(project, branch, { ...all[branch], gaveUp: true });
  }

  const askedFile = gitFile(project, 'acproof-pr-watch-asked.json');
  const last = readJson(watchFile(project));
  const now = records(project);
  const key = JSON.stringify(open.map((b) => [b, now[b].sha, now[b].result]));
  const asked = readJson(askedFile);
  const stayedUp = last && last.startedAt !== asked?.run && Date.parse(last.seenAt) - Date.parse(last.startedAt) >= STAYED_UP;
  const count = asked?.session === session && asked.key === key && !stayedUp ? asked.count : 0;
  if (count >= ASKS) return null;
  writeJson(askedFile, { session, key, count: count + 1, run: last?.startedAt ?? null });

  const base = acproof.returnToBase(project);
  const prs = open.map((b) => `#${now[b].pr}`).join(', ');
  return [
    `PULL REQUESTS OPEN: ${prs} wait${open.length === 1 ? 's' : ''} for the human's merge, and nothing keeps ${open.length === 1 ? 'it' : 'them'} up to date with ${project.config.base}.`,
    ...(base ? [`(${base} is checked out again.)`] : []),
    ...(last && !last.endedAt ? [`The last acproof pr watch (started ${last.startedAt}) was cut off. Nothing is lost: a new one reads everything from GitHub.`] : []),
    'Run `acproof pr watch` in the background (Bash with run_in_background), tell the human which pull requests are ready to merge, and end your turn: you are woken when there is something to do.',
    ...(count + 1 === ASKS ? [`This is the last time it is asked for. If it does not stay up, tell the human why, and that GitHub's "Update branch" button on each pull request does the same.`] : []),
  ].join('\n');
}

/**
 * acproof pr watch.
 * @returns {Promise<number>} 0 none left open; 1 the agent fixes one; 2 the human's
 */
export async function watch(project) {
  const s = settings(project);
  if (!openBranches(project).length) {
    acproof.print('No pull request to watch: a phase run (acproof start --phase) leaves its open ones here when it ends.');
    return acproof.EXIT.OK;
  }
  const file = watchFile(project);
  const other = running(project, file);
  if (other) throw new acproof.AcproofError(`acproof pr watch is already running (pid ${other.pid}): one is enough for the repository.`);
  const parents = ancestors();
  const me = { ...selfRecord(), startedAt: new Date().toISOString() };
  const mine = () => readJson(file)?.pid === process.pid;
  const beat = (more) => writeJson(file, { ...me, seenAt: new Date().toISOString(), ...more });
  const state = { said: new Set(), based: new Set(), asked: new Map(), refused: new Map(), since: new Map() };
  const pause = 1000 * Number(process.env.ACPROOF_PR_WATCH_POLL ?? POLL_SECONDS);

  beat();
  acproof.print(`Watching ${openBranches(project).map((b) => `#${records(project)[b].pr}`).join(', ')} ...`);
  try {
    for (;;) {
      const code = look(project, s, state);
      if (code !== null) return code;
      await sleep(pause);
      if (!mine()) {
        acproof.print('Another acproof pr watch took over.');
        return acproof.EXIT.OK;
      }
      if (parents && ancestors()?.join() !== parents.join()) {
        acproof.print('The session that started this acproof pr watch is gone: nobody would be woken. The next session is asked for a new one.');
        return acproof.EXIT.NEEDS_HUMAN;
      }
      beat();
    }
  } finally {
    if (mine()) beat({ endedAt: new Date().toISOString() });
  }
}

/** One look at every open pull request. GitHub not answering is not an end: a watch lasts days, networks do not. */
function look(project, s, state) {
  const say = (line) => {
    if (!state.said.has(line)) acproof.print(line);
    state.said.add(line);
  };
  try {
    return lookOnce(project, s, state, say);
  } catch (e) {
    if (e instanceof Unreachable || /rate limit/i.test(e.message)) {
      say(`GitHub does not answer; trying again until it does. (${e.message})`);
      return null;
    }
    if (!(e instanceof acproof.AcproofError)) throw e;
    acproof.print(`acproof pr watch cannot go on: ${e.message}. Tell the human.`);
    return acproof.EXIT.NEEDS_HUMAN;
  }
}

function lookOnce(project, s, state, say) {
  const open = [];
  for (const branch of openBranches(project)) {
    const r = records(project)[branch];
    const pr = JSON.parse(gh(project, ['pr', 'view', String(r.pr), '--json', 'number,url,state,headRefOid,baseRefName,mergeable,commits']));
    if (pr.state === 'OPEN') open.push({ branch, pr });
    else {
      recordResult(project, branch, { ...r, closed: pr.state.toLowerCase() });
      acproof.print(`#${pr.number} (${branch}) was ${pr.state.toLowerCase()}.`);
    }
  }

  const { base } = project.config;
  const { updated, problem } = acproof.updateBase(project);
  if (updated) acproof.print(`Updated the local ${base}: ${updated} commit${updated === 1 ? '' : 's'}.`);
  if (problem) say(`The local ${base} was not updated (${problem}).`);
  if (!open.length) {
    rmSync(gitFile(project, 'acproof-pr-watch.json'), { force: true });
    acproof.print('Every watched pull request is merged or closed. Tell the human; the next phase can start.');
    return acproof.EXIT.OK;
  }

  for (const { branch, pr } of open) {
    const code = lookAt(project, s, state, branch, pr);
    if (code !== null) return code;
  }
  return null;
}

/** One open pull request: brought up to date with the base, then its check. An exit code, or null to go on. */
function lookAt(project, s, state, branch, pr) {
  const { base, featureBranch } = project.config;
  const id = branch.slice(featureBranch.length);
  const sha = pr.headRefOid;
  const short = sha.slice(0, 12);
  const known = records(project)[branch];
  const r = known.sha === sha ? known : null;
  const record = (result, run = null, reds = r?.reds ?? 0) => recordResult(project, branch, {
    sha, pr: pr.number, url: pr.url, result, conclusion: run?.conclusion ?? null, run: run?.html_url ?? null, reds, at: new Date().toISOString(),
  });
  const fix = `Fix it: commit what is left here, acproof start ${id}, git pull --ff-only, then the pr-repair skill.`;

  // the head's commit here, for the ancestry below and so the Stop hook sees what GitHub has on the branch
  if (tryGit(project, ['cat-file', '-e', `${sha}^{commit}`]) === null || tryGit(project, ['rev-parse', `refs/remotes/origin/${branch}`]) !== sha) {
    if (tryGit(project, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]) === null) return null;
  }

  if (r?.result === 'red' && owesFix(r, s)) {
    acproof.print(`"${s.check}" failed on #${pr.number} (${branch}, ${short}): ${r.run}\n${fix}`);
    return acproof.EXIT.NOT_DONE;
  }
  if (r?.result === 'conflict' && r.gaveUp && pr.mergeable !== 'MERGEABLE') return null;
  if (r && r.result !== 'conflict' && handedOff(r, s)) {
    const run = latestRun(project, sha, s.check); // a human may have run it again
    if (run?.status !== 'completed' || verdict(run.conclusion) !== 'green') return null;
    record('green', run);
  }

  const baseSha = tryGit(project, ['rev-parse', `refs/remotes/origin/${base}`]);
  if (baseSha && pr.baseRefName === base && !state.based.has(`${sha} ${baseSha}`)) {
    if (tryGit(project, ['merge-base', '--is-ancestor', baseSha, sha]) !== null) state.based.add(`${sha} ${baseSha}`);
    else if (pr.mergeable === 'CONFLICTING') return conflict();
    else return update();
  }

  if (records(project)[branch].sha === sha && records(project)[branch].result === 'green') return null;
  const run = latestRun(project, sha, s.check);
  if (run?.status !== 'completed') {
    if (!state.since.has(sha)) state.since.set(sha, Date.now());
    if (Date.now() - state.since.get(sha) < s.timeoutMinutes * 60_000) return null;
    record('timeout');
    acproof.print(`"${s.check}" did not finish on #${pr.number} (${branch}, ${short}) within ${s.timeoutMinutes} minutes: hand it to the human (pr-repair skill, "Hand off").`);
    return acproof.EXIT.NEEDS_HUMAN;
  }
  const result = verdict(run.conclusion);
  if (result === 'green') {
    record('green', run, known.reds ?? 0);
    acproof.print(`#${pr.number} (${branch}) is up to date with ${base} and passed: ready to merge.`);
    return null;
  }
  if (result === 'stopped') {
    record('stopped', run);
    acproof.print(`"${s.check}" ended ${run.conclusion} on #${pr.number} (${branch}, ${short}), neither passed nor failed: hand it to the human (pr-repair skill, "Hand off").`);
    return acproof.EXIT.NEEDS_HUMAN;
  }
  const reds = redsBefore(project, pr, sha, s.check) + 1;
  record('red', run, reds);
  const log = failedLog(project, run);
  const mayFix = reds <= s.fixes;
  acproof.print([
    `"${s.check}" failed on #${pr.number} (${branch}, ${short}): ${run.html_url}`,
    ...(log ? ['', `The end of its failed steps' log (all of it: gh run view --job ${run.id} --log-failed):`, log, ''] : []),
    mayFix ? `Fix ${reds} of ${s.fixes}. ${fix}` : `It failed ${reds} times, and the agent may push ${s.fixes} fixes: hand it to the human (pr-repair skill, "Hand off").`,
  ].join('\n'));
  return mayFix ? acproof.EXIT.NOT_DONE : acproof.EXIT.NEEDS_HUMAN;

  function conflict() {
    record('conflict');
    acproof.print(`#${pr.number} (${branch}, ${short}) conflicts with ${base}. ${fix}`);
    return acproof.EXIT.NOT_DONE;
  }

  function update() {
    if (Date.now() - (state.asked.get(sha) ?? -Infinity) < UPDATE_GRACE) return null;
    try {
      gh(project, ['api', '-X', 'PUT', `repos/{owner}/{repo}/pulls/${pr.number}/update-branch`, '-f', `expected_head_sha=${sha}`]);
    } catch (e) {
      if (e instanceof Unreachable || /rate limit/i.test(e.message)) throw e;
      if (/conflict/i.test(e.message)) return conflict();
      const refused = (state.refused.get(sha) ?? 0) + 1; // someone may have pushed meanwhile: the next look sees it
      state.refused.set(sha, refused);
      if (refused < UPDATE_TRIES) return null;
      acproof.print(`GitHub refuses to update #${pr.number} (${branch}) with ${base}: ${e.message}. Tell the human.`);
      return acproof.EXIT.NEEDS_HUMAN;
    }
    state.asked.set(sha, Date.now());
    acproof.print(`${base} moved: #${pr.number} (${branch}) is being updated with it; its check runs again.`);
    return null;
  }
}

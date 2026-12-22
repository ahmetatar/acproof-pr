import { DEFAULTS, bind, hasGh, running, settings, status, stopReason, wait } from './src/pr.js';

/**
 * The pr extension: the run does not end at the push. Once the feature is done and pushed, the Stop hook keeps the
 * agent on its pull request until the required check ("acproof check") passes on its head: the agent waits for it
 * (acproof pr wait, in the background), fixes what fails and pushes again, at most "fixes" times; then it hands the PR
 * to the human. The agent never merges. Everything runs on the agent's machine; CI runs no agent.
 */

/** The acproof extension API it is written for. */
export const api = 1;

/** The extension, given acproof's sdk. */
export default (sdk) => {
  bind(sdk);
  return extension(sdk);
};

const extension = (sdk) => ({
  name: 'pr',
  summary: 'after the push: wait for CI on the PR, fix and push again, then hand it to the human',

  commands: [{
    name: 'pr',
    summary: 'The pull request\'s required check: wait for it on HEAD, or show the last result',
    usage: 'acproof pr <wait|status>',
    description: [
      'The feature\'s pull request, after the push (needs the GitHub CLI, gh, logged in).',
      '',
      `  wait    waits until the required check ("check", default "${DEFAULTS.check}") finishes on HEAD,`,
      '          which must be pushed and have an open pull request, records the result and prints',
      '          what comes next: exit 0 passed; 1 failed, the agent fixes it (pr-repair skill);',
      `          2 the human's: failed more than "fixes" times (default ${DEFAULTS.fixes}) on the pull request,`,
      `          neither passed nor failed, not done within "timeoutMinutes" (default ${DEFAULTS.timeoutMinutes}),`,
      '          or GitHub did not answer gh after 5 tries (acproof pr wait tries again itself).',
      '          The agent runs it in the background (Bash with run_in_background) and ends its turn.',
      '  status  the branch\'s last result, and whether acproof pr wait is running.',
      '',
      'Settings: "extensions": { "pr": { "check", "fixes", "timeoutMinutes" } } in config.json.',
    ],
    options: {},
    run({ positionals, cwd }) {
      const [sub] = positionals;
      if (sub !== 'wait' && sub !== 'status') throw new sdk.UsageError(`a subcommand is needed (wait, status). Usage: acproof pr <wait|status>`);
      const project = sdk.loadProject(cwd);
      return sub === 'wait' ? wait(project) : status(project);
    },
  }],

  stop: stopReason,
  phaseStop: (project, at) => stopReason(project, { ...at, done: true }),

  waiting(project) {
    const w = running(project);
    return w ? `acproof pr wait on ${w.branch} (${w.sha.slice(0, 12)})` : null;
  },

  check(project) {
    settings(project);
    return { problems: [], notes: [] };
  },

  notes: {
    setup: `The pr extension keeps the agent on the feature's pull request after the push. It needs: the required check on the base branch (by default the job "acproof check" of ci.acproof.yml; another name goes in "check" of the pr extension's settings), and the GitHub CLI (gh), logged in, where the agent runs (gh auth status).`,
    implement: `After the push, open the PR; the run then goes on until CI decides. When the Stop hook asks, run \`acproof pr wait\` in the background (Bash with run_in_background) and end your turn; you are woken when it ends. Failed: the pr-repair skill. Never merge, and never change what CI runs.`,
  },

  onAdd() {
    return [
      hasGh() ? 'The GitHub CLI (gh) is installed: check it is logged in (gh auth status).' : 'The GitHub CLI (gh) is not installed here: install it and log in (gh auth login); acproof pr wait needs it.',
      `Make "${DEFAULTS.check}" a required check on the base branch; another name: "check" in the pr extension's settings.`,
    ];
  },
});

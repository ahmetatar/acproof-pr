import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The tests run against a checkout of acproof: ACPROOF_ROOT, or ../acproof next to this repository. Its test helpers
 * make throwaway projects; makeRepo here also installs this extension in them as Claude Code would (its plugin).
 */
const HERE = fileURLToPath(new URL('..', import.meta.url));
export const ACPROOF_ROOT = resolve(process.env.ACPROOF_ROOT || join(HERE, '../acproof'));
if (!existsSync(join(ACPROOF_ROOT, 'src/sdk.js'))) throw new Error(`no acproof checkout at ${ACPROOF_ROOT}: set ACPROOF_ROOT`);

const helpers = await import(pathToFileURL(join(ACPROOF_ROOT, 'test/helpers.js')).href);

/** A project with acproof set up and this extension installed (not on). */
export function makeRepo(options) {
  const repo = helpers.makeRepo(options);
  mkdirSync(join(repo.claudeConfig, 'plugins'), { recursive: true });
  writeFileSync(join(repo.claudeConfig, 'plugins/installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'acproof-pr@acproof': [{ scope: 'user', installPath: HERE, version: '1.0.0' }] },
  }));
  return repo;
}

export const { approvedFeature, verifyAndPass, stopInput } = helpers;

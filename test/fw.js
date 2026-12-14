import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The tests run against a checkout of fw: FW_ROOT, or ../feature-workflow next to this repository. Its test helpers
 * make throwaway projects; makeRepo here also installs this extension in them as Claude Code would (its plugin).
 */
const HERE = fileURLToPath(new URL('..', import.meta.url));
export const FW_ROOT = resolve(process.env.FW_ROOT || join(HERE, '../feature-workflow'));
if (!existsSync(join(FW_ROOT, 'src/sdk.js'))) throw new Error(`no fw checkout at ${FW_ROOT}: set FW_ROOT`);

const helpers = await import(pathToFileURL(join(FW_ROOT, 'test/helpers.js')).href);

/** A project with fw set up and this extension installed (not on). */
export function makeRepo(options) {
  const repo = helpers.makeRepo(options);
  mkdirSync(join(repo.claudeConfig, 'plugins'), { recursive: true });
  writeFileSync(join(repo.claudeConfig, 'plugins/installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'fw-pr@feature-workflow': [{ scope: 'user', installPath: HERE, version: '1.0.0' }] },
  }));
  return repo;
}

export const { approvedFeature, verifyAndPass, stopInput } = helpers;

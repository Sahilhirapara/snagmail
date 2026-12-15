// `npm test` entry point. Lists the test files itself because `node --test <dir>` and globs find 0 tests on Node 20 / Windows.
import { spawnSync } from 'node:child_process';
import { testFiles } from './discover.mjs';

const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...testFiles()], { stdio: 'inherit' });
process.exit(r.status ?? 1);

import { readdirSync } from 'node:fs';

/** Every test file, discovered from disk: nothing to keep in sync by hand. */
export const testFiles = () =>
  readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.ts')).sort().map((f) => 'test/' + f);

import { readFileSync } from 'node:fs';

// Same relative path from src/ (tsx) and dist/ (built); package.json always ships with the package.
export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

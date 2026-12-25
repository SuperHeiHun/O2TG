// OpenCode resolves host SDK imports, but local plugin dependencies may be
// unavailable to its loader. Ship the parser as relative ESM imports.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.resolve('smol-toml')));
const target = 'dist/vendor/smol-toml';
mkdirSync(target, { recursive: true });
for (const name of readdirSync(source)) {
  if (name.endsWith('.js')) copyFileSync(join(source, name), join(target, name));
}
copyFileSync(join(source, '../LICENSE'), join(target, 'LICENSE'));
const config = readFileSync('dist/config.js', 'utf8');
const bundled = config.replace('from "smol-toml"', 'from "./vendor/smol-toml/index.js"');
if (bundled === config) throw new Error('TOML import not found in compiled config');
writeFileSync('dist/config.js', bundled);
await import('../dist/config.js');

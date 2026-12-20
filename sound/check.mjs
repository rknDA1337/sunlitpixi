import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const generated = JSON.parse(readFileSync(new URL('generated.json', import.meta.url)));
export const retained = {
  'ambience/meadow_gull_01.ogg': 'c286aa5e1e5dc62b83b43e7555c65c8bc5b7e84b2c4f7ede5d221d6728cef897',
  'ambience/meadow_gull_02.ogg': '47451a60b7d181238b56a87b2dd69ce022d90a4d22a2be57e89b8e2d8870d898',
  'ambience/meadow_gull_03.ogg': '01b264faf796e2ef39c458e19e06339764e14e8db75d0f3fae0cbd22b9fa0e68',
  'ir/ir_nave_cathedral.ogg': '40ac4ebd68e355329908eea251fdd7640faa6a075604d948ba8b8c25d152d257',
  'ir/ir_vestibule_stone.ogg': 'bbe67e598722febfdcdec49ccc0737f80d4ef4e8e3daf13edf46911c924606b4',
};
export const approved = { ...generated, ...retained };
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function checkCatalog(root) {
  // Evaluate the actual arrays (including mapped step variants) with Vite's base URL stubbed.
  const source = readFileSync(join(root, 'src/audio/audioCatalog.ts'), 'utf8');
  const js = ts.transpileModule(source.replace('import.meta.env.BASE_URL', "'/'"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const catalog = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const paths = new Set();
  function visit(v) {
    if (typeof v === 'string') paths.add(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  }
  visit(catalog);
  for (const p of paths) {
    if (!Object.hasOwn(approved, p)) throw Error('Unapproved catalog entry: ' + p);
  }
  for (const p of Object.keys(approved)) {
    if (!paths.has(p) || !/^[a-z]+\/[a-z0-9_]+\.ogg$/.test(p)) throw Error('Invalid or unused sound: ' + p);
  }
}

export function checkTree(root, built = false) {
  const found = new Set();
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const rel = prefix + entry.name;
      if (entry.isDirectory()) walk(file, rel + '/');
      else {
        if (!entry.isFile()) throw Error('Unexpected link: ' + file);
        if (rel === 'NOTICES.txt') continue;
        if (built && !rel.startsWith('audio/') && !/\.(ogg|oga|wav|mp3|m4a|flac|opus|webm)$/i.test(rel)) continue;
        const key = rel.slice(6);
        if (!rel.startsWith('audio/') || !Object.hasOwn(approved, key) ||
            sha(readFileSync(file)) !== approved[key]) throw Error('Unexpected asset or hash mismatch: ' + file);
        found.add(key);
      }
    }
  }
  walk(root, '');
  for (const p of Object.keys(approved)) if (!found.has(p)) throw Error('Missing audio: ' + p);
  console.log('Verified', found.size, 'audio files in', root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  await checkCatalog(root);
  checkTree(join(root, 'public'));
  if (process.argv.includes('--dist')) checkTree(join(root, 'dist'), true);
}

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const normalize = text => text.replaceAll('\r\n', '\n').trimEnd();

// Include transitive runtime dependencies, even when a particular build tree-shakes them.
export function notices(root, code, assets, credits) {
  const read = path => readFileSync(join(root, path), 'utf8');
  const sections = [
    'Sunlit Ink — code, shaders, scripts and documentation\n\n' + code,
    assets,
    'Source credits (paths refer to the source repository)\n\n' + credits,
    'Shantell Sans\n\n' + read('src/director/titleCard/fonts/OFL.txt'),
  ];
  const { packages } = JSON.parse(read('package-lock.json'));
  for (const [dir, entry] of Object.entries(packages)) {
    if (!dir || entry.dev) continue;
    const pkg = JSON.parse(read(join(dir, 'package.json')));
    const file = readdirSync(join(root, dir)).find(f => /^licen[cs]e(\.(txt|md))?$/i.test(f));
    if (pkg.version !== entry.version || !file) throw Error('Review dependency notices for ' + dir);
    sections.push(pkg.name + ' ' + pkg.version + ' (' + pkg.license + ')\n\n' + read(join(dir, file)));
  }
  return sections.map(normalize).join('\n\n' + '-'.repeat(72) + '\n\n') + '\n';
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const read = name => readFileSync(join(root, name), 'utf8');
  const text = notices(root, read('LICENSE'), read('LICENSE-ASSETS.md'), read('THIRD_PARTY_LICENSES.md'));
  if (process.argv.includes('--write')) {
    writeFileSync(join(root, 'public/NOTICES.txt'), text);
  } else {
    for (const path of ['public/NOTICES.txt', 'dist/NOTICES.txt']) {
      if (read(path).replaceAll('\r\n', '\n') !== text) {
        throw Error('Stale ' + path + '. Run npm run notices and rebuild.');
      }
    }
    console.log('Verified project and third-party notices in public and dist.');
  }
}

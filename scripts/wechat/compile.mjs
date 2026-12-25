import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const lock = JSON.parse(readFileSync(new URL('./upstream.lock.json', import.meta.url)));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const require = createRequire(import.meta.url);

// P01. Fix only the build timestamp, leaving the upstream page hash and language untouched.
const original = 'generatedAt: (/* @__PURE__ */ new Date()).toISOString(),';
const replacement = 'generatedAt: "1970-01-01T00:00:00.000Z",';

export function withVerifiedPackage(archive, use) {
  const bytes = readFileSync(archive);
  assert.equal(digest(bytes), lock.sha256, 'Unexpected upstream archive');
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), lock.integrity);
  const scratch = mkdtempSync(join(tmpdir(), 'sigillum-compiler-'));
  try {
    // Extract exactly the bytes checked above. No npm lifecycle or upstream CLI is invoked.
    execFileSync('tar', ['-xzf', '-', '-C', scratch], { input: bytes });
    for (const [path, hash] of Object.entries(lock.filesSHA256)) {
      assert.equal(digest(readFileSync(join(scratch, path))), hash, path);
    }
    return use(join(scratch, 'package'));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function compile(archive, project, output) {
  return withVerifiedPackage(archive, root => {
    const file = join(root, 'dist/compiler/index.js');
    const source = readFileSync(file, 'utf8');
    assert.equal(source.split(original).length, 2, 'P01 no longer matches exactly once');
    const patched = source.replace(original, replacement);
    writeFileSync(file, patched);
    const { generateTemplateMap, computeHash } = require(file);
    const { templateMap, stats, warnings } = generateTemplateMap(resolve(project));
    assert.ok(stats.pageCount > 0, 'No usable templates');
    assert.equal(templateMap.hash, computeHash(templateMap.pages));
    const map = JSON.stringify(templateMap) + '\n';
    const report = {
      package: lock.package, version: lock.version, upstream: lock.sha256,
      patch: 'P01', compilerSha256: digest(patched), templateHash: templateMap.hash,
      mapSha256: digest(map), stats, coverage: warnings.length ? 'gap' : 'static-only', warnings,
    };
    mkdirSync(output); // Never replace a prior template set in place.
    writeFileSync(join(output, 'template-map.json'), map);
    writeFileSync(join(output, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
    for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
      copyFileSync(join(root, name), join(output, name));
    }
    return report;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 5, 'Expected archive.tgz, trusted project root, new output directory');
  const { coverage, mapSha256, stats } = compile(...process.argv.slice(2));
  console.log({ coverage, mapSha256, stats });
}

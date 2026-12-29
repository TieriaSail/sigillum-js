import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { archive, verify } from './candidate.mjs';

const manifest = verify();
const dir = mkdtempSync(join(tmpdir(), 'recording-consumer-'));
const modules = join(dir, 'node_modules');
const pkg = join(modules, 'sigillum-js');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const entries = {
  '.': 'SessionRecorder', './vue': 'createSigillumPlugin', './react': 'useSessionRecorder',
  './ui': 'ReplayPlayer',
  './observation': 'readRecording',
};
Object.assign(entries, {
  './miniapp': 'createMiniAppRecorder', './miniapp/taro': 'createTaroRecorder',
  './replay': 'TimelinePlayer',
});

try {
  mkdirSync(pkg, { recursive: true });
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', pkg]);
  const packed = read(join(pkg, 'package.json'));
  assert.equal(packed.name, manifest.name);
  assert.equal(packed.version, manifest.version);
  assert.deepEqual(packed.exports, read('package.json').exports);
  assert.deepEqual(Object.keys(packed.exports).sort(), Object.keys(entries).sort());
  for (const [name, formats] of Object.entries(packed.exports)) {
    for (const kind of ['import', 'require', 'types']) {
      assert.ok(existsSync(join(pkg, formats[kind])), name + ' missing ' + kind);
    }
  }
  // Give the isolated consumer only the declared runtime dependency at first.
  for (const dependency of Object.keys(packed.dependencies)) {
    symlinkSync(resolve('node_modules', dependency), join(modules, dependency), 'dir');
  }
  const probe = (list, hasPeers) => {
    const script = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      for (const [name, symbol] of Object.entries(ENTRIES)) {
        const id = 'sigillum-js' + name.slice(1);
        for (const mod of [await import(id), require(id)]) {
          assert.equal(typeof mod[symbol], 'function', id + ' ' + symbol);
          if (['.', './miniapp', './miniapp/taro', './replay'].includes(name)) {
            const partial = { events: [{ type: 3 }] };
            assert.equal(mod.detectRecordingSource(partial), 'web');
            assert.deepEqual(mod.detectRecordingSourceWithReason({ events: [{ type: 'extension' }] }),
              { source: 'miniapp' });
          }
          if (name === './observation') {
            for (const key of ['ActionJournal','readRecordingLink','readLegacyChunks','createMiniAppStorage','createStructureArchive']) {
              assert.equal(typeof mod[key], 'function', key);
            }
            assert.equal(mod.RECORDING_ENVELOPE_VERSION, 2);
          }
          if (name === '.') assert.equal(mod.SDK_VERSION, VERSION);
          if (name.startsWith('./miniapp')) assert.equal(mod.MINIAPP_SDK_VERSION, VERSION);
          if (name === './miniapp') {
            globalThis.wx = {};
            const rec = mod.createMiniAppRecorder({});
            rec.start();
            await rec.stop();
            const data = rec.exportRecording();
            assert.equal(data.sdkVersion, VERSION);
            assert.equal(data.recording.events[0].type, 'session_start');
            rec.destroy();
          }
        }
      }
    `.replace('ENTRIES', JSON.stringify(list))
      .replace(/\bVERSION\b/g, JSON.stringify(packed.version));
    writeFileSync(join(dir, 'check.mjs'), script);
    execFileSync(process.execPath, ['check.mjs'], { cwd: dir, stdio: 'inherit' });
    console.log('CJS and ESM', Object.keys(list), { hasPeers });
  };
  probe(Object.fromEntries(Object.entries(entries).filter(([name]) =>
    !['./react', './ui', './replay'].includes(name))), false);
  mkdirSync(join(modules, '@types'));
  for (const dep of ['react', 'react-dom', '@types/react']) {
    symlinkSync(resolve('node_modules', dep), join(modules, dep), 'dir');
  }
  probe(entries, true);
  const imports = Object.entries(entries).map(([name, symbol]) =>
    "import { " + symbol + " } from 'sigillum-js" + name.slice(1) + "';\nvoid " + symbol + ';',
  ).join('\n');
  // Vue's AppConfig is a named interface without an arbitrary string index.
  // Exercise the packed plugin contract without making Vue a runtime dependency.
  const vueHost = `
    interface AppConfig { performance: boolean }
    interface App {
      config: AppConfig;
      provide(key: symbol | string, value: unknown): App;
      unmount(): void;
      use(plugin: { install(app: App): void }): App;
    }
    declare const app: App;
    const plugin = createSigillumPlugin({ autoStart: false });
    app.use(plugin);
    plugin.install(app);
    // @ts-expect-error unmount is required for recorder teardown
    plugin.install({ config: app.config, provide: app.provide });
  `;
  for (const ext of ['mts', 'cts']) writeFileSync(join(dir, 'check.' + ext), imports + vueHost);
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'),
    '--noEmit', '--strict', '--module', 'NodeNext', '--target', 'ES2020', 'check.mts', 'check.cts',
  ], { cwd: dir, stdio: 'inherit' });
  console.log('Packed declaration imports OK');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

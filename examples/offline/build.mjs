// Build only the viewer. The SDK entry can come from an already verified archive.
import { build } from 'tsup';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function buildViewer(outDir, sdk) {
  await build({ config:false, entry:{ viewer:'examples/offline/viewer.mjs' },
    platform:'browser', format:['iife'], noExternal:[/.*/], minify:true,
    esbuildOptions(options) { options.alias = { 'sigillum-js/observation':sdk }; },
    outDir, outExtension:() => ({js:'.global.js'}) });
  const js = readFileSync(join(outDir,'viewer.global.js'),'utf8');
  if (/<\/script|<!--|\r/i.test(js)) throw Error('Cannot inline this bundle safely');
  const digest = createHash('sha256').update(js).digest('base64');
  const html = readFileSync('examples/offline/index.html','utf8')
    .replace("script-src 'self'", "script-src 'sha256-" + digest + "'")
    .replace('<script src="./viewer.global.js"></script>', () => '<script>' + js + '</script>');
  copyFileSync('examples/offline/index.html',join(outDir,'index.html'));
  writeFileSync(join(outDir,'standalone.html'),html);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await buildViewer('examples/offline/dist',join(process.cwd(),'dist/observation.js'));

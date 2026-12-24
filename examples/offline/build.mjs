// Run in the source checkout after building. Output is outside the package file list.
import { build } from 'tsup';
import { copyFileSync } from 'node:fs';
await build({ config:false, entry:{ viewer:'examples/offline/viewer.mjs' },
  platform:'browser', format:['iife'], noExternal:[/.*/], minify:true,
  outDir:'examples/offline/dist', outExtension:() => ({js:'.global.js'}) });
copyFileSync('examples/offline/index.html','examples/offline/dist/index.html');

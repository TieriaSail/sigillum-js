import { defineConfig } from 'tsup';
import { version } from './package.json';

export default defineConfig({
  define: { __SIGILLUM_VERSION__: JSON.stringify(version) },
  entry: {
    index: 'src/index.ts',
    observation: 'src/observation/index.ts',
    react: 'src/react.ts',
    vue: 'src/vue.ts',
    'ui/index': 'src/ui/index.ts',
    miniapp: 'src/miniapp.ts',
    'miniapp-taro': 'src/miniapp-taro.ts',
    'replay/index': 'src/replay/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: false,
  clean: true,
  external: ['react', 'react-dom', 'vue', 'rrweb', '@tarojs/runtime', '@tarojs/taro'],
  treeshake: true,
  minify: false,
  target: 'es2020',
  esbuildOptions(options) {
    options.jsx = 'automatic';
  },
});


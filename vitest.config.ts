import { defineConfig } from 'vitest/config';
import { version } from './package.json';

export default defineConfig({
  define: { __SIGILLUM_VERSION__: JSON.stringify(version) },
  test: {
    environment: 'jsdom',
    include: ['__tests__/**/*.test.ts', '__tests__/**/*.test.tsx'],
    globals: true,
    coverage: {
      provider: 'v8',
      include: [
        'src/SessionRecorder.ts',
        'src/FieldMapper.ts',
        'src/CacheManager.ts',
        'src/compatibility.ts',
        'src/react.ts',
        'src/vue.ts',
        'src/ui/**/*.tsx',
        'src/core/**/*.ts',
        'src/platform/**/*.ts',
        'src/replay/**/*.ts',
        'src/replay/**/*.tsx',
        'src/miniapp.ts',
        'src/miniapp-taro.ts',
      ],
    },
  },
});


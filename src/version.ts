// Injected by both tsup and Vitest. An unconfigured source build must not
// claim to be an older published release.
export const SDK_VERSION: string =
  typeof __SIGILLUM_VERSION__ !== 'undefined' ? __SIGILLUM_VERSION__ : 'unknown';

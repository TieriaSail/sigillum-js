# Sigillum 2.x to 3.x

For local candidate tests, retain the existing Web, React, Vue, mini program, Taro, UI and replay entries. Keep 2.x `onUpload(chunk)` callbacks. Use `wholeUploadV1` only for whole-recording endpoints. Never reinterpret recovery tails or trimmed windows as full recordings.

## Rollout and rollback

1. Save the package and lockfile. Keep previous files, cache ownership and unconfirmed segments intact. Start with new features disabled. Use synthetic fixtures in an isolated environment.
2. Follow the [optional connection example](examples/offline/rollout.mjs). Inject only modules present in the build. Avoid static imports of 3.x-only subpaths in 2.x builds. Missing peers, denied permission or setup errors must leave both original instances usable. Export indexes only under independent current permissions.
3. Check old caches read-only with `readLegacyChunks`. Preserve v1 action files. Keep new v2 action segments and indexes separate from 2.x readers. Additional collection requires independent permission.
4. Halt rollout on identity mismatch, changed upload counts, lingering data after revocation, leaked listeners or corrupt playback. Dispose immediately on withdrawal and clear earlier copies. Restore the known-good build and lockfile. Leave previous caches with their original owner. On a one-sided rollback, disable correlation and verify both standalone paths.

## Reproduce in the source checkout

```sh
npm run verify
node scripts/verify-upgrade.mjs /path/to/2.1.0-beta.5.tgz /path/to/2.1.0-beta.6.tgz
```

The script pins both old SHA-256 hashes and exchanges real v1 action files in both directions, checking one upload and listener cleanup. The Web rehearsal writes two synthetic `CacheManager` rows and lets the other version recover them. It checks the snapshot, two events in one millisecond, chunk position, retention before confirmation and removal afterwards. Unrelated owner rows must stay intact. Use `readLegacyChunks` only for one authorized session. Missing, repeated and mixed rows must fail.

Run the rehearsal on Node 20 or 22 with a minimal Web host, fake-indexeddb and a simulated WeChat host. Isolated CI checks both old packages and the same candidate on native IndexedDB in Chromium, Firefox and WebKit. Revocation during setup returns standalone mode. After setup, call `dispose()` on withdrawal. Visual playback stays in `scripts/wechat`. Real iOS and Android WeChat checks and the six-person task study are pending.

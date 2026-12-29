<p align="center">
  <h1 align="center">sigillum-js</h1>
  <p align="center">Session recording for the web. Record user behavior, replay it, debug faster.</p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sigillum-js"><img src="https://img.shields.io/npm/v/sigillum-js.svg?style=flat-square" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/sigillum-js"><img src="https://img.shields.io/npm/dm/sigillum-js.svg?style=flat-square" alt="npm downloads"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0+-blue.svg?style=flat-square" alt="TypeScript"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/sigillum-js.svg?style=flat-square" alt="license"></a>
</p>

<p align="center">
  <b>English</b> | <a href="./README.zh_CN.md">中文</a>
</p>

> **3.x is in development and unpublished.** Existing 2.x calls remain supported. See the [optional API and runnable example](#observation).

---

> [!IMPORTANT]
> **Since `2.1.0-beta.1`, the underlying rrweb is upgraded to the stable `2.0.1` release** (previously `2.0.0-alpha.4`).
> This brings many upstream bug fixes and improvements:
> - Fixes the `blockSelector` crash on Text-node mutations — **`blockSelector` is now safe to use** (the previous workaround patch has been removed).
> - Fixes `maskInputFn` being ignored during full snapshots (a privacy leak).
> - Smaller payloads (redundant mutation data dropped, inlined worker removed) and more robust audio/video replay.
>
> **Action required:**
> - The public sigillum-js API is unchanged — upgrading is a drop-in `npm install sigillum-js@beta`.
> - If you use rrweb **plugins**, note that rrweb 2.0 split them into separate packages. For example, the console plugin moved from `rrweb` to `@rrweb/rrweb-plugin-console-record` — install it and update your import.
> - After upgrading, please smoke-test **record → upload → replay** in a real browser once.

## What it does

Records the entire user session so you can replay every step of user behavior. Data stays on your own servers.

## Installation

```bash
npm install sigillum-js
```

<details>
<summary>yarn / pnpm</summary>

```bash
yarn add sigillum-js
# or
pnpm add sigillum-js
```
</details>

## Quick Start

```typescript
import { getRecorder } from 'sigillum-js';

const recorder = getRecorder({
  onUpload: async (chunk) => {
    const response = await fetch('/api/recordings', {
      method: 'POST',
      body: JSON.stringify(chunk),
    });
    return { success: response.ok, shouldRetry: response.status >= 500 };
  },
  chunkedUpload: { enabled: true, interval: 60000 },
});

recorder.start();

// Later — stop and upload
await recorder.stop();
```

That's it. The recorder captures everything automatically — mouse movement, scrolling, inputs, and route changes. All uploads go through a single `onUpload` callback — whether it's a timed chunk, final upload on stop, or crash recovery.

### Upload confirmation and capture scope

These examples assume HTTP 2xx means the server saved the recording. If the endpoint also returns an application status, verify it first. Web, WeChat and Taro accept only boolean `success: true`. Strings such as `"false"` and numbers such as `1` are invalid receipts and leave the cursor unchanged. On a failed response, only `shouldRetry: true` requests backoff during that attempt. A later delivery or stop may resend an unconfirmed segment. Awaiting `stop()` waits for shutdown. Confirm storage on the server and deduplicate by session and segment.

`enabled: false` prevents automatic cache recovery and recording startup. A function must return a synchronous boolean. When caching and upload are configured, an idle recorder can evaluate the function in a microtask after construction. Calling `start()` or `identify()` immediately supplies that first decision. A later successful check can begin recovery. Use a stable decision for sampling. Changing an external variable alone cannot stop an active recorder or withdraw an upload already in progress. Call `destroy()` to end capture without starting a final upload.

`maskAllInputs: true` also masks hidden, checkbox and radio input values. The checked state is still recorded. Once the recorder observes a password input, showing its value on the same DOM node is protected even across pause and restart. It cannot infer a password from a new plain text field. Block sensitive containers before recording.

Web password masking stays enabled when you add another type, for example `rrwebConfig: { privacy: { maskInputOptions: { email: true } } }`. Explicit `password: false` still opts out of this default. Keep `password: true` explicit when supporting older releases. Cleared masked inputs and textareas no longer send stale defaults through snapshots or added nodes. These protections apply to new recordings. Review previously cached and uploaded data separately. For sensitive forms, block the container or pause recording before the form is shown.

Set `recordInput`, `recordScroll` or `recordMedia` to `false` under `rrwebConfig` to filter the corresponding incremental events before packing, caching and upload. Review full DOM snapshots, DOM mutations and custom plugins separately. Limit capture on sensitive pages and configure `maskAllInputs: true` and appropriate blocking selectors under `rrwebConfig.privacy`.

Use `beforeUpload` to transform Web uploads. `onEventEmit`, inspection methods and exports provide independent snapshots. A receipt arriving after local persistence triggers a checkpoint. Process interruption or failed storage can still cause redelivery.

Web uploads keep the 2.x format. `fieldMapping` does not rename fields passed to `onUpload`. Add fields synchronously in `beforeUpload` and serialize for your backend in `onUpload`. Preserve the meaning of `sessionId`, `chunkIndex` and `isFinal`. Return `{ success: true }` only after server confirmation. Throw an `Error` or return a failure result on failure. After a retry, the recorder uses the original segment boundaries to send remaining events.

If the account is known, call `identify()` before `start()`. Unavailable optional screen or network data falls back to defaults. Recovery preserves repeated tags with the same name and millisecond timestamp. The SDK cannot infer the owner of anonymous data cached by older releases. Review it under your retention policy before upgrading.

### Local-only mode (no upload)

For debugging workflows where users export recordings manually:

```typescript
const recorder = getRecorder({ debug: true });

recorder.start();
// ... user reproduces the bug ...
await recorder.stop();

const data = recorder.exportRecording();
downloadAsJson(data); // your download helper
```

## Framework Integrations

| Framework | Import Path | Key Exports |
|-----------|-------------|-------------|
| **Vanilla JS** | `sigillum-js` | `getRecorder()`, `resetRecorder()`, `isRecorderInitialized()` |
| **React** 16.8+ | `sigillum-js/react` | `useSessionRecorder()`, `useAutoRecord()` |
| **Vue** 3+ | `sigillum-js/vue` | `createSigillumPlugin()`, `useSessionRecorder()`, `useAutoRecord()` |
| **WeChat Mini Program** <sup>beta</sup> | `sigillum-js/miniapp` | `createMiniAppRecorder()`, `getSigillum()` |
| **Taro** 3.0+ <sup>beta</sup> | `sigillum-js/miniapp/taro` | `createTaroRecorder()`, `getTaroSigillum()` |

<details>
<summary><b>React Example</b></summary>

```tsx
import { useAutoRecord } from 'sigillum-js/react';

function App() {
  const { status, sessionId, addTag, identify } = useAutoRecord({
    onUpload: async (chunk) => {
      const response = await fetch('/api/recordings', { method: 'POST', body: JSON.stringify(chunk) });
      return { success: response.ok, shouldRetry: response.status >= 500 };
    },
    chunkedUpload: { enabled: true, interval: 60000 },
  });

  identify('user-123', { plan: 'pro' });

  return <div>Status: {status}</div>;
}
```
</details>

<details>
<summary><b>Vue 3 Example</b></summary>

Vue 3 accepts this plugin directly in a strict TypeScript project. Install it once per app after consent. For local structure-only capture, use a separate direct SessionRecorder instance with webAccess instead of the shared plugin.

```ts
// main.ts
import { createApp } from 'vue';
import App from './App.vue';
import { createSigillumPlugin } from 'sigillum-js/vue';

const app = createApp(App);
app.use(createSigillumPlugin({
  onUpload: async (chunk) => {
    const response = await fetch('/api/recordings', { method: 'POST', body: JSON.stringify(chunk) });
    return { success: response.ok, shouldRetry: response.status >= 500 };
  },
  chunkedUpload: { enabled: true, interval: 60000 },
  autoStart: true,
}));
app.mount('#app');
```

```vue
<script setup>
import { inject, onUnmounted, ref } from 'vue';
import { useAutoRecord } from 'sigillum-js/vue';

const { status, sessionId, addTag } = useAutoRecord(inject, onUnmounted, { ref });
</script>

<template>
  <div>Status: {{ status.value }}</div>
</template>
```
</details>

## Replay UI

Built-in React components for replaying recordings:

```tsx
import { ReplayPlayer, ReplayPage } from 'sigillum-js/ui';

<ReplayPlayer data={recordingData} />

// Full page with session info
<ReplayPage data={recordingData} showInfo={true} />
```

Omitting `config` is supported. Changing callbacks or passing the same scalar options again preserves the player. Keep the recording, field mapping, nested options and unpacker references stable during unrelated renders. For regular playback, pass a complete rrweb recording with metadata and a full snapshot. If loading fails, supply a new recording object to retry in the same component.

A progress drag ends when cancelled, when the window loses focus or when the recording changes. An empty Web recording shows the no-data view. To replay MiniApp actions, pass the raw recording or its envelope to `ActionChainPlayer`. Pausing preserves the remaining wait, and changing speed updates it. The play button can be used inside a form.

```tsx
import { ActionChainPlayer } from 'sigillum-js/replay';

<ActionChainPlayer data={miniAppRecording} speed={2} />
```

> **No CSS import required.** The player drives the **rrweb core `Replayer`** directly (with a built-in lightweight controller: play/pause, draggable progress, time, speed) and auto-injects the small replay stylesheet. You don't need to install `rrweb-player` or import any `*.css`.
>
> Why not `rrweb-player`? Its published `2.0.0`/`2.0.1` builds are broken (the Replayer is never instantiated → blank replay, see [rrweb-io/rrweb#1872](https://github.com/rrweb-io/rrweb/issues/1872)), so sigillum-js no longer depends on it.

<details>
<summary><b>Replay Config</b></summary>

Pass `config` to customize replay behavior. Common rrweb Replayer options are available as first-class fields; for anything else, use the `replayerConfig` passthrough.

```tsx
<ReplayPlayer
  data={recordingData}
  config={{
    speed: 2,
    autoPlay: true,
    showController: true,
    skipInactive: true,

    // rrweb Replayer options
    UNSAFE_replayCanvas: true,   // Required when recordCanvas was enabled
    mouseTail: false,            // Hide mouse trail
    pauseAnimation: true,        // Pause CSS animations during pause
    useVirtualDom: false,
    liveMode: false,
    triggerFocus: true,
    insertStyleRules: ['body { background: #fff; }'],
    unpackFn: (e) => e,          // Paired with packFn during recording

    // Passthrough for any other rrweb Replayer option not listed above
    replayerConfig: {
      // e.g. blockClass, loadTimeout, showWarning, etc.
    },
  }}
/>
```

> **Note**: `events` and the replay mount point (`root`) are managed internally and cannot be overridden via `config` or `replayerConfig`. The player automatically scales the replay to fit its container, so you don't set a fixed `width`/`height` — just size the wrapper element.

</details>

## API Reference

```typescript
const recorder = getRecorder(options);
recorder.identify(userId);
recorder.start();
recorder.addTag('checkout');
recorder.pause();
recorder.resume();

recorder.getStatus();           // 'idle' | 'recording' | 'paused' | 'stopped'
recorder.getSessionId();
recorder.getEventCount();
recorder.getEstimatedSize();
recorder.getSummary();          // { clickCount, inputCount, scrollCount, routeChanges, ... }

await recorder.stop();
const exported = recorder.exportRecording();
recorder.clearRecording();
recorder.destroy();
resetRecorder();
```

Calling `clearRecording()` while paused releases the in-memory recording and cancels queued sends and retries for that session. Pausing alone preserves retries. This cannot withdraw requests already handed to the app or delete persisted data. A final upload already started by `stop()` continues. Await it before switching credentials.

```ts
// Discard the in-memory recording. Handle retention of older cached data separately.
recorder.pause();
recorder.clearRecording();
```

**3.x recording internals**　`SessionRecorder` keeps the 2.x Web API. It coordinates lifecycle, identity, upload, persistence and recovery. Each session owns a separate upload queue and write cursor. Stale callbacks cannot advance the next queue. Use the public package entry points.

**Web recording and account changes**

- Only one Web recorder can use the same rrweb `record` function at a time. A competing `start()` or `resume()` keeps the previous state and reports a conflict via `onError`. Pause, stop or destroy the active recorder, then retry explicitly. Do not start rrweb directly alongside it. When changing accounts, stop or destroy the previous recorder before starting the next one.
- Events triggered by an initial event callback follow any snapshots rrweb has already emitted. If rrweb fails to provide a stop handle, startup reports an error and can be retried.
- Each start or resume owns its route, page lifecycle and timer callbacks. Pausing retires them. A delayed callback from that period cannot stop a resumed recording or append a route. On cleanup failure the recorder reports the error through `onError` and continues releasing the remaining hooks.
- `getSummary()?.visitedUrls` lists the current page first and keeps earlier recorded pages. Pages visited only while paused are excluded. Resuming adds no synthetic route change. If the session is replaced, cleared or destroyed during export, `exportRecording()` returns `null`. Check `const data = recorder.exportRecording()?.recording` before using it.
- An rrweb processor can run before rrweb returns the stop handle. During setup, the recorder queues `identify()`, `pause()` and `stop()` in call order. It handles them before exposing buffered events. A switch to another account starts a new recording and discards the old pending snapshot. During setup, `setSessionId()` and `clearRecording()` are ignored.
- The recorder checks cache removal and retries once. If the result is still uncertain, it blocks automatic replay in memory. For new recordings, when possible, it also writes a random marker and a cleanup state to `localStorage`. The marker contains no account, session ID or recording content. Other updated instances sharing storage check it before upload callbacks, including after reload. Confirmed removal or a verified new owner binding clears the corresponding mark. If reading a mark fails or cached chunks disagree, recovery is deferred.
- Older clients, older cache rows, unavailable random values, a failed marker write or cleared or partitioned storage can limit this protection to the current JavaScript environment. A marker may remain if storage is evicted or removal fails. Keep uploads idempotent and verify ownership on the server.
- **Rolling upgrades and rollbacks.** The Web recorder writes new sessions to a separate IndexedDB database (`sigillum-js-replay-cache`). An older client using `session-replay-cache` cannot automatically upload them. The new recorder also checks the previous database at startup for recoverable sessions. It does not combine recordings with the same ID across both stores. Explicit `CacheManager.clear()` clears both connected stores.
- Existing recordings in the previous database remain accessible to older tabs. If their ownership is uncertain, disable caching with `cache: { enabled: false }` before constructing those recorders and reload old tabs. Explicit `stop()` uploads still work, but crash recovery is unavailable. A rollback cannot resume recordings stored only in the new database. Keep both stores intact until a compatible client can recover them.
- Call `identify(userId)` with a stable, nonempty ID as soon as the account is known. Use an ID unique across tenants. Recovery of identified recordings waits for a matching ID. Anonymous recordings are only restored while the recorder is anonymous. Conflicting identities are skipped.
- Switching to a different ID during recording or pause starts a separate session and preserves the paused state. The previous session stays local for recovery where storage is available. To deliver it before switching or signing out, await `stop()` while still authenticated as the previous user. Destroy the previous recorder on logout. An upload already handed to your code cannot be recalled.
- The first identification normally attaches to the current recording. If an anonymous chunk is in flight or unconfirmed, identification starts a new session. The old chunk stays anonymous. Returning to a previous account can resume its cached uploads after local writes finish.
- Use `identify()` to change the user. Editing the user ID returned by `getMetadata()` or `exportRecording()` does not change the recorder’s identity. If legacy data and current chunks conflict, automatic recovery skips that ID. Cache retention and storage limits still apply.
- Initial rrweb events can arrive during `start()`. Calls to `pause()`, `stop()`, `destroy()` and account changes from the first event handler take effect before the next buffered event is delivered.
- If the browser cannot store the first identity for a cached anonymous recording, the recorder retries without optional traits and tags. If both attempts fail, it tries to remove that session’s unbound cache to prevent anonymous recovery. Unsent in-memory events remain available while the recorder lives. Storage failures can prevent both recovery and cleanup.
- Keep session IDs unique. Reusing a stored ID prevents the new session from writing to that cache. Without working storage, unsent events may be lost during a switch. Confirm account ownership in your upload handler and on your server, especially for anonymous data.

<details>
<summary><b>Configuration</b></summary>

```typescript
const recorder = getRecorder({
  // Unified upload callback (optional — without it, runs in local-only mode)
  // Handles timed chunks, final upload, and crash recovery — all in one callback
  onUpload: async (chunk) => {
    const { sessionId, events, ...rest } = chunk;
    const body = JSON.stringify({ ...rest, id: sessionId, content: JSON.stringify(events) });
    const response = await fetch('/api/recordings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    return { success: response.ok, shouldRetry: response.status >= 500 };
  },
  beforeUpload: (chunk) => ({ ...chunk, client: 'web' }),

  // Enable condition
  enabled: user.isVIP || Math.random() < 0.1,

  // Crash recovery cache (incremental — each save only writes new events)
  cache: { enabled: true, saveInterval: 5000, maxItems: 10, maxAge: 604800000 },

  // Chunked upload (for long recordings)
  chunkedUpload: {
    enabled: true,
    interval: 60000,
    // Trim already-uploaded events from memory after each chunk succeeds (default: true).
    // Keeps RAM bounded to ~one chunk window during long continuous recordings
    // (important for mobile WebView / iOS jetsam). Only events already persisted to the
    // crash-recovery cache are trimmed, so recovery is unaffected. Set to `false` if you
    // rely on `exportRecording()` returning the full stream during recording.
    trimEventsAfterUpload: true,
  },

  // Callbacks
  onEventEmit: (event, count) => {},
  onError: (error) => {},
  onStatusChange: (status, prev) => {},

  // Limits
  // NOTE: with chunkedUpload + trimEventsAfterUpload, `maxEvents` bounds the in-memory
  // window (a memory guard), not the total session; use `maxDuration` to cap session length.
  maxEvents: 50000,
  maxDuration: 1800000,  // 30 min
  maxRetries: 3,

  // Privacy (mask inputs, block elements, etc.)
  rrwebConfig: {
    privacy: {
      blockClass: 'rr-block',
      blockSelector: '.sensitive', // Fixed in rrweb 2.0.1 (this beta bundles it)
      ignoreClass: 'rr-ignore',
      ignoreSelector: '[data-ignore]', // CSS-selector form of ignoreClass (rrweb 2.0+)
      maskAllInputs: true,
    },
    slimDOMOptions: 'all',
    dataURLOptions: { type: 'image/webp', quality: 0.6 }, // smaller canvas snapshots (rrweb 2.0+)
    recordAfter: 'load',          // start recording after a lifecycle event (rrweb 2.0+)
    // errorHandler is auto-installed: rrweb internal errors are forwarded to onError.
    // Provide your own to override:
    // errorHandler: (err) => { report(err); return true; },
  },

  // Misc
  uploadOnUnload: true,          // pagehide 时尝试上传/缓存（推荐保持开启）
  saveOnVisibilityHidden: false, // 切后台时自动写缓存（移动端 WebView 建议开启）
  beaconUrl: '/api/beacon',
  debug: false,
});
```
</details>

## Page Lifecycle & Data Safety

sigillum-js uses modern browser lifecycle events to protect recording data:

| Event | Config | Default | Behavior |
|-------|--------|---------|----------|
| `pagehide` | `uploadOnUnload` | `true` | Page is being unloaded (navigation away, tab close). Attempts `sendBeacon` upload if `beaconUrl` configured, otherwise saves to IndexedDB cache. **More reliable than `beforeunload` on mobile WebView and does not block bfcache.** |
| `visibilitychange` → hidden | `saveOnVisibilityHidden` | `false` | Page goes to background (tab switch, app minimize, mobile home button). Saves current unsent events to IndexedDB cache immediately. |

### Why `pagehide` instead of `beforeunload`?

- Mobile WebView (iOS/Android) often **does not fire** `beforeunload` when the user swipes away or the OS kills the WebView.
- `beforeunload` **prevents bfcache** (Back-Forward Cache), meaning users can't instantly go "back" to your page.
- `pagehide` is fired reliably across all modern browsers and mobile WebViews, and is compatible with bfcache.

### When to enable `saveOnVisibilityHidden`

Enable this option if your users are on **mobile WebView** or **frequently switch tabs**, as it dramatically reduces the chance of losing recording data when the OS kills a background page:

```typescript
const recorder = getRecorder({
  uploadOnUnload: true,
  saveOnVisibilityHidden: true, // Recommended for mobile WebView apps
  beaconUrl: '/api/beacon',
});
```

> **Note**: `saveOnVisibilityHidden` only writes to local IndexedDB — it does NOT trigger network requests. The performance overhead is minimal.

## Compatibility

| Browser | Version |
|---------|---------|
| Chrome | 64+ |
| Firefox | 69+ |
| Safari | 12+ |
| Edge | 79+ (Chromium) |
| iOS Safari | 12+ |
| IE | Not supported |

| Framework | Version | Import Path |
|-----------|---------|-------------|
| **React** | 16.8+ | `sigillum-js/react` |
| **Vue** | 3.0+ | `sigillum-js/vue` |
| **Next.js** | 12+ | Via React integration |
| **Nuxt** | 3+ | Via Vue integration |

### Mini Program Support <sup>v2.0-beta</sup>

> **Beta Testing** — Install via `npm install sigillum-js@beta`. Only WeChat native and Taro are supported at this time. APIs may change between beta releases.

| Platform | Version | Import Path | Status |
|----------|---------|-------------|--------|
| **WeChat Mini Program** | Base library >= 1.4.0 (recommended >= 2.1.0) | `sigillum-js/miniapp` | Beta |
| **Taro** | 3.0.0+ | `sigillum-js/miniapp/taro` | Beta |
| Alipay / TikTok / Baidu / QQ | Planned | — | — |

v2.0 brings semantic user behavior tracking to mini programs (where rrweb cannot work):

- **Three monitoring presets** — `lite` (tap + page only), `standard` (+ input, scroll, swipe), `full` (+ touch stream, scroll depth)
- **Configurable throttle** — per-event-type throttle intervals, overridable via `monitoring.throttle`
- **Privacy configurable** — `maskInputs: true` masks input values and known form value fields (see [Privacy Protection](./docs/miniapp-guide.md#privacy-protection))
- **Semantic action chain replay** — `buildActionChain()` + `ActionChainPlayer` for human-readable session review
- **Taro auto-capture** — zero manual tracking code, monkey-patches `dispatchEvent`
- **Unified recording protocol** — `SigillumRecording` envelope format with auto-detection for both Web and MiniApp data

**Recording boundaries**　After a manual `pause()`, call `resume()` explicitly. Before switching accounts, `await recorder.stop()` with the old credentials, then switch credentials, `start()` and `identify()`. MiniApp `onUpload` sends a full recording. `onChunkUpload` with `chunkedUpload.enabled` sends segments. Setting both sends both formats. The Web recorder removes route and unload listeners on pause and attaches them again on resume. Cleanup errors reach `onError`.

> See the [Mini Program Integration Guide](./docs/miniapp-guide.md) for full documentation.

## Roadmap

Ideas enabled by the rrweb 2.0 upgrade, planned for a future release:

- **Asset capture for images/fonts.** rrweb 2.0 deprecates `inlineImages` / `inlineStylesheet` in favor of a dedicated asset-capture pipeline (a separate `Asset` event type). Adopting it would keep replay fidelity while pulling large binary assets out of the main event stream — meaningfully reducing chunked-upload payload size.
- **Built-in payload compression via `@rrweb/packer`.** rrweb's pack/unpack is now a standalone package. You can already wire it through `rrwebConfig.packFn` (record) + `ReplayPlayer` `unpackFn` (replay); we plan to document a recommended setup and consider a first-class toggle.

## Also Check Out

If you need **error tracking, log management, and performance monitoring**, check out [**aemeath-js**](https://github.com/TieriaSail/aemeath-js) — a lightweight, plugin-based frontend logging & monitoring SDK.

Together, **sigillum-js** (session replay) + **aemeath-js** (logging & monitoring) provide a complete frontend observability solution — all data stays on your own servers.

## Contributing

Issues and feature requests are welcome! Feel free to [open an issue](https://github.com/TieriaSail/sigillum-js/issues).

## License

[MIT](./LICENSE) © TieriaSail

---

> Built with AI assistance.

<a id="observation"></a>

## Optional observation (3.0.0-beta.1)

Use `sigillum-js/observation` independently. `readRecording(value, mapping?)`
accepts supported historical recordings and v1/v2 envelopes. Check `source` and
`reason` before routing. `readLegacyChunks(rows)` reads a single authorized Web
cache session with a contiguous prefix. It never scans or deletes cache entries.
The strict reader rejects unknown engines, ambiguous numeric streams and gaps.

Pass decoded data with its own fields. A v2 segment must contain exactly
`lastSeq - firstSeq + 1` events. An explicit unsupported version stops routing,
even when the input also has a legacy events array. This also applies to `ReplayRouter`. The feedback index needs a
view from the recording itself. Only an explicit `recordingId` in the feedback
file selects a recording by ID.

With dependencies installed in the 3.x checkout, run `npm run example:observation`. This builds the SDK and runs `examples/observation.mjs` with local fixtures. `npm run verify` also compiles and executes both translated examples from the packed archive as ESM and CommonJS.

**From 2.x.** The legacy `detectRecordingSource` and `detectRecordingSourceWithReason` infer a source from the first event. `ReplayRouter` keeps raw and v1 behavior, including a matching `unpackFn` for packed Web recordings. Web aliases do not apply to actions. To reject ambiguous raw data, call `readRecording` first and stop on `source === null` to inspect `reason`. The router validates v2 envelopes strictly. Use 1–128 ASCII letters, digits, dots, underscores, colons or hyphens for the action session ID. The reader keeps the session ID, action types and timestamps, derives the time range and discards extra metadata. Recording versions are independent of SDK versions. The runnable example covers legacy cache import, action persistence, retries and erasure. Run the Web function below after consent and page load, with your storage, revocation signal and unique ID.

Event timestamps may tie but must never decrease. With local Web access, a backwards event or a negative session duration makes `exportRecording()` return `null`. The structure archive validates order on save and reopen. A rejected input leaves an empty archive available for a valid save. Strict reads include order checks across imported cache rows and preserve the original event order.

For v2 Web segments, omit `sessionId` or provide a nonempty string consistently across the recording. The isolated player checks missing segments against the number of missing events. Every missing segment needs at least one event. The upper bound of 200 per segment applies only to actions. Impossible combinations report `invalid`.

<!-- observation-example -->
```ts
import { SessionRecorder } from 'sigillum-js'
import { createStructureArchive, type SegmentStorage } from 'sigillum-js/observation'

export async function capture(storage: SegmentStorage, signal: AbortSignal, recordingId: string) {
  const recorder = new SessionRecorder({
    webAccess: { mode: 'local', dom: true, export: true, signal }
  })
  const archive = createStructureArchive({
    scope: 'demo', identityEpoch: 1, policyVersion: 'p1', recordingId,
    persist: true, signal, storage
  })
  recorder.start()
  await recorder.stop()
  const saved = archive.save(recorder.exportRecording())
  return { saved, archive, recorder }
}
```

Only direct Web instances support webAccess. Omission keeps legacy behavior.
Use `{ mode: 'off' }` if DOM reads are forbidden. Local mode allows rrweb to
read the DOM, retains only projected metadata and full structures in memory,
and disables legacy recovery and upload. This is not continuous visual replay.
Export and the one-shot structure archive require separate grants. Keep the
shared signal live until revocation. Abort clears the instance and attempts a
local tombstone. Verify `archive.erase()` and retry a failed erase. External copies
are the application's responsibility.

For action segments construct `ActionJournal` with scope, identityEpoch,
policyVersion, sessionId, a unique recordingId, optional link and signal,
storage, sha256 and explicit actions, persist and send booleans. Supply a
lowercase SHA-256 hex digest of the exact UTF-8 string. `seal(() => events)`
projects permitted action types and timestamps. `flush(send)` matches v1
receipts by scope, identityEpoch, recordingId, index and sha256, requiring
durable accepted or duplicate. The default attempt timeout is 30 seconds.
Timed-out I/O may still complete remotely. Retries reuse the same bytes.
`close()` seals admission, `dispose()` releases local ownership, `erase()`
writes a permanent local tombstone. Never reuse a recording ID.

Each `flush()` verifies the queued segments again. Within that call the journal reuses a check only for identical bytes, digest, index and starting sequence. Storage is reread before each send and before advancing. A timeout or `dispose()` releases the local wait and leaves unconfirmed data for retry. Your adapter still owns network cancellation. Action queues, structure archives and recording indexes keep their JSON layout even if another library adds an inherited `toJSON`.

While an instance is active it remembers up to 32 pending digests. Replacing a known segment, extending a closed queue or moving the next segment behind the acknowledged sequence or time yields `gap`. Sending stops without rewriting the conflicting row. Recover the original row before retrying. A new instance can check only the history retained in storage.

To hand off the same recording, call `dispose()` before reopening it with the same binding and a valid grant. Disposal stops local attempts and leaves pending bytes for the next owner. A delayed receipt or abort from the retired instance cannot advance or delete the new queue. Share the signal when revocation must apply to both. Calling `erase()` explicitly still requests durable deletion, even after disposal.

Keep action timestamps nondecreasing across segments. Equal times are valid. A reversed segment makes `seal()` return `false` without consuming an index or sequence number. Start a new recording ID if the clock restarts. The queue retains the latest event time after delivery. Older pending segments supply their own tail time. An older empty queue has no time to recover, so the next segment establishes the reference. A restored queue with inconsistent times reports `gap` and stops before sending.

If a synchronous write revokes consent, the action journal and structure archive
stop immediately and attempt deletion when that write returns or throws. An
`erase()` call inside the write returns `false` until deletion can be confirmed.
After the write, check `erase()` again. If storage is unavailable, retry when
it recovers. `dispose()` alone preserves the stored data for handoff.

Provide durable atomic conditional storage. `createMiniAppStorage(api)` is for
one synchronous writer in a single runtime only. Serialize other writers externally.
Storage loss needs a new ID. No template compiler or visual player is enabled
by this entry.

### Recovery and storage boundaries

- Pass raw cache rows from one authorized Web session to `readLegacyChunks`. Preserve `recoveryGuard`. The reader sorts chunks, accepts adjusted start times after pauses under one guard and preserves original event times. Older unguarded rows need one start time. Conflicting keys, guards or user IDs return `source: null`. The host must still check access and deletion status.
- `readRecording` accepts rrweb 2 assets in identifiable Web streams. An asset alone cannot identify a stream. Complete v2 Web and action streams start at segment and sequence zero. Each preceding segment accounts for at least one event. Action segments contain 1–200 actions each. A single segment can establish plausible offsets. Use the complete manifest to detect missing segments.
- During restricted Web capture, revocation or a cleanup failure on pause or stop clears and retires the instance. Renew permission before creating a new one.
- Action queues and structure archives check scope, identity epoch and recording ID against both the storage key and the stored record. An instance that has observed deletion will ignore restored stale copies. Use a fresh recording ID after storage loss or uncertain ownership. Earlier 3.x development rows without these bindings remain untouched. Verify their ownership separately before handling them. The 2.x cache format is unchanged.

## 3.x phase two · isolated playback and standalone diagnostics

```js
import { createSafeReplay, exportRecordingDiagnostics } from 'sigillum-js/observation';
const text = JSON.stringify({ sessionId: 'demo', events: [{ type: 'tap', timestamp: 1, data: {} }] });
const consent = new AbortController();
const report = exportRecordingDiagnostics(text, true);
const player = createSafeReplay(document.body, text, consent.signal);
player?.seek(0);
player?.play();
consent.abort();
```

If consent cannot be monitored, mounting returns undefined. Abort the signal or call destroy() before discarding the handle. A failed mount removes only its own projection. If another listener interrupts abort delivery, the next frame, command or status read checks the signal again. Call `destroy()` directly for immediate removal in a paused view under those conditions. A synchronous scheduler error during a command retires that view and propagates the original error. A seek during a seek is coalesced into one follow-up redraw.

- After consent, pass a legacy recording, rrweb event array, v1/v2 JSON or ordered v2 segments of one recording. Limits are 4194304 UTF-16 units, 256 segments, 20000 events and 20000 snapshot nodes. Invalid files throw. Each player has independent `play/pause/seek/speed/status/destroy` controls. It draws structure and action markers only. Original text, styles, forms and external resources are excluded. Gaps and unsupported mutations invalidate the view until a fresh snapshot. Keep the existing `ReplayRouter` for trusted content.
- `exportRecordingDiagnostics(text, allowed)` returns aggregate metadata only or `undefined` without permission. `actions-only` indicates no baseline, `gap` marks missing data, `invalid` marks unreadable input. `ActionJournal.diagnosticState()` reports `ready`, `forbidden`, `gap`, `queued` or `unindexed`. Acknowledgement does not establish search visibility. Run `node examples/observation.mjs` after building.
- Existing 2.x chunk callbacks, cache and framework entries remain unchanged. For a whole-recording endpoint opt in with `new SessionRecorder({ ...wholeUploadV1({ onUpload, fieldMapping, beforeUpload }) })`. Import the adapter from `sigillum-js/observation`. It maps, prepares and sends once per attempt for a single final chunk at index zero. Supply approved fields via `environment(sessionId)` or leave them blank. It rejects fragments and recovery tails. Use `readLegacyChunks` to inspect old caches without modifying them. The WeChat visual experiment stays in the repository under `scripts/wechat`.

## 3.x phase three · offline correlation

```js
import { createRecordingIndex, locateFeedback } from 'sigillum-js/observation';
const index = createRecordingIndex({ allowed: () => consent.link, allowExport: () => consent.exportIndex });
const detach = index.connect(() => session.snapshot()); // or feedback.attach(index) on the other side
const span = index.begin('take-a', 0); // actual playback offset in milliseconds
// End before navigation or pause. Use span?.gap() for loss.
span?.end(7000);
const file = index.exportJSON();
const result = locateFeedback('R1', feedbackFile, file, access);
detach();
index.dispose();
```

If a valid range cannot start between views or during a nested read, the current connection counts a gap. Use the candidates without seeking automatically. A replacement connection starts with an empty index. A late end or detach cannot affect it. Call `dispose()` when retiring the index. In `createSafeReplay`, a non-finite frame time stops playback. An exception in a later animation frame retires only the failed view and propagates the original error.

Supply trusted `scope`, `identityEpoch`, `policyVersion`, `feedbackAllowed()` and `recordingAllowed(id)` via `access` independently of imported data. Up to 128 intervals store identifiers and timestamps only. Dispose and clear previous copies on withdrawal or identity change. Export before detaching. Replacing a connection clears its ranges.

Use synchronous, side-effect-free permission checks. A lookup can call them more than once. If any match loses permission during validation, the entire result is forbidden, including overlapping candidates. Check authorization again before opening a recording.

When a recording spans visits, continue its playback offsets. Adjacent half-open ranges are valid. If the same recording reuses offsets across visits, even an explicit ID yields only an `approximate` candidate. A paused export keeps local ranges. Withdrawing link access clears them, requiring a new connection.

Only `unique` or `explicit` matches provide `seekMs`, `hitMs` and exclusive `endMs`. Matching requires the same runtime, session, origin view and clock epoch. Five seconds of pre-roll are clamped to the interval. Overlaps, uncertain clocks and open intervals prevent automatic jumps. Files do not prove authenticity. Validate the authorized recording, bound playback and rebuild only from a trusted snapshot.

Run `npm run example:viewer` in the checkout and open `examples/offline/dist/index.html`. See `examples/offline/pair.mjs` for a consumer example. The WeChat visual lab remains isolated under `scripts/wechat`.

### Sharing a recorder across components

Within one React entry, each `useSessionRecorder` subscription detaches independently. The last `useAutoRecord` owner stops automatic recording. A Vue plugin keeps its recorder until the last attached app and automatic component unmount. Mounting another owner does not resume a manual pause. Explicit pause, stop and revocation affect the shared recorder.

The first initialization supplies the singleton's upload and permission settings. Use one recorder entry per page. Stop capture, handle retained data under its original permissions and create a fresh instance when changing accounts. WeChat visual subpaths remain in a separate development build.

A React view can call `useSessionRecorder()` before a sibling supplies the first configuration through the same entry. An ID accepted while idle updates all mounted views. An ID rejected during recording never replaces the displayed ID. Clearing the recording refreshes the views. Export any authorized data you need before clearing.

A component joining an existing automatic owner respects an explicit stop. With standalone Vue `useAutoRecord`, a new mount starts another session if the previous one ended automatically on the last unmount. Retire the instance and check consent again when changing accounts or revoking access.

When providing a recorder created by the root entry to Vue, use the same package version for both imports. Provide the same instance under `SIGILLUM_RECORDER_KEY`. After automatic teardown, a later manual stop on that instance still prevents `useAutoRecord` from starting it on the next visit.

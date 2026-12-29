<p align="center">
  <h1 align="center">sigillum-js</h1>
  <p align="center">Web 会话录制。记录用户行为，回放操作，快速定位问题。</p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sigillum-js"><img src="https://img.shields.io/npm/v/sigillum-js.svg?style=flat-square" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/sigillum-js"><img src="https://img.shields.io/npm/dm/sigillum-js.svg?style=flat-square" alt="npm downloads"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0+-blue.svg?style=flat-square" alt="TypeScript"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/sigillum-js.svg?style=flat-square" alt="license"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> | <b>中文</b>
</p>

> **3.x 开发中，尚未发布。** 现有 2.x 用法继续保留。参见[可选观察 API 与可运行示例](#observation)。

---

> [!IMPORTANT]
> **自 `2.1.0-beta.1` 起，底层 rrweb 升级到正式版 `2.0.1`**（此前为 `2.0.0-alpha.4`），带来大量上游修复与改进：
> - 修复 `blockSelector` 在 Text 节点变更时崩溃的问题——**`blockSelector` 现在可以放心使用**（此前的临时补丁已移除）。
> - 修复全量快照阶段 `maskInputFn` 被忽略的隐私泄露问题。
> - 更小的体积（移除冗余 mutation 数据、移除内联 worker），以及更稳健的音视频回放。
>
> **你需要注意：**
> - sigillum-js 对外 API 未变——升级只需 `npm install sigillum-js@beta`，平滑无感。
> - 如果你使用 rrweb **插件**，注意 rrweb 2.0 已将插件拆分为独立包。例如 console 插件从 `rrweb` 迁移到了 `@rrweb/rrweb-plugin-console-record`，请单独安装并更新导入路径。
> - 升级后请在真实浏览器中冒烟测试一遍 **录制 → 上传 → 回放**。

## 它做什么

录制完整的用户会话，让你可以回放用户的每一步操作。数据自管理。

## 安装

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

## 快速开始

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

// 之后 — 停止并上传
await recorder.stop();
```

就这样。录制器自动捕获所有用户操作 —— 鼠标移动、滚动、输入和路由跳转。所有上传走统一的 `onUpload` 回调 —— 无论是定时分段、停止时的最终上传，还是崩溃恢复。

### 上传确认与采集范围

示例假设服务端只在保存成功时返回 2xx。如果接口还返回业务状态，请先校验业务回执。Web、微信和 Taro 都只接受布尔值 `success: true`。字符串 `"false"` 或数字 `1` 属于无效回执，不推进确认位置。返回失败时，只有 `shouldRetry: true` 才请求本次投递的退避重试。未确认的分段仍可在下一次投递或停止时重发。`await recorder.stop()` 等待收尾，服务端仍需按会话与段号去重并确认保存结果。

`enabled: false` 会阻止自动恢复缓存和启动录制。函数必须同步返回布尔值。配置缓存和上传后，如果没有立即调用 `start()` 或 `identify()`，录制器可能在构造后的微任务中判断启用条件。立即调用这两个方法之一时复用首次判断。稍后重新判断通过可启动恢复。采样建议使用稳定结果。只修改外部变量不会中止正在进行的录制，也不能撤回已交给业务的请求。需要结束录制且不触发最终上传时调用 `destroy()`。

`maskAllInputs: true` 也会遮盖隐藏框、复选框和单选框的值，保留选中状态。同一个录制器识别出密码框后，即使暂停或重新开始期间将同一 DOM 节点切为明文，也会保护该字段。新建的普通文本框无法自动识别为密码框。敏感区域请提前整体屏蔽。

Web 配置 `rrwebConfig: { privacy: { maskInputOptions: { email: true } } }` 会在默认遮盖密码的基础上增加邮箱。显式 `password: false` 仍会关闭这项默认保护。兼容旧版时请明确写上 `password: true`。已清空的受保护输入框和文本域不会再通过快照或新增节点带出旧默认值。本次修复只影响新录制，已有缓存和已上传数据需单独检查。敏感表单建议屏蔽整个容器，或在显示前暂停录制。

Web 的 `rrwebConfig.recordInput`、`recordScroll` 和 `recordMedia` 设置为 `false` 时，对应增量事件会在压缩、缓存及上传前被过滤。完整 DOM 快照、DOM 变更及自定义插件仍须单独评估。敏感页面建议先限制采集范围，并在 `rrwebConfig.privacy` 中配置 `maskAllInputs: true` 及所需的屏蔽选择器。

请用 `beforeUpload` 处理 Web 上传数据。`onEventEmit`、查询方法和导出接口返回独立副本。缓存先写入、服务端后确认时，SDK 会补写确认位置。进程中断或存储失败仍可能导致重复投递。

录制器沿用 2.x 的上传格式。`fieldMapping` 不会自动重命名 `onUpload` 收到的字段。可在 `beforeUpload` 中同步添加字段，在 `onUpload` 中按后端约定序列化。请保留 `sessionId`、`chunkIndex` 和 `isFinal` 的语义，只有服务端确认接收后才返回 `{ success: true }`。上传失败请抛出 `Error` 或返回失败回执。重试后仍有新事件时，SDK 会按原始分段继续上传。

已知账号建议在 `start()` 前调用 `identify()`。宿主拒绝读取可选的屏幕或网络信息时，录制器会为相应字段使用默认值。恢复时会保留同一毫秒内添加的多个同名标签。旧版本留下的匿名缓存无法由 SDK 推断历史归属，升级前请按应用的数据保留规则处理。

### 纯本地模式（不上传）

适用于用户手动导出录制数据的调试场景：

```typescript
const recorder = getRecorder({ debug: true });

recorder.start();
// ... 用户复现 bug ...
await recorder.stop();

const data = recorder.exportRecording();
downloadAsJson(data); // 你的下载工具函数
```

## 框架集成

| 框架 | 导入路径 | 主要导出 |
|------|----------|----------|
| **原生 JS** | `sigillum-js` | `getRecorder()`, `resetRecorder()`, `isRecorderInitialized()` |
| **React** 16.8+ | `sigillum-js/react` | `useSessionRecorder()`, `useAutoRecord()` |
| **Vue** 3+ | `sigillum-js/vue` | `createSigillumPlugin()`, `useSessionRecorder()`, `useAutoRecord()` |
| **微信小程序** <sup>beta</sup> | `sigillum-js/miniapp` | `createMiniAppRecorder()`, `getSigillum()` |
| **Taro** 3.0+ <sup>beta</sup> | `sigillum-js/miniapp/taro` | `createTaroRecorder()`, `getTaroSigillum()` |

<details>
<summary><b>React 示例</b></summary>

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

  return <div>状态: {status}</div>;
}
```
</details>

<details>
<summary><b>Vue 3 示例</b></summary>

Vue 3 项目可在 TypeScript 严格模式下直接安装插件。获得授权后，每个应用安装一次。仅需本地结构录制时，请单独创建 SessionRecorder 实例并传入 webAccess，共享插件不提供此选项。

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
  <div>状态: {{ status.value }}</div>
</template>
```
</details>

## 回放 UI

内置 React 回放组件：

```tsx
import { ReplayPlayer, ReplayPage } from 'sigillum-js/ui';

<ReplayPlayer data={recordingData} />

// 完整页面（含会话信息）
<ReplayPage data={recordingData} showInfo={true} />
```

可以省略 `config`。更换回调或重复传入数值相同的倍速等简单配置时，播放器会继续使用原实例。无关渲染时请保持录像、字段映射、嵌套配置和解包函数的引用稳定。常规回放请传入包含页面元信息和完整快照的 rrweb 录像。加载失败后传入新的录像对象，即可在原组件内重试。

取消拖动、窗口失焦或换录像后，旧的进度条拖动立即结束。空 Web 录像显示无数据。小程序行为回放可将原始录像或其信封传给 `ActionChainPlayer`。暂停后保留距下个动作的剩余时间，调速后重新计算等待时间。播放按钮可放在表单中。

```tsx
import { ActionChainPlayer } from 'sigillum-js/replay';

<ActionChainPlayer data={miniAppRecording} speed={2} />
```

> **无需引入任何 CSS。** 播放器直接驱动 **rrweb 核心 `Replayer`**（自带轻量控制条：播放/暂停、可拖拽进度、时间、倍速），并自动注入回放所需的少量样式。你无需安装 `rrweb-player`，也无需 import 任何 `*.css`。
>
> 为什么不用 `rrweb-player`？它发布的 `2.0.0`/`2.0.1` 产物存在缺陷（Replayer 从未实例化 → 回放白屏，见 [rrweb-io/rrweb#1872](https://github.com/rrweb-io/rrweb/issues/1872)），因此 sigillum-js 已不再依赖它。

<details>
<summary><b>回放配置</b></summary>

通过 `config` 定制回放行为。常用的 rrweb Replayer 选项已作为一级字段提供；其他选项可通过 `replayerConfig` 透传。

```tsx
<ReplayPlayer
  data={recordingData}
  config={{
    speed: 2,
    autoPlay: true,
    showController: true,
    skipInactive: true,

    // rrweb Replayer 选项
    UNSAFE_replayCanvas: true,   // 录制时启用了 recordCanvas 则需要开启
    mouseTail: false,            // 隐藏鼠标轨迹
    pauseAnimation: true,        // 暂停时冻结 CSS 动画
    useVirtualDom: false,
    liveMode: false,
    triggerFocus: true,
    insertStyleRules: ['body { background: #fff; }'],
    unpackFn: (e) => e,          // 与录制端的 packFn 配对使用

    // 透传其他未列出的 rrweb Replayer 原生选项
    replayerConfig: {
      // 例如 blockClass、loadTimeout、showWarning 等
    },
  }}
/>
```

> **注意**：`events` 与回放挂载点（`root`）由组件内部管理，不可通过 `config` 或 `replayerConfig` 覆盖。播放器会自动等比缩放回放画面以适配容器，因此无需设置固定 `width`/`height`，只要给外层容器设定尺寸即可。

</details>

## API 参考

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

暂停后调用 `clearRecording()` 会清空内存，并取消该会话尚未发送的分段和后续重试。单独 `pause()` 不取消重试。已经交给应用的请求无法撤回，已有本地缓存不会被此方法删除。`stop()` 已经开始的最终上传会继续，请在切换凭据前等待它完成。

```ts
// 仅放弃当前内存录制。应独立处理历史缓存的保留和删除。
recorder.pause();
recorder.clearRecording();
```

**3.x 录制内核**　`SessionRecorder` 继续提供 2.x 的 Web 调用方式，内部独立管理生命周期、身份、上传、写入与恢复。每次新录制使用独立队列和缓存写入进度。过期回调不能推进新队列。使用包的公开入口即可，无需直接导入内部模块。

**Web 录制与账号切换**

- 共用同一 rrweb `record` 函数时，一次只能有一个 Web 录制器工作。其他实例调用 `start()` 或 `resume()` 时会保持原状态，并通过 `onError` 报告冲突。请在当前实例暂停、停止或销毁后显式重试。不要同时直接调用 rrweb 录制。更换账号时，请先停止或销毁旧录制器。
- 初始事件回调触发的新事件排在 rrweb 已发出的快照之后。若 rrweb 没有提供停止函数，启动会报错，之后可以重试。
- 每次启动或恢复录制都有独立的路由监听、页面监听和定时器。暂停后，旧回调即使延迟到达，也不能停止恢复后的录制或追加路由。清理某项资源失败时，录制器通过 `onError` 报告，并继续释放其余资源。
- `getSummary()?.visitedUrls` 将当前页面排在首位，保留暂停前已录制的页面，跳过只在暂停期间访问的页面。恢复录制不会补造路由变化。导出过程中若会话被替换、清空或销毁，`exportRecording()` 返回 `null`。可用 `const data = recorder.exportRecording()?.recording` 取值后判空。
- rrweb 插件可能在停止函数返回前运行。录制器会按调用顺序暂存此时的 `identify()`、`pause()` 和 `stop()` 操作，在交付首批事件前执行。切换账号时开启新会话并丢弃旧的待交付快照。启动期间忽略 `setSessionId()` 和 `clearRecording()`。
- 录制器会核实缓存是否已删除，无法确认时重试一次。若仍无法确认，先在内存中阻止自动补传。新录制在条件允许时还会向 `localStorage` 写入随机标记和清理状态，不写入账号、会话 ID 或录制内容。共享存储的新版实例在调用上传回调前检查标记，刷新后也会检查。核实删除或重新绑定成功后会清理相应标记。标记读取失败或缓存分段互相冲突时暂缓恢复。
- 旧客户端、旧缓存、随机数不可用、标记写入失败、存储清空或分区都可能使保护范围限于当前 JavaScript 环境。浏览器淘汰缓存或移除标记失败时，可能残留随机标记。服务端仍需核对身份，并对重复上传做幂等处理。
- **分批升级或回退时**，Web 录制器将新会话写入独立的 IndexedDB 数据库 `sigillum-js-replay-cache`。使用旧库 `session-replay-cache` 的客户端无法自动补传新记录。新版启动时也会检查已有旧库，按归属恢复可用记录。两个库有同名会话时暂缓补传，避免合并。显式调用 `CacheManager.clear()` 会清空两个已连接的库。
- 旧标签页仍可能读取旧库中的历史录制。无法确认归属时，请在创建这些录制器前设置 `cache: { enabled: false }` 并重载旧页。主动调用 `stop()` 仍可上传，但会失去崩溃补传能力。回退到旧版后无法接续新库中的录制，请保留两库数据，待兼容版本恢复。
- 账号确定后尽早调用 `identify(userId)`。请使用稳定、非空、跨租户唯一的标识。带身份的历史录制会等待相同账号确认后恢复。匿名录制仅在录制器处于匿名状态时恢复。发现身份冲突时跳过该会话。
- 录制中或暂停时切换到不同账号会创建新会话，并保留暂停状态。缓存可用时，旧会话留在本地等待原账号恢复。若要在切换或退出前完成上传，请在旧凭据仍有效时等待 `stop()` 完成。退出登录时销毁旧录制器。已经交给业务回调的请求无法撤回。
- 首次确认身份通常沿用当前会话。如果匿名分段正在上传或尚未确认，首次确认身份会开启新会话，旧分段保持匿名。切回原账号后，录制器会等本地写入完成再尝试恢复。
- 请通过 `identify()` 切换账号。修改 `getMetadata()` 或 `exportRecording()` 返回的用户 ID 不会改变录制器的身份。旧格式数据与现有分段冲突时，自动恢复会跳过该会话。缓存仍受保留时间和容量限制。
- rrweb 可能在 `start()` 返回前发出事件。在第一个事件回调里暂停、停止、销毁或切换账号，会在处理下一条初始事件之前生效。
- 已缓存的匿名录制首次绑定账号时，若写入失败，录制器会去掉可选的用户属性和标签重试。若重试仍失败，会尝试清理该会话尚未绑定的缓存，避免匿名恢复。实例存活时仍保留内存中尚未发送的事件。存储故障可能同时阻止恢复和清理。
- 请保持会话 ID 唯一。复用已有缓存的 ID 时，新会话不会写入该缓存。存储不可用时，切换账号可能丢失尚未上传的事件。上传回调和服务端仍需核对数据归属，尤其是匿名数据。

<details>
<summary><b>配置选项</b></summary>

```typescript
const recorder = getRecorder({
  // 统一上传回调（可选 — 不提供则为纯本地模式）
  // 定时分段、最终上传、崩溃恢复 —— 全部走同一个回调
  onUpload: async (chunk) => {
    const { sessionId, events, ...rest } = chunk;
    const body = JSON.stringify({ ...rest, id: sessionId, content: JSON.stringify(events) });
    const response = await fetch('/api/recordings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    return { success: response.ok, shouldRetry: response.status >= 500 };
  },
  beforeUpload: (chunk) => ({ ...chunk, client: 'web' }),

  // 启用条件
  enabled: user.isVIP || Math.random() < 0.1,

  // 防崩溃缓存（增量写入 — 每次仅保存新事件）
  cache: { enabled: true, saveInterval: 5000, maxItems: 10, maxAge: 604800000 },

  // 分段上传（长录制场景）
  chunkedUpload: {
    enabled: true,
    interval: 60000,
    // 每个分段上传成功后，从内存中裁剪已上传事件（默认 true）。
    // 长时间连续录制时把内存 events 稳定控制在「一个分段窗口」量级，
    // 避免单调增长（对移动端 WebView / iOS jetsam 尤其重要）。
    // 只裁剪「已确认写入崩溃恢复缓存」的事件，因此不影响崩溃恢复。
    // 若你依赖录制过程中 exportRecording() 返回完整事件流，可设为 false。
    trimEventsAfterUpload: true,
  },

  // 回调
  onEventEmit: (event, count) => {},
  onError: (error) => {},
  onStatusChange: (status, prev) => {},

  // 限制
  // 注意：开启 chunkedUpload + trimEventsAfterUpload 后，maxEvents 约束的是
  // 内存窗口大小（内存兜底），而非整段会话事件总数；请用 maxDuration 控制会话时长。
  maxEvents: 50000,
  maxDuration: 1800000,  // 30 分钟
  maxRetries: 3,

  // 隐私（遮盖输入、屏蔽元素等）
  rrwebConfig: {
    privacy: {
      blockClass: 'rr-block',
      blockSelector: '.sensitive', // rrweb 2.0.1 已修复（本 beta 已内置）
      ignoreClass: 'rr-ignore',
      ignoreSelector: '[data-ignore]', // ignoreClass 的选择器版（rrweb 2.0+）
      maskAllInputs: true,
    },
    slimDOMOptions: 'all',
    dataURLOptions: { type: 'image/webp', quality: 0.6 }, // 更小的 canvas 快照（rrweb 2.0+）
    recordAfter: 'load',          // 在指定生命周期事件后再开始录制（rrweb 2.0+）
    // errorHandler 默认已自动安装：rrweb 内部错误会转发到 onError。
    // 如需覆盖：
    // errorHandler: (err) => { report(err); return true; },
  },

  // 其他
  uploadOnUnload: true,          // pagehide 时尝试上传/缓存（推荐保持开启）
  saveOnVisibilityHidden: false, // 切后台时自动写缓存（移动端 WebView 建议开启）
  beaconUrl: '/api/beacon',
  debug: false,
});
```
</details>

## 页面生命周期与数据安全

sigillum-js 使用现代浏览器生命周期事件来保护录制数据：

| 事件 | 配置项 | 默认值 | 行为 |
|------|--------|--------|------|
| `pagehide` | `uploadOnUnload` | `true` | 页面即将卸载（导航离开、关闭标签页）。如配置了 `beaconUrl` 则尝试 `sendBeacon`，否则写入 IndexedDB 缓存。**比 `beforeunload` 在移动端 WebView 更可靠，且不阻止 bfcache。** |
| `visibilitychange` → hidden | `saveOnVisibilityHidden` | `false` | 页面切到后台（切标签页、按 Home 键、App 最小化）。立即将当前未上传事件写入 IndexedDB 缓存。 |

### 为什么用 `pagehide` 而不是 `beforeunload`？

- 移动端 WebView（iOS/Android）用户划走或系统杀进程时，**往往不触发** `beforeunload`。
- `beforeunload` 会**阻止 bfcache**（前进后退缓存），导致用户无法秒回页面。
- `pagehide` 在所有现代浏览器和移动端 WebView 中都能可靠触发，且兼容 bfcache。

### 何时启用 `saveOnVisibilityHidden`

如果你的用户主要在**移动端 WebView** 或**频繁切换标签页**的场景下使用，建议开启此选项。它能大幅降低系统后台杀页面时丢失录制数据的风险：

```typescript
const recorder = getRecorder({
  uploadOnUnload: true,
  saveOnVisibilityHidden: true, // 移动端 WebView 应用推荐开启
  beaconUrl: '/api/beacon',
});
```

> **注意**：`saveOnVisibilityHidden` 仅写入本地 IndexedDB，**不会触发网络请求**，性能开销极小。

## 兼容性

| 浏览器 | 版本 |
|--------|------|
| Chrome | 64+ |
| Firefox | 69+ |
| Safari | 12+ |
| Edge | 79+（Chromium） |
| iOS Safari | 12+ |
| IE | 不支持 |

| 框架 | 版本 | 导入路径 |
|------|------|----------|
| **React** | 16.8+ | `sigillum-js/react` |
| **Vue** | 3.0+ | `sigillum-js/vue` |
| **Next.js** | 12+ | 通过 React 集成 |
| **Nuxt** | 3+ | 通过 Vue 集成 |

### 小程序支持 <sup>v2.0-beta</sup>

> **Beta 测试中** — 通过 `npm install sigillum-js@beta` 安装。当前仅支持微信原生小程序和 Taro，API 在 beta 版本间可能会调整。

| 平台 | 版本要求 | 导入路径 | 状态 |
|------|----------|----------|------|
| **微信小程序** | 基础库 >= 1.4.0（推荐 >= 2.1.0） | `sigillum-js/miniapp` | Beta |
| **Taro** | 3.0.0+ | `sigillum-js/miniapp/taro` | Beta |
| 支付宝 / 抖音 / 百度 / QQ 小程序 | 规划中 | — | — |

v2.0 为小程序环境（rrweb 无法工作）提供语义化用户行为追踪：

- **三档监控预设** — `lite`（仅点击+页面）、`standard`（+ 输入、滚动、滑动）、`full`（+ 触摸流、滚动深度）
- **可配置节流** — 按事件类型设置节流间隔，通过 `monitoring.throttle` 覆盖
- **隐私保护可配** — `maskInputs: true` 遮蔽输入和已知表单事件的值字段（详见[隐私保护](./docs/miniapp-guide.zh_CN.md#隐私保护)）
- **语义化行为链回放** — `buildActionChain()` + `ActionChainPlayer` 提供人类可读的会话回顾
- **Taro 自动采集** — 零手动埋点，monkey-patch `dispatchEvent`
- **统一录制协议** — `SigillumRecording` 信封格式，自动识别 Web / 小程序数据来源

**录制边界**　手动 `pause()` 后须由业务调用 `resume()`。切换账户前先在旧凭据下 `await recorder.stop()`，换凭据后再 `start()` 并 `identify()`。小程序的 `onUpload` 发送完整录像，`onChunkUpload` 配合 `chunkedUpload.enabled` 发送分段。两者同时配置会发送两种数据。Web 录制暂停时释放路由和页面卸载监听，恢复后重新挂载。清理失败通过 `onError` 报告。

> 详见[小程序集成指南](./docs/miniapp-guide.zh_CN.md)。

## 路线图

由 rrweb 2.0 升级带来、计划在后续版本落地的方向：

- **图片/字体资源捕获（Asset capture）。** rrweb 2.0 将 `inlineImages` / `inlineStylesheet` 标记为 deprecated，转向独立的资源捕获管线（独立的 `Asset` 事件类型）。跟进后可在保持回放保真的同时，把大体积二进制资源从主事件流中拆出，**显著减小分段上传体积**。
- **内置压缩（`@rrweb/packer`）。** rrweb 的 pack/unpack 已拆为独立包。目前已可通过 `rrwebConfig.packFn`（录制）+ `ReplayPlayer` 的 `unpackFn`（回放）接入；后续计划补充推荐用法文档，并考虑提供一等开关。

## 推荐搭配

如果你还需要 **错误追踪、日志管理和性能监控**，可以看看 [**aemeath-js**](https://github.com/TieriaSail/aemeath-js) —— 轻量级、插件化的前端日志 & 监控 SDK。

**sigillum-js**（会话录制）+ **aemeath-js**（日志 & 监控）= 完整的前端可观测性方案，所有数据都在你自己的服务器上。

## 反馈

欢迎提交 Issue 和功能建议！请到 [Issues](https://github.com/TieriaSail/sigillum-js/issues) 页面反馈。

## 许可证

[MIT](./LICENSE) © TieriaSail

---

> 本项目使用 AI 辅助开发。

<a id="observation"></a>

## 可选观察入口（3.0.0-beta.1）

`sigillum-js/observation` 可独立使用。`readRecording(value, mapping?)` 读取兼容的历史数据和 v1、v2 信封。先检查 source 和 reason。`readLegacyChunks(rows)` 只读导入单个已获授权、从起点连续的 Web 缓存会话，不扫描或删除缓存。严格读取器拒绝未知引擎、缺段和有歧义的数字事件。

请传入解码后的普通数据对象。v2 分片的事件数必须等于 `lastSeq - firstSeq + 1`。显式版本不受支持时，即使外层带有旧版 events 数组，也会停止解析。`ReplayRouter` 同样遵守这条规则。反馈定位要求录制数据本身包含页面 ID，只有反馈文件中的 `recordingId` 才能指定录像。

在 3.x 源码根目录安装依赖后运行 `npm run example:observation`。它会构建本库并执行 `examples/observation.mjs`，只用本地模拟数据。`npm run verify` 还会从打包文件读取两种语言的示例，分别按 ESM 和 CommonJS 编译并执行。

**从 2.x 接入。** 旧的 `detectRecordingSource` 和 `detectRecordingSourceWithReason` 仅按首事件推测来源。`ReplayRouter` 继续支持裸数据和 v1，自定义打包的 v1 Web 录像仍需配置原 `unpackFn`。Web 字段映射不处理动作数据。要拒绝有歧义的裸数据，先调用 `readRecording`，遇到 `source === null` 时停止并检查 `reason`。v2 信封始终严格校验。动作段的 sessionId 必须是 1–128 位字母、数字、点、下划线、冒号或连字符。读取后只保留会话标识、动作类型与时间，重新计算时间范围，丢弃额外元数据。SDK 3.x 与录像协议版本独立。可运行示例覆盖旧缓存导入、动作段持久化、重试与删除。下方 Web 代码在已获授权且文档加载完成后执行，调用方提供存储、撤权信号和唯一 ID。

事件时间戳允许相同，不能倒退。Web 本地结构录制发现事件倒序或会话时长为负时，`exportRecording()` 返回 `null`。结构存档在保存和重开时都会检查顺序。无效输入不会占用空存档的写入机会。严格读取也会检查导入缓存的跨片顺序，保留事件原有次序。

v2 Web 分片可以统一省略 `sessionId`，也可以统一使用同一个非空字符串。隔离播放器会核对缺片数和缺失事件数。每个缺片至少对应一个事件，单片 200 个事件的上限仅适用于动作。无法成立的组合报告 `invalid`。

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

仅 Web 直接实例支持 webAccess。省略选项沿用旧行为，禁止读取 DOM 时传 `{ mode: 'off' }`。本地模式允许 rrweb 读取 DOM，只在内存保留受限尺寸和结构，关闭旧缓存和上传，不提供连续画面。导出与一次性持久化分别授权。两个实例共用同一个撤权信号，撤权会清理实例并尝试写入本地删除标记。检查 `archive.erase()` 的返回值，失败后重试。应用已取走的副本需自行清理。

每次 `flush()` 都会重新校验队列。在本次调用中，仅复用原串、摘要、分片编号和起始序号均相同的校验结果。发送前和推进队列前都重新读取存储。超时或调用 `dispose()` 会结束本地等待，未确认的数据留待重试。网络请求由适配器自行取消。宿主库安装继承的 `toJSON` 后，动作队列、结构存档和录制索引仍保留原有 JSON 结构。

动作段通过 ActionJournal 显式传 scope、identityEpoch、policyVersion、sessionId、唯一 recordingId、可选 link 和 signal、storage、sha256 以及 actions、persist、send 三项许可。sha256 对 UTF-8 原串计算小写十六进制摘要。`seal(() => events)` 仅投影允许的动作类型与时间。`flush(send)` 按作用域、代次、录制 ID、段号、摘要匹配 v1 持久回执。默认单次超时 30 秒，远端仍可能收到，重试复用原字节。`close()` 停止接收，`dispose()` 释放本地实例，`erase()` 写入删除标记。删除后不得重用录制 ID。

同一录像跨段的动作时间允许相等，不能倒退。时间倒退时 `seal()` 返回 `false`，不占用段号或事件序号。计时器重启后请使用新的录像 ID。新队列保留最后一次动作时间，收到回执后仍可校验。旧队列有待发送段时从末段恢复时间，已清空的旧队列缺少历史时刻，以下一次写入为准。恢复时发现时间冲突将报告 `gap` 并停止发送。

实例存活期间仅记住最多 32 个待发段的摘要。已知分段被替换、关闭后出现新段，或新段序号和时间与已确认边界冲突时，状态为 `gap`，停止发送且不改写冲突行。恢复原行后再重试。新实例只能检查存储中保留下来的历史。

交接同一份录制时，先调用 `dispose()`，再由接手实例使用相同的录制信息和有效授权重开。旧实例停止本地发送，保留待发原文。旧实例迟到的回执或独立撤销信号不会推进或删除新队列。若撤权应对两者同时生效，请使用同一个信号。即使已释放实例，显式调用 `erase()` 仍会请求删除持久数据。

同步写入中发生撤权时，动作队列与结构归档立即停用，在本次写入结束或抛错后尝试写入删除标记。写入内部调用 `erase()` 返回 `false`，此时还不能确认删除。写入结束后再次调用 `erase()` 核实结果，存储不可用时待恢复后重试。单独调用 `dispose()` 会保留已写数据以便交接。

存储端口需支持持久化条件替换。`createMiniAppStorage(api)` 仅适用于同一运行环境的同步单写入方。多写入方须由宿主串行化。丢失存储后分配新 ID。此入口不启用微信视觉录制和播放。

### 恢复旧录像与隔离本地存储

- 仅将已确认归属、未撤权的单个 Web 会话交给 `readLegacyChunks`。传入原始缓存行，保留 `recoveryGuard`。读取器按段号排序，允许同一标记下因暂停而前移的起始时间，保留原始事件时间。没有标记的旧行需要相同起点。复合键、录制标记或用户标识冲突时返回 `source: null`。调用方仍需核验当前访问权限与删除状态。
- `readRecording` 支持带 rrweb 2 资源事件的 Web 录像。单独的资源事件不足以判断来源。完整的 v2 Web 和动作流均从第 0 段、序号 0 开始，每个先前段至少有一条事件。动作段每段 1–200 个动作。读取单段只能检查偏移是否合法，缺段对账仍需完整清单。
- Web 受限模式下，暂停或停止时发生撤权或底层清理异常，实例会清空并终止。请重新获得授权后创建新实例。
- 动作队列和结构快照在存储键与内容中同时核对作用域、账号代次及录制 ID。发现删除标记的实例不会再次读取恢复的旧副本。数据丢失或归属不明时换用全新的录制 ID。先前 3.x 开发快照中缺少归属字段的记录会留在原处，禁止自动读取、补发和删除。由宿主核实归属后单独处理。2.x 缓存继续使用原格式。

## 3.x 第二期 · 独立诊断与隔离回放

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

无法监听撤权时，挂载返回 undefined。丢弃句柄前请撤销信号或调用 destroy()。挂载失败只清理本次创建的视图。若其他监听器阻断撤销通知，下一帧、下一次操作或状态读取都会重新检查授权。暂停期间如需立即卸载，请直接调用 `destroy()`。操作时帧调度器同步抛错会清理当前视图并原样抛出异常。跳转中再次请求跳转会合并为一次后续重绘。

- 在确认读取权限后传入旧版文件、rrweb 数组、v1/v2 JSON 或同一录像的有序 v2 段数组。文件最多 4194304 个 UTF-16 码元、256 段、20000 个事件与 20000 个快照节点。无效输入会抛错。每个实例独立支持 `play/pause/seek/speed/status/destroy`。回放只绘制已投影的结构和动作标记，屏蔽正文、样式、表单与外部资源。缺片、未支持的 DOM 变更会使旧画面失效，直到新的完整快照。原有 `ReplayRouter` 仅用于可信内容。
- `exportRecordingDiagnostics(text, allowed)` 只返回来源、版本、计数与状态，不含事件内容。未授权返回 `undefined`。`actions-only` 表示仅动作，`gap` 表示缺片，`invalid` 表示无法读取。`ActionJournal.diagnosticState()` 返回 `ready`、`forbidden`、`gap`、`queued` 或 `unindexed`，持久确认不能证明已索引。构建后运行 `node examples/observation.mjs`。
- 已有 2.x 的 `onUpload(chunk)`、缓存和框架入口保持原样。旧整包服务可显式使用 `new SessionRecorder({ ...wholeUploadV1({ onUpload, fieldMapping, beforeUpload }) })`，从 `sigillum-js/observation` 导入适配器。仅接收从第零段开始的单次最终包，每次尝试按映射、处理、上传顺序执行一次。可通过 `environment(sessionId)` 提供获准的环境字段，默认空值。拒绝分片或恢复尾段，历史缓存用 `readLegacyChunks` 只读检查，保留原始缓存。微信视觉实验位于源码 `scripts/wechat`，不会自动装入 SDK。

## 3.x 第三期 · 离线联查

```js
import { createRecordingIndex, locateFeedback } from 'sigillum-js/observation';
const index = createRecordingIndex({ allowed: () => consent.link, allowExport: () => consent.exportIndex });
const detach = index.connect(() => session.snapshot()); // 也可在另一端调用 feedback.attach(index)，二选一
const span = index.begin('take-a', 0); // 第二个参数是实际播放器偏移毫秒
// 在下一次换页或暂停之前关闭，丢片用 span?.gap()
span?.end(7000);
const file = index.exportJSON();
const result = locateFeedback('R1', feedbackFile, file, access);
detach();
index.dispose();
```

切页空档或嵌套读取期间，合法区间无法启动时会记一次缺口。此后只展示候选，不自动跳转。重连时新索引从空状态开始，旧区间结束和旧解绑回调都不会影响它。停止使用时调用 `dispose()`。在 `createSafeReplay` 中，帧时间无效时停止播放。后续帧抛错时只卸载发生故障的视图，并原样抛出异常。

`access` 从可信宿主取得 `scope`、`identityEpoch`、`policyVersion`、`feedbackAllowed()` 与 `recordingAllowed(id)`。不能从待导入索引推导授权。索引只保存标识与时间，不含录像。撤权、换人时立即销毁并清理副本。每个索引最多 128 段。替换连接会清除旧索引，导出须在解绑前完成。

授权回调应同步且无副作用。一次查询可能多次调用回调。复核中任一匹配录像失去授权，整个查询返回 forbidden，不展示重叠候选或跳转时间。实际播放前仍需重新授权检查。

同一录像跨访问时要沿用播放器偏移，前一段的终点可以作为下一段的起点。若不同访问重复占用同一段播放时间，即使显式指定录像 ID 也只给出 `approximate` 候选。仅暂停导出会保留区间，撤回关联权限则清空区间，恢复后需重新连接。

只对 `unique` 或 `explicit` 返回 `seekMs`、`hitMs` 和不含终点的 `endMs`。区间按同运行实例、会话、发起访问和时钟代次匹配。默认回看五秒，最早到区间起点。重叠、时钟误差或未闭合区间均不自动跳转。宿主需要独立验证录像来源、权限和完整快照，限制播放范围。文件本身不具备真实性证明。

源码目录执行 `npm run example:viewer`，打开 `examples/offline/dist/index.html`。双库模板见 `examples/offline/pair.mjs`，微信视觉实验仍仅限 `scripts/wechat`。

### 多组件共用录制器

同一 React 入口中的多个 `useSessionRecorder` 分别订阅状态，卸载只解除当前订阅。使用 `useAutoRecord` 时，最后一个自动录制组件卸载才停止。Vue 插件持有录制器直到最后一个关联应用和自动录制组件卸载。挂载新组件不会自动恢复手动暂停的录制。显式 stop、pause 和撤权对共享录制器生效。

一个入口的单例采用首次初始化的上传和权限配置。不要同时用不同的单例入口启动同一个页面的录制。跨账号时先停录并按原权限处理存量，再重建实例。微信视觉开发入口仍单独验收。

React 组件可以先调用 `useSessionRecorder()`，再由同一入口的另一个组件提供初始配置。空闲时设置会话 ID 会同步到已挂载的订阅者，录制期间被拒绝的 ID 不会显示。清空录制会同步视图。请先按需导出再清空。

同一自动录制周期内，后来挂载的组件不会重新启动已经手动停止的录制。单独使用 Vue 的 `useAutoRecord` 时，如果上次由最后一个组件卸载自动停止，下次挂载会开始新会话。跨账号或撤权后应销毁旧实例，重新确认权限。

从根入口创建录制器并给 Vue 注入时，两个入口请使用相同版本，通过 `SIGILLUM_RECORDER_KEY` 提供同一个实例。组件卸载自动停录后，如果下一次访问中手动停止，后续挂载的 `useAutoRecord` 仍会保持停止。

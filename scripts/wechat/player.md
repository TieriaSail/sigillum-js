# 微信隔离回放 · Offline visual lab

```ts
import { createVisualPlayer } from './player';

const approved = { templateHash: 'demo', nodes: [{ id: 1 }] };
const recording = JSON.stringify({
  version: 1, recordingId: 'r1', templateHash: 'demo',
  frames: [
    { seq: 0, stream: 1, atMs: 0, kind: 'initial', tree: [{ id: 1, visible: true }] },
    { seq: 1, stream: 1, atMs: 500, kind: 'action', action: 'tap' },
  ],
});
const consent = new AbortController();
const player = createVisualPlayer(container, recording, 'r1', approved, consent.signal);
player?.seek(500);
consent.abort();
```

仅在获准的实验中从 `installVisualRecorder` 的 emit 接收帧，附加同一播放时钟的整数 `atMs`。录制 ID 与审核过的模板由宿主提供。只能导入单个录制的连续授权范围。不得将索引或文件内的字段当作许可。每份上限 4096 帧、2097152 个 UTF-16 码元，每个模板最多 32 个节点。重复或倒退的序号、倒退的时间、非法父节点会拒绝导入。

播放器用独立的禁脚本 iframe，只画布尔可见性和动作。缺口会清空画面直至完整首帧，模板不匹配显示 `missing-template`。canvas、地图、视频、相机、轮播和 WebView 只能由审核计划指定为占位。撤权后立即 abort 并清除应用保存的副本。

In the isolated lab, add integer playback offsets to approved projected frames. Supply the expected ID and reviewed template independently. Import only an authorized continuous recording. Each player uses a separate scriptless iframe. Missing sequences invalidate prior state. Unknown templates keep actions only. Special components are static placeholders. Abort on withdrawal. The player is excluded from SDK exports.

## V1 现场记录 · Device evidence

在 iOS、Android 微信分别记录设备档位、微信与基础库版本、模板摘要、增量包体、启动与更新耗时分布、暂停恢复、返回重载、缺模板、双实例、卸载和撤权。用独立计数器与唯一合成标记覆盖 data、补丁、组件、文本、URL、表单、dataset、缓存与导出。记录每轮原始数值与预算，越权读取或标记泄漏立即停止。上游输入摘要、许可证、第三方声明与编译补丁依 `upstream.lock.json` 和 `check.mjs` 复核。

Run `npm test -- __tests__/visualPlayer.test.ts __tests__/visualRecorder.test.ts` for local coverage. Keep per-device timing, size, read counters, synthetic markers and recovery evidence separate. iOS and Android acceptance remains pending.

### 回放边界 · Playback boundaries

录制器通过 emit 交给宿主的视觉帧没有自动轮转、落盘或断网补传。若要在实验中分段，宿主须同时检查帧数和文件长度，每份重新建立完整首帧。动作日志的持久化只覆盖动作。逐帧核对可用严格递增的合成毫秒值，实际同毫秒的多帧按序取最后一帧。父节点隐藏时子节点自己的布尔标记仍可为真。

撤权时同时调用 `player?.destroy()` 和 `consent.abort()`。如果其他监听器截断了 abort 通知，播放器会在下一次控制、查询或绘制时复核许可。暂停期间请显式销毁以立即移除画面。

The caller owns segmentation and previously exported frames. Each part needs a new baseline. Action storage does not persist visual files. Call destroy directly on withdrawal, including while paused. Control calls, status reads and rendering recheck the signal even if a prior listener stopped event propagation.

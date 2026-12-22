# Web 录制内核 · Web recording core

应用继续使用 `sigillum-js` 的 `SessionRecorder` 或 `getRecorder`。以下模块仅供维护者使用。录制器负责协调 rrweb、路由、页面监听和计时器，在外部回调可能重入之前保留当前会话的队列及缓存写入对象。

Use `SessionRecorder` or `getRecorder` from `sigillum-js`. These modules are internal. The recorder coordinates rrweb, routes, page listeners and timers. It captures a session's queue and journal before notifying callbacks that may restart it.

| 内部模块 | 职责 | Invariant |
|---|---|---|
| [Lifecycle](../src/recording/Lifecycle.ts) | 状态迁移、暂停时间和启动期控制队列 | A destroyed recorder cannot restart. Drain controls once the rrweb handle exists. |
| [Identity](../src/recording/Identity.ts) | 当前账号、待绑定账号、身份代次和缓存归属 | Changing credentials invalidates retries. Check ownership before exposing cached rows to application code. |
| [UploadQueue](../src/recording/UploadQueue.ts) | 固定重试内容、确认位置与最终分段 | Only a positive receipt advances delivery. The transport cannot change the original final marker. |
| [CacheJournal](../src/recording/CacheJournal.ts) | 缓存写入、归属标记、失败回退与停止时保存 | A reservation cannot advance the durable cursor. Release memory only up to the confirmed and persisted prefix when caching. |
| [Recovery](../src/recording/Recovery.ts) | 获取恢复锁、检查保留期、恢复快照、分段补传 | Recovery uses its own lease and cursor. Stop dispatching after an owner change. |

## 操作顺序 · Operation order

| 操作 | 当前会话行为 | Effect on outstanding work |
|---|---|---|
| `pause()` | 释放采集句柄 | Existing retries may finish. |
| `pause()` → `clearRecording()` | 放弃当前内存录制 | Cancel queued sends and retries. This cannot retract a dispatched request or delete durable rows. |
| `stop()` | 等待末段处理和缓存收尾 | A new recording gets an independent queue and journal. Await the original stop before changing credentials. |
| `destroy()` | 终止实例并解除监听 | No final upload is started. |

`stop()` 完成仅表示本次停止流程结束。旧版匿名缓存无法推断账号归属。后端仍需校验录制归属，按会话和分段幂等处理重复请求。已交给应用的请求由应用控制。

Completion of `stop()` does not guarantee delivery. Anonymous historical data has no inferred owner. Validate ownership and handle duplicate chunks on the receiving side. The app retains control of requests already dispatched.

## 验证 · Verification

- [公共行为测试](../__tests__/recordingContract.test.ts) 用独立状态表检查 180 条操作路径，并覆盖清空、重试和迟到回执。Run this same suite on the maintenance branch.
- [内部边界测试](../__tests__/recordingCore.test.ts) 覆盖状态、身份、队列、写入和恢复。These tests belong to 3.x only.
- [打包后浏览器场景](../scripts/browser/check.mjs) 在隔离 CI 运行。Local simulations cannot certify native browsers.

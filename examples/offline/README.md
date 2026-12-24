# Offline feedback lab · 离线反馈定位

1. 在调用项目安装两个本地 3.x 诊断包，复制 `pair.mjs` 和 `check.mjs`。运行 `mkdir sample && node check.mjs sample`，得到两份合成索引。已有实例可直接调用 `attachDiagnostics(session, feedbackGrant, recordingGrant)`。每端分别提供 `allowed()` 和 `allowExport()`。业务负责原有监听，连接器不安装平台钩子。
2. 在 Sigillum 源码仓库执行 `npm run example:viewer`。打开 `examples/offline/dist/index.html`，选择上述两个文件。输入 `R1`、`demo`、`1`、`p1`，确认有权查看并定位。R1 应在 take-a 的 6200 毫秒，建议从 1200 毫秒开始。R2 应在 take-b 的 500 毫秒。
3. 重新打开同一路由后才完成的 R1 仍归第一屏。只有请求的完成访问属于第二屏。没有状态写入来源时，先后顺序不能说明哪个响应覆盖了页面。索引不含录像，用户应单独授权后将结果交给对应的播放器。切勿从导入文件获取权限或下载地址。
4. 关闭区间后、解绑前分别导出。调用 `dispose()` 只移除连接器。撤权时立即销毁并清理先前副本。空项目示例中的固定许可仅用于合成样本。

For a new consumer, install both local SDK archives, copy the two modules, and run `mkdir sample && node check.mjs sample`. For existing sessions, borrow one with `attachDiagnostics`, giving each side its own read and export checks. End intervals before navigation or pause. Export before detaching. Dispose on revocation and clear earlier copies.

Build the viewer with `npm run example:viewer` in this checkout. Open `examples/offline/dist/index.html` and select the two synthetic JSON files. Use `R1` or `R2` with scope `demo`, epoch `1` and policy `p1`. R1 originated in take-a at 6200 ms and completed in the second visit. R2 originated in take-b at 500 ms. Timing does not prove a state overwrite. The viewer loads indexes only. Recheck independent permission and recording identity before playback.

## D3 task test · 任务实测

六名开发者交叉使用单库与联查两种路径，顺序各半。每轮使用不同合成编号，开始前清空旧结果。记录从拿到反馈到指出正确发起页、完成页、时刻和证据缺口的用时。增加重叠、撤权与卸载变体。至少五人三分钟内定位，零越权，卸载后原实例正常。自动脚本不能作为人工结果。

Use six participants, balance the order between standalone and combined flows, and vary synthetic identifiers. Measure time to identify the origin, completion view, timestamp and evidence gaps. Check overlaps, revocation and cleanup. Require five successes within three minutes, no unauthorized reads, and working original instances after detach. No human trial results are claimed.

## 单文件查看器 · Standalone viewer

运行 `npm run example:viewer` 后，直接打开 `examples/offline/dist/standalone.html`。内置脚本的摘要固定在页面策略中。四个示例无需网络、文件或授权勾选。它们使用合成数据调用实际定位函数。

| 选择 | 观察结果 |
|---|---|
| 跨页返回 | R1 从 demo-3 发起，在 demo-6 完成。色条标记建议起播到反馈落点的区间。 |
| 指定录像 | R2 匹配 take-b，落点为 500 毫秒。 |
| 区间重叠 | 同时列出 take-a 和 take-c，不推荐起播位置。 |
| 录像缺口 | 保留发起与完成访问，缺少覆盖该时刻的获准录像。 |

本地查询只读取已确认的文件。每份上限 512 KiB，编码为 UTF-8。反馈编号不存在、反馈无效或范围不符时不会读取录像索引。更换文件、修改范围或选择示例会取消确认。撤销确认后，正在进行的文件读取可能完成，返回内容将被丢弃。清空或离开页面会重置表单。示例保留文件选择，重新查询需要再次确认。确认框仅供本地人工核对，接入业务时仍须从可信宿主独立校验每份授权。

Open `examples/offline/dist/standalone.html` after running `npm run example:viewer`. It pins the bundled script digest and works without a server. The four buttons use synthetic data only. Read the late response from the originating visit, check an explicit recording, compare overlapping candidates, or inspect a gap. The colored bar shows only the lead-in to the hit. Overlaps and gaps provide no seek suggestion.

Select authorized UTF-8 indexes up to 512 KiB each. A missing, invalid or out-of-scope feedback point stops the lookup before reading the recording index. Changing files, changing scope or using a sample clears confirmation. Samples leave file selections intact. Withdrawing confirmation discards pending results, even if a read finishes. Reset or leave the page to clear the form. This local confirmation is a manual check. Applications must enforce independent host permissions.

### 同页验证 · Same-page checks

仅在 3.x 集成分支带有 `[joint]` 标记的推送中运行额外的托管浏览器验证。两个 SDK 的常规验证和安装保持独立。配对归档有有效期，更新时须同时核对 CI 中的运行编号和 `scripts/browser/joint.mjs` 中的清单。下载或校验失败时，本次联查无法通过。

The optional hosted integration job uses two immutable CI archives, two import orders and the standalone file in Chromium, Firefox and WebKit. It checks trusted button clicks before and after attach, disposal and listener removal, then imports the exported indexes into the viewer. To refresh the expiring partner artifact, review its successful run ID and the complete manifest together. Missing inputs fail the joint job. This synthetic host does not measure a real product or human performance.

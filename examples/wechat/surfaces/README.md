# 微信布局、组件和跨页回放 · Visual replay

独立实验。v3 指录像文件格式，与 SDK 的版本无关。原构建默认继续写 v1，可选择 v2。这里的页面使用单独的策略和构建目录，要求显式选择 v3。先部署支持该格式的查看器，再启用采集。现有 npm 包不会自动录制。

## 运行合成样本

在仓库根目录执行[原始归档校验](../README.md)的前几步，保留 work 与 archive 变量。

```sh
lab=examples/wechat/surfaces
node scripts/wechat/arms/prepare.mjs "$archive" "$lab/fixture" "$lab/policy.json" "$work/scene"
node "$lab/replay.mjs" "$work/scene" > "$work/visits.json"
```

[可执行示例](replay.mjs)模拟同一模板的两次访问，每次访问一个新的 recordingId，共六个分段。内存存储可用于观察重开行为，真实落盘需要宿主提供原子替换。演示的确认仅用于模拟，接入时按[分段回执要求](../README.md)处理。不要上传未经审查的样本。

## 构建与授权

按[策略](policy.json)逐一审核页面顶层节点，最多 16 个。顺序、种类、静态 id 必须与模板一致，顶层禁止条件和循环。id 只在构建和本地测量时使用，录像以固定位置识别节点。布局、滚动、组件状态和列表长度可能暴露阅读进度或业务选择。需要明确允许相应字段。授权判断函数应当同步、无副作用。

```js
const {record, templateMap, createSegments} = require('./miniapp/index.js')
const allowed = () => grants.visual && grants.scroll && grants.layout && grants.components
const queue = createSegments({
  ...binding, version: 3, storage, sha256,
  permitted: () => allowed() && grants.storage,
  persistTail: true,
})
const stop = record({
  version: 3, templateMap, emit: queue.emit,
  permitted: () => grants.visual,
  scrollPermitted: () => grants.scroll,
  layoutPermitted: () => grants.layout,
  componentsPermitted: () => grants.components,
})
stop.ready(() => page.data)
```

- 页面就绪时开始。主动转发时在业务更新完成后调用 `stop.update(() => page.data)`。也可按原说明选择自动跟踪，禁止同时使用两种方式。
- [布局示例](measure.mjs)使用 wx.createSelectorQuery，在页面渲染完成时调用 `queryLayout(stop, wx, pageTop)`。pageTop 为当前页面纵向偏移。选择器列表应与策略一致。通过 `stop.measure()` 取得单次回调，传入延迟读取函数。较新的测量、数据更新、页面滚动和退出使旧回调失效。查询失败时检查返回值和 stop.status()，不要重用旧回调。
- 采用文档坐标，单位为 CSS 像素。宽 1–4096、高 1–8192、左偏移 0–8192、上偏移 0–1000000、圆角 0–128。色板限定 paper、mist、teal 和 ink。不能导入任意 CSS、URL、类名、选择器或可执行内容。示例只保留指定顶层几何与安全样式，内部内容是遮蔽结构。
- 在页面的 onPageScroll 调用 `stop.scroll(() => event.scrollTop)`。在第 2 个顶层节点的 bindscroll 调用 `stop.scrollView(1, () => event.detail.scrollTop)`。第 4 个节点使用索引 3。只转发经授权的纵向偏移。内部滚动由 ARMS 原录制器生成 source 8，页面滚动为 source 1。两者独立恢复，实际位置受可滚动高度限制。
- 第 3 个节点是已审核的自定义组件。用 `stop.component(2, () => selected)` 传递一个布尔状态。组件用占位和开关状态表示。不会读取组件内部数据或执行组件模板。布局与组件使用受限的 source 5、6 投影，由 Sigillum 显式转发，未开启原版全局查询。
- 允许两层列表。外层按已批准的自有数据属性逐组读取子列表长度，内层不读取元素、标识和正文。可配置最多 16 组、每组 32 项，展开后的模板仍受 512 节点与 24 层约束。超出限制会拒绝构建或中止当前段。
- onHide 或 onUnload 调用 stop.hide()、stop() 和 queue.flush()，检查状态并释放队列。撤权立即停止采集、调用 queue.erase()、撤销查看权限并销毁播放器，另行清理已导出的副本。

## 中断与切页

`persistTail` 默认关闭。设为 `true` 后，从首帧开始每个有效事件同步替换队列内尚未封段的草稿，增加序列化与存储成本。草稿不向发送方暴露，重启后按同一绑定和权限重开队列，最后一次成功写入的草稿可与已封段文件按序补传。确认上一段时保留草稿。未完成的首次快照、失败写入和存储不可用时无法保证恢复。跨版本复用旧队列前应先完成补传。当前持久化要求单写入方以及可读回的原子替换，最多 32 段和 1048576 个码元。启用草稿时也适用这些限制。

高频滚动时可改用限频草稿。以下两个阈值只用于说明，需根据设备实测和可接受的丢失范围设置。

```js
const queue = createSegments({
  ...queueOptions,
  persistTail: { maxEvents: 16, maxIntervalMs: 250 },
})
```

两个参数都必须是正安全整数。每段首次形成可恢复快照时立即写入，此后每收到 16 个事件或事件时间距前次草稿达到 250 毫秒就写入，哪个先到就用哪个。按事件时间计算，没有后台定时器。静止时不会因等待 250 毫秒自动保存。仅在每次写入成功并且队列仍在正常录制时，突发退出最多丢失 15 个已接收但未再保存的事件。正在写入、失败写入和首次快照之前不适用此界限。正常切页应调用 stop.hide() 并检查 queue.flush()，主动封段会保留未到阈值的事件。撤权时直接清理，不等待下一次写入。

```js
import {createJourney} from './browser/index.mjs'
const grant = new AbortController()
const player = createJourney(container, [
  {recordingId: approvedFirst, segments: firstSegments},
  {recordingId: approvedSecond, segments: secondSegments},
], grant.signal)
player?.seek(7400)
const visit = player?.status().page
const complete = player?.status().complete
player?.destroy()
grant.abort()
```

宿主需独立核对授权范围、会话归属、文件摘要、时间基准和访问顺序。segments 为按序排列的原始字符串，从第 0 段开始。播放器检查页内版本一致、分段连续、快照衔接与页面退出，只有最后一次访问允许中断。页面之间的空档显示结束状态。page 从 0 开始，complete 反映最后一页是否有退出记录。最多 32 次访问、128 段、8192 个事件、2097152 个码元。

## English integration notes

Build a separate reviewed v3 fixture using the commands above. Pass explicit grants for layout, scroll, and component state. Forward only the chosen page and container offsets, one approved boolean per custom component, and the bounded geometry and palette of stable root slots. The example supports one nested list level. It never renders arbitrary CSS or component code.

Opt into persistTail only with a single writer, atomic storage, and a measured synchronous write budget. Reopen for delivery only. A failed write or an incomplete first snapshot cannot be recovered. Verify scope, IDs, checksums and page order before calling createJourney. Only the last visit can be incomplete. Destroy playback and erase local data on withdrawal.

Set persistTail to true for every event, or pass { maxEvents: 16, maxIntervalMs: 250 } to trade up to 15 accepted events for fewer writes between successful saves. Each segment saves its first complete state immediately. The interval uses incoming event timestamps, with no timer during idle periods. Flush on normal exit and erase immediately on revocation.

# 微信结构回放 · Reviewed WeChat replay

仅用于经过授权的隔离工程。采用 [@arms/miniapp-replay 0.1.0](https://www.npmjs.com/package/@arms/miniapp-replay/v/0.1.0) 的构建、录制与播放方式。使用锁定的原始 npm 归档，保留许可与第三方声明。没有改动现有 SDK 导出、动作入口或 2.x API。

[单包子路径的开发构建和接入示例](package/README.md)提供 Node 编译、小程序录制和浏览器回放三个独立入口。现有独立构建仍可按下文使用。

## 1. 构建

在包含依赖的 Sigillum 仓库根目录执行。使用新的空临时目录。以下示例不上传数据。

```sh
work=$(mktemp -d)
npm pack @arms/miniapp-replay@0.1.0 --ignore-scripts --pack-destination "$work" --registry=https://registry.npmjs.org
archive="$work/arms-miniapp-replay-0.1.0.tgz"
node scripts/wechat/check.mjs "$archive"
node scripts/wechat/arms/prepare.mjs "$archive" examples/wechat/fixture examples/wechat/policy.json "$work/build"
node examples/wechat/replay.mjs "$work/build"
node examples/wechat/scroll.mjs "$work/build" > "$work/scroll.json"
```

[fixture/index.wxml](fixture/index.wxml) 是一个编译输入。[policy.json](policy.json) 单独授权页面、顶层布尔字段和可读取长度的数组。更换页面、模板或许可清单后重新构建并复核 manifest.json。产物中 miniapp 只供微信端使用，browser 只供回放端使用。不要上传模板、构建清单或原始数据。上游版本、文件摘要和 P01 固定时间补丁见[编译说明](../../scripts/wechat/README.md)。

- 支持 view、block、text、button、scroll-view 的结构以及 wx:if、wx:elif、wx:else 组合。条件仅限获准的布尔标识符、括号、!、&&、||。允许单层 wx:for，最多 64 项。只读取获准数组的 length，不读取元素、键值和列表正文。
- 最多 32 个字段、24 层和按最大列表长度展开的 512 个节点。文本统一遮蔽。图片、视频、相机、地图、画布和 WebView 显示固定占位。页面样式、CSS 可见性、几何与像素不在范围内。
- 未支持的条件、隐藏属性、内联样式、未批准的列表、组件或编译警告会阻断该构建。不要通过放宽校验绕过缺口。本实验未覆盖动态模板、第三方组件内部状态、原生画面或手势轨迹。
- 上游 compiler 的时间补丁与运行时隔离分开处理。生成器把原录制器放入每次录制独立的局部作用域，Page、Component、wx 和页面栈均指向合成对象。提交给原录制器的页面只包含投影后的布尔值和空白列表项。生产包没有引入上游依赖。

## 2. 录制

将生成的 miniapp 目录整体放入获准的合成小程序工程。以下函数由页面在 onReady 调用。返回页面时在 onShow 为已经就绪的页面开始新的一段。每次使用新的 recordingId。本例假定已提供明确的授权回调、独占写入的 storage 和同步的 SHA-256 函数。

```js
const { record, templateMap, createSegments } = require('./miniapp/index.js')

function begin(page, binding, grants, storage, sha256) {
  const queue = createSegments({
    ...binding, storage, sha256,
    permitted: () => grants.visual && grants.persist,
  })
  const stop = record({
    templateMap,
    permitted: () => grants.visual,
    actions: () => grants.actions,
    emit: queue.emit,
  })
  const installed = stop.observe(page, page.setData)
  return { stop, queue, installed }
}
```

- binding 提供 scope、identityEpoch、policyVersion 和 recordingId。每个投影实例只服务一个页面。应在业务 onReady 中先确认权限，再接入。不要把全局 Page 或 Component 交给实验。
- observe 只接受已核对的可写自有 setData 和自有普通 data。跟踪一次原调用后的同步数据状态。若方法由原型继承或数据更新异步生效，请使用新实例的 `stop.ready(() => page.data)` 和业务更新完成后的 `stop.update(() => page.data)` 主动转发完整当前状态。两种方式择一。失败时保留业务原行为，检查 `stop.status()` 和 `queue.status()`。
- 首帧异步生成，等待期间最多暂存 128 个投影操作。字段缺失、数组超限、倒退时钟、重入或交付失败会终止当前段。使用 `stop.action('tap')`、`stop.action('longpress')` 或 `stop.addCustomEvent('mark')` 显式标记动作。动作另需授权，只传固定标识。不要传事件对象和业务载荷。
- 默认按 1000 次有效更新、300000 毫秒或 1048576 字节触发检查点。可设置 checkpointMaxMutations、checkpointMaxIntervalMs、checkpointMaxBytes。投影事件只含 ASCII。阈值在整次更新或动作完成时检查。事件包含 Meta、FullSnapshot、DomMutation、Touch 和受限 Custom。舍弃原始字段变更和设备信息。上游原版 Replayer 消费 events，导入器只接受本实验生成的文件。

## 3. 分段与恢复

上游 record 只通过 emit 交付事件。示例中由 Sigillum 提供可选的宿主队列。也可以传入自己的同步 emit，返回 false 即停止录制。使用 [replay.mjs](replay.mjs) 核对完整流程。

- `createSegments` 使用与 `createMiniAppStorage` 相同的 read/replace 约定。必须保证每个键只有一个写入方。示例的 Map 是演示存储。持久化需要宿主保证原子替换与写后可读。
- 默认累计 50 个增量或下一事件时发现已经过 10 秒即封段，遇到快照与大小上限也会提前封段。没有后台定时器。每段都有独立首帧。每段至多 262144 个码元，队列最多 32 段，序列化上限 1048576 个码元。异常时保留已写入前缀，未封段数据在进程中断时可能丢失。
- onHide 或 onUnload 调用 `stop.hide()`、`stop()` 和 `queue.flush()`，检查返回值和状态。首帧尚未就绪时不会伪造可播放文件。正常移交前调用 `queue.dispose()`。重启后用同一绑定重开旧队列只做补传，以新编号开始后续录制。
- `queue.peek()` 返回最早一段的 index、bytes、sha256。网络发送由已获授权的宿主负责。只有可信接收方确认同一绑定、段号、摘要、durable 为 true 且 status 为 accepted 或 duplicate，才调用 `queue.acknowledge(receipt)`。回执丢失就重发相同字节。不得将本地计算的摘要当作远端回执。
- 撤权时立即调用 `stop()`、`queue.erase()`、`player.destroy()` 和 `grant.abort()`。若删除返回 false，保留失败记录并重试。应用另行处理已经导出和发送的副本。队列不实现远端删除。

## 4. 回放

从生成的 browser 目录引入。把获准的原始段字符串和独立确认的 recordingId 传入。文件版本、顺序、父子路径、标签和大小均在挂载前验证。不要重新排列字段或把通用 ARMS 录像直接导入受限播放器。

```js
import { createPlayer } from './browser/index.mjs'
const grant = new AbortController()
const player = createPlayer(container, segment.bytes, recordingId, grant.signal)
player?.seek(120)
player?.setSpeed(1.5)
player?.play()
player?.pause()
player?.destroy()
grant.abort()
```

原版 Replayer 负责时间轴、检查点和跳转。隔离渲染器只在禁脚本 iframe 中用固定的本地标签和样式展现结构。回放不要求模板文件。未做真机验收或生产开销承诺。

## 5. 可选的页面滚动

默认保持录像格式 v1。需要记录页面纵向滚动时，录制和队列同时选择录像格式 v2，另行取得滚动许可。这是文件版本，与 SDK 的 2.x 和 3.x 版本无关。见[可执行样例](scroll.mjs)和[引擎维护说明](../../scripts/wechat/maintenance.md)。

```js
const queue = createSegments({
  ...binding, storage, sha256, version: 2,
  permitted: () => grants.visual && grants.scroll && grants.persist,
})
const stop = record({
  templateMap, version: 2, emit: queue.emit,
  permitted: () => grants.visual,
  scrollPermitted: () => grants.scroll,
})
// 在页面就绪后初始化。在业务更新完成后显式调用 stop.update。
stop.ready(() => page.data)
function onPageScroll(event) {
  stop.scroll(() => event.scrollTop)
}
```

在已有页面回调中转发滚动数值，保留原有业务逻辑。只采集授权时主动提供的页面纵向偏移。沿用 ARMS 的页面滚动 source 1，未处理 scroll-view 的内部滚动 source 8。相邻重复位置合并，回弹负值按 0 处理，取整后上限为 1000000 像素。无效读数会终止当前段。位置可能反映阅读进度，应按敏感数据管理。许可失效时立即执行前文的撤权清理。

v2 首帧、检查点与重新封段时保存位置。createPlayer 能读取两种格式。player.status().scrollTop 表示目标偏移，实际滚动范围受遮蔽后内容高度限制。切勿把 v2 发送到仅支持 v1 的查看器，禁止仅修改版本号来转换文件。

## English integration notes

Build the fixture with the commands above. Keep the generated miniapp and browser directories separate. The former uses a private instance of the pinned recorder and a reviewed local map. The latter uses the original Replayer for seek and playback with a scriptless renderer. Each file carries its own masked baseline and structural patches.

Use one recording per page and grant. Call observe only for a known writable own method with synchronous data updates. Otherwise explicitly forward a lazy full state with ready and update on a fresh instance. Never mix both modes. The queue stores sealed parts only. Use one writer, resend identical bytes after lost responses and advance only after matching durable receipts. On withdrawal stop capture, erase local storage, destroy playback and discard all exported copies. Device validation is pending.

The default file format remains v1. Opt into file version 2 on both recorder and queue only after deploying a dual-version reader. Require scrollPermitted, include scroll consent in storage authorization, and forward only the lazy page scroll offset. The viewer restores that target at checkpoints and on segment recovery. Component scrolling and pixel-level fidelity are outside this profile.

## 6. 顶层布局与跨页实验

[受限布局、组件滚动、两层列表和跨页回放](surfaces/README.md)使用单独的 v3 录像策略及示例。原有 v1 和 v2 读取与写入仍按本页约定。可为队列显式启用 persistTail 来保护最近一次成功写入的未封段数据。默认关闭，启用前需评估同步写入开销。

See the [v3 fixture and API](surfaces/README.md) for measured layout, independent scroll views, nested lists, page transitions and opt-in tail persistence.

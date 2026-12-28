# Sigillum 微信视觉子路径 · WeChat subpaths

一个 `sigillum-js` 包，共用 SDK 版本、上游锁和维护流程。当前仅限本地私有开发构建。常规 npm 包保留原有八个入口，尚未开放这三个子路径。需要显式开启并在微信环境验收。不要将开发归档用于发布。

| 入口 | 运行位置 | 公开方法 |
|---|---|---|
| `sigillum-js/wechat/compiler` | Node 构建机 | `compile(project, policy)` |
| `sigillum-js/wechat/recorder` | 小程序 | `createRecorder(options)`、`createSegments(options)` |
| `sigillum-js/wechat/player` | 回放页面 | `createPlayer(container, file, recordingId, signal)`、`createJourney(container, visits, signal)` |

### 创建本地开发归档

在 Sigillum 的集成分支根目录，使用 Node 22、npm 和 tar。常规验证通过后，用同一个上游归档创建开发构建。操作不会上传数据或覆盖原候选包。以下命令仅在测试目录安装。

```sh
npm ci
npm run verify
work=$(mktemp -d)
npm pack @arms/miniapp-replay@0.1.0 --ignore-scripts --pack-destination "$work" --registry=https://registry.npmjs.org
archive="$work/arms-miniapp-replay-0.1.0.tgz"
node scripts/wechat/package/check.mjs "$archive" "$work/preview"
mkdir "$work/app"
cp examples/wechat/package/compile.mjs examples/wechat/package/record.cjs examples/wechat/package/play.mjs "$work/app/"
root="$PWD/examples/wechat/surfaces"
(
  cd "$work/app"
  printf '%s\n' '{"private":true}' > package.json
  npm install --ignore-scripts "$work/preview/sigillum-js-wechat-preview.tgz"
  node compile.mjs "$root/fixture" "$root/policy.json" plan.json
)
```

文件名用于区分构建。安装后只使用 `sigillum-js` 这一包名。在已有工程中安装同名归档会替换该依赖的来源。使用单独测试工程，避免更改生产锁文件。

### 构建时审核

```js
import { compile } from 'sigillum-js/wechat/compiler'
const templateMap = compile(projectDirectory, approvedPolicy)
```

输入为可信的本地项目目录及逐页审核的策略。返回可以写入 JSON 的脱敏模板计划。原始 WXML、选择器和组件属性不会进入计划，获准字段名和条件仍保留在本地。仅在构建环境运行编译器。替换模板或字段时应重新审核并生成计划。小程序只加载随代码分发的可信计划。禁止从录像、网络响应或用户输入选择引擎、策略或模板计划。

### 小程序录制

```js
import { createRecorder } from 'sigillum-js/wechat/recorder'
import templateMap from './plan.json'

const stop = createRecorder({
  templateMap, version: 3,
  permitted: () => grants.visual,
  layoutPermitted: () => grants.layout,
  scrollPermitted: () => grants.scroll,
  componentsPermitted: () => grants.components,
  emit: event => acceptedQueue.emit(event),
})
const started = stop.ready(() => page.data)
```

`grants`、`page` 和 `acceptedQueue` 由宿主提供。以上对应 surfaces 示例。其他模板按实际授权选择录像格式。导入时不启动录制。若启动失败，调用 stop()，保留业务路径。首次渲染后再开始采集。在业务更新完成后使用 stop.update(() => page.data)，或单独使用 stop.observe 观察自有的 setData。两者只选一种。布局通过 stop.measure() 申请一次性回调。用 stop.scrollView 和 stop.component 转发已批准的滚动与布尔值。

队列可使用 createSegments，提供独立的存储授权、原子替换、摘要和回执。普通退出依次调用 stop.hide()、stop()、queue.flush()，检查失败，再执行 queue.dispose()。撤权时立即停录、queue.erase() 和销毁播放器，另行处理已导出副本。不要把事后过滤当作读取授权。

若选择自动观察，下面这行替代上例的 `stop.ready(...)`。传入宿主确认过的原始方法。若页面代理忽略或替换了安装操作，观察器返回失败。停止此次录制，保留业务本身的 `setData` 调用。撤权时若 `queue.erase()` 返回 false，保留队列句柄以便重试删除。队列已停止交付，底层存储可能仍有数据。

```js
const started = stop.observe(page, originalSetData)
if (!started) stop()
```

录制端支持 CommonJS，也可以通过构建工具处理 ESM 导入。若小程序工具链不能解析子路径，先将 record.cjs 打包为面向小程序的 CommonJS 模块。不要深度导入 dist。类型检查建议显式列出项目需要的全局类型，避免自动载入无关的传递类型。空白 TypeScript 测试项目可用 `"types": []`。保留 strict，业务项目按需列入微信和 Node 类型。

### 浏览器回放

```js
import { createJourney } from 'sigillum-js/wechat/player'

const grant = new AbortController()
const viewer = createJourney(container, approvedVisits, grant.signal)
viewer?.seek(2400)
viewer?.play()
// 撤回查看权限
grant.abort()
```

宿主先独立核对权限、归属、摘要和时间顺序。每次访问包含 recordingId 及按序排列的原始分段字符串 segments。只有最后一次访问允许中断。单段可使用 createPlayer。导入异常时拒绝挂载，保留业务页面。

### 兼容与回退

本地构建会增加安装归档体积。使用单独入口，避免将播放器和 Node 编译器引入小程序。先部署可读取 v1、v2、v3 的查看器，再启用新录像。停录并按原权限和版本排空持久化队列，保留历史读取器，然后移除微信视觉入口的引用并恢复原依赖。使用原有 `sigillum-js/miniapp` 入口的动作录制无需改变。

### English

The private build adds three explicit subpaths to the same SDK. The public package does not expose them yet. Build and check it with the commands above in a trusted checkout. Install the tarball only in an isolated test project. Generate a reviewed, local JSON plan in Node, pass it to createRecorder in the mini program, and load the separate player only in the replay UI. Never use recording data as a template or policy. ESM and CommonJS use the same recorder ownership checks.

Use `stop.observe(page, originalSetData)` in place of `stop.ready(...)` for automatic observation. Stop recording if installation fails. If `queue.erase()` returns false, retain the handle and retry deletion after storage recovers. Delivery stops even if the stored bytes remain.

Grant access before reading data. Authorize storage separately. Stop capture, erase the queue and abort playback on withdrawal. Verify ownership and file integrity before playback. Keep readers available for all retained formats when rolling back. WeChat IDE and physical device validation are still outstanding.

### 静态色板、原生占位和页面返回

[测试模板](native/index.wxml)配合[策略](native/policy.json)和[样式文件](native/index.wxss)使用。每个顶层区域只允许一条静态 ID 规则，并且仅含 background-color 与 border-radius。使用示例中的四个精确色值。圆角为 0 到 128 的整数 px 或 rpx，换算后不得超过 128px。未知规则、选择器、重复项和外部引用均拒绝。编译时只输入该页审核过的样式子集，不读取线上样式。

```js
// 构建机
import { compile, compileStyles } from 'sigillum-js/wechat/compiler'
const plan = compile(project, policy)
const tokens = compileStyles(reviewedWxss, policy)
```

```js
// 小程序中，stop 是已 ready 的 v3 录制器。测量由宿主按审核顺序执行。
const accept = stop.measureLayout(tokens, viewportWidth, pageScrollTop)
if (accept) queryApprovedRects(rows => accept(() => rows))
```

宿主应检查返回节点及顺序，提供 left、top、width 和 height 四个数值。布局读取延迟到授权及当前测量有效性检查之后。数据更新、滚动、重新预约或卸载会使旧测量失效。拒绝授权时停止采集。无效几何或无效样式计划会标记缺口。不要传入录像中的样式或模板。

标为 placeholder 的 canvas、video、map 仅保留区域几何及受限色板，不采集资源、地理数据、画面或业务属性。不能有子节点、动态 ID、条件、循环或自身显隐样式。自定义组件仍仅支持单独授权的布尔状态。动态列表按既有上限投影，超出上限需降级。

[访问示例](visits.mjs)由宿主为每次 show 创建新授权、录制器、分段队列和唯一 recordingId，返回上页也创建新访问。onHide 和 onUnload 绑定该次访问的句柄，迟到回调无法关闭新访问。dispose 立即停录，不生成结束事件。撤权还要清除存储、已导出副本和播放界面。隔离演练见 [native.mjs](../../../scripts/wechat/package/native.mjs)。

### Static styles and page returns

Compile the reviewed ID-only WXSS subset with compileStyles. Reserve a measurement with stop.measureLayout after rendering. Supply rectangles in the reviewed order only while authorized. Native media, map and canvas surfaces remain empty boxes. Start a fresh recording ID on every show, including returns. Close only that visit's handle, erase retained files separately on withdrawal and keep untrusted input out of the template and style plans.

### 查询与回执失败

`peek()` 在存储暂时不可读时返回 undefined，宿主需稍后重试。只有存储仍与当前写入方一致时才返回待发段。回执必须是具有所需自有数据属性的对象。数组、访问器或无法读取的字段均不能作为持久化确认。请检查 `acknowledge()` 的返回值。无效回执保留待发段和当前未封段数据。实际写入失败时会进入 gap，停止当前录制并按原绑定检查恢复。撤权后立即擦除，切勿继续发送。

### Delivery failures

An unavailable read withholds delivery. Retry `peek()` after storage recovers. A receipt must supply the required own data properties. Invalid receipts leave the pending and unsealed data intact. Check the result of `acknowledge()`. A failed write puts the queue in gap. Stop capture and reopen authorized data under the original binding. On withdrawal, erase retained data and stop delivery.

# Visual projection experiment · 视觉字段投影实验

仅用于隔离样例。传入由可信模板确定的顶层布尔字段名，最多 32 个。使用独立的视觉许可检查。每次从源数据读取之前检查许可，拒绝时不调用数据提供者。停止、换页和切换账号时应立即关闭，下一段重新授权。调用方必须单独处理已取得的副本。

This internal fixture projects explicitly approved visibility flags. Use a fresh instance per grant and page. Supply a lazy source that returns the original object without enumerating it. Release previously returned frames separately on withdrawal.

```ts
import { createFlagProjection } from './projection';

let allowed = true;
const projection = createFlagProjection(() => allowed, 'active');
projection.capture('initial', () => ({ active: true, text: 'omitted' }));
projection.capture('patch', () => ({ active: false }));
allowed = false;
projection.close();
```

首帧必须包含全部允许字段。补丁只返回存在的允许字段。缺失首帧、晚安装、访问器或非布尔值会终止这一段并报告 `gap`。实验只接受平面样本，不支持嵌套路径、动态模板或整个渲染树。不得把真实的任意 `setData` 输入直接当作平面样本。未安装全局包装、引入外部录制器或改变动作录制入口。

The first frame needs every allowed flag. Patches may be sparse. A missing baseline or an invalid approved value ends this stream with a gap. Only flat fixtures are supported. The code does not register hooks or enable visual capture in the SDK.

Run the executable examples from the repository root. 在仓库根目录执行示例与回归测试。

```sh
npm test -- __tests__/wechatProjection.test.ts
```

## Isolated visual recorder · 隔离录制器

`selectTemplate(bytes, manifest, page, allowed)` 在构建期检查编译结果摘要、页面和布尔许可清单，仅支持由简单 `wx:if` 控制的 view 树。运行时只传入选出的节点、父节点与字段，避免传入模板正文。审核并固定模板哈希，禁止从不可信文件自行生成许可。

```ts
import { installVisualRecorder } from './recorder'
const recorder = installVisualRecorder(host, {
  expected: { Page: originalPage, Component: originalComponent },
  permitted: () => consent.visual,
  templateHash: approvedHash,
  template: () => approvedPlan,
  emit: frame => frames.push(frame),
})
// 前置安装，已有动作入口转发同一个事件对象
recorder?.action(page, event, 'tap')
recorder?.stop()
```

每次隔离运行只绑定一个已确认的模板。未能在注册前安装时调用 `late()` 标记缺口。仅接受实例上可写的自有 `setData` 方法和普通数据字段。不可确认归属、动态表达式、嵌套数据路径和授权变更都不得推测画面。仅支持约定的平面布尔补丁，宿主不得传入未审核的动态模板。没有动作回放权限时宿主不得转发动作。停止后宿主负责清除之前导出的副本。

Use one reviewed template per isolated run. The compiler selection verifies the map digest and supports simple nested conditional views only. Install before registration, report late starts, forward only separately approved actions, and stop on withdrawal. Only own writable methods and flat boolean state are supported. No visual runtime enters the published entry points. Run `node scripts/wechat/check.mjs <pinned-archive.tgz>` and `npm test -- __tests__/visualRecorder.test.ts`.

### 生命周期回退 · Lifecycle fallback

若 Page 或 Component 从原型继承生命周期方法，实验保留传入的定义并标记缺口。请使用自有的生命周期方法和可写的自有 setData 进行实验。若 onLoad 或 attached 同步抛错，录制器清理这次挂载的包装，标记缺口，并把同一个异常交还给宿主。

Inherited lifecycle methods keep their original registration and produce a gap. Use own lifecycle methods and a writable own setData in the lab. If onLoad or attached throws synchronously, the recorder retires that installation, reports a gap and rethrows the same exception.

### 退出和重装 · Teardown and remount

同时最多跟踪 64 个页面与组件实例。超出容量的实例沿用原方法，该段记录缺口。卸载后可重新注册实例，从完整首帧开始。停止时只恢复仍归本次安装持有的方法。宿主保留的旧包装仅转发原调用，不再录制。退出时显式停止，清空宿主保留的帧，并销毁对应的播放器。

```ts
function withdraw() {
  consent.visual = false
  recorder?.stop()
  player?.destroy()
  frames.length = 0
}
```

A single installation tracks up to 64 live instances. An overflow produces a gap and leaves the method untouched. Retained wrappers forward to the original method after teardown. Never use a previously exported copy after withdrawal.

# 微信回放引擎维护 · Engine maintenance

## 维护分工

当前使用固定的 npm 原始包。编译器、录制器和播放时间轴来自上游。Sigillum 维护授权、脱敏、更新顺序、分段、版本校验与隔离渲染。上游源码仓库仍未独立核实。归档声明的 gitHead 只用于版本核对。历史模板实验与 npm 公开入口均保持独立。

- [接口](engine.ts)定义受信构建代码使用的 CaptureEngine 与 Clock。录制端传入已审核的计划和投影状态。打开实例时禁止交付，start 时先交付页面元数据再交付同步或异步首帧。更新、动作、退出的事件必须在相应操作内同步完成。关闭可在回调期间发生。迟到的补丁会结束当前录制，不能借用上次更新时间。
- [适配器](arms/adapter.ts)封装合成页面、生命周期、原版录制器、播放重置和检查点之前的滚动事件。时间轴通过 reset、event、progress 交付经验证的录像。替代实现由代码注入 createRecorder 和 mountClock。录像无法决定引擎、模块地址或执行代码。
- [独立构建](arms/prepare.mjs)默认仍绑定 ARMS。构建清单记录引擎接口版本、上游版本、P01、输入与输出摘要、支持的录像格式和默认格式。新增引擎须提供自己的模板准备方法并通过同一组宿主和录像测试。当前替代实现仅用于测试。

## 上游更新

每月检查 npm 最新稳定标签。遇到影响宿主启动、基本功能或用户数据的问题，立即单独评估。命令在 Sigillum 仓库根目录执行。

```sh
node scripts/wechat/upstream.mjs check
```

命令复核上游锁、两个 CI 下载点、已锁版本和 latest 对应的 npm 元数据。退出码 0 表示一致，2 表示版本不同且需要审查，其他非零值表示核对失败。元数据查询失败时保留原版本。它不会改写锁文件或自动批准升级。

如要检查新包，用上一步报告里的确切版本替换下面的示例号。只读比较工具会重新确认它仍匹配 latest 的完整性摘要。若 latest 已变化，重新开始检查。

```sh
work=$(mktemp -d)
version=0.1.0
npm pack "@arms/miniapp-replay@$version" --ignore-scripts --pack-destination "$work" --registry=https://registry.npmjs.org
node scripts/wechat/upstream.mjs inspect "$work/arms-miniapp-replay-$version.tgz"
```

1. 记录变化的文件、许可、第三方声明、协议枚举、编译器输出、录制时序和 Replayer 重置行为。inspect 通过标准输出读取成员，不执行候选代码。摘要只能确认字节，不能代替源码审阅。
2. 在独立分支人工核对变更。批准试验后再更新 [锁文件](upstream.lock.json)、验证工作流与联合浏览器脚本的下载地址。审查 P01 是否仍需要。匹配失败必须停下核实。不要批量替换历史样本或删除旧版导入器。
3. 用原版和候选分别构建相同合成页面并比较节点树、事件序列、权限、宿主调用、包体和开销。运行 [示例](../../examples/wechat/README.md) 的归档检查和完整 npm run verify。执行托管 CI 的三浏览器独立及联合验证，保留当前版本用于回退。微信设备另行验收。
4. 用户 API、许可或录像语义有不兼容变化时，在采用前提交决策。回退时成组恢复编译器、适配器和锁。若已写入新格式，保留能读取它的查看器。上游停止维护或补丁长期侵入内核时，再评估可验证源码的 Fork 或替换引擎。

## 历史录像

- [原始 v1 文件](history/structure-v1.json)取自集成提交 22d0fbb 的合成测试输出。其 SHA-256 固定在 [校验器](history/check.mjs) 中。默认录制同一场景时要求逐字节相同。请勿使用格式化工具改写 JSON。
- 新录像格式须新增独立样本和读取规则，标明默认写入版本，测试双向定位、跨检查点、结束和重启补传。未识别的版本、混合字段或异常路径在挂载前拒绝。旧版查看器不会自动理解新格式。
- 先部署可以同时读取新旧格式的播放器，再逐步开启新的写入方式。恢复队列时使用原始版本、绑定和授权，切换写入格式时开始新的 recordingId。协议版本与 SDK 版本、ARMS 版本分开演进。

## English summary

Keep the audited upstream release pinned. Run the monthly metadata check and inspect changed archives before any isolated trial. Exit 2 requires manual review. Neither command approves or installs a release. Keep the compiler patch, notices and both independent CI download pins under review. The capture session and playback clock are internal build-time ports. A recording never selects the backend. Preserve historical bytes, deploy compatible readers first and keep them available on rollback.

## 布局格式与回退

[滚动 v2 原件](history/scroll-v2.json)来自 70b66a1 的隔离 CI，与 v1 一起逐字节验证。新的 [v3 示例](../../examples/wechat/surfaces/README.md)需显式审核顶层布局与独立授权。只读查看器支持三个版本。不同模板的写入格式见构建清单。未安装新版读取器前不要分发 v3 录像。persistTail 默认关闭，回退写入方前应先用支持草稿的版本排空持久化队列。

## 同包子路径

[开发构建](../../examples/wechat/package/README.md)只生成同名、同版本的私有归档。复用同一份上游锁、编译器补丁 P01、模板审核代码、录制器隔离和播放器。维护时从项目根目录执行常规验证和 package/check.mjs。该检查在隔离目录解包，比较八个原有入口的两种模块构建、第三方声明和声明文件，运行公开入口的消费者示例。联合任务另外在三个浏览器中对照独立查看器和开发包查看器。

不要将试验文件写进常规 dist、改写已验收归档或在发布流程替换文件。微信设备验收和公开入口评审通过后，再将明确列举的子路径纳入常规构建与发布验收。保留现有入口、许可、历史读取和禁止自动启动的行为。无需单独的 npm 名称、版本或发版流程。

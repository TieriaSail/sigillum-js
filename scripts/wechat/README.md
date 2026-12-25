# 微信模板编译隔离实验

[引擎维护与升级流程](maintenance.md) · [完整录制和回放示例](../../examples/wechat/README.md)

## 仅编译模板

仅使用可信合成工程。单独运行 compile.mjs 时不接入录制和播放运行时，模板、告警、表达式和产物均留在本地。`coverage=static-only` 仅代表静态编译未给出告警，无法证明真实设备的画面还原能力。`gap` 表示编译器已报告边界，禁止把缺失内容当作空白页面。

在新临时目录执行 `npm pack @arms/miniapp-replay@0.1.0 --ignore-scripts --registry=https://registry.npmjs.org`。回到本库后执行以下命令，最后一个参数须为尚不存在的目录。

```sh
node scripts/wechat/check.mjs /tmp/example/arms-miniapp-replay-0.1.0.tgz
node scripts/wechat/compile.mjs /tmp/example/arms-miniapp-replay-0.1.0.tgz ./trusted-fixture ./local-build
```

输入归档的 URL、SHA-512、SHA-256、逐文件摘要和 npm 声明的 gitHead 均在 [上游清单](upstream.lock.json)。尚未验证对应源码仓库。先检查归档，再在独立临时目录中解压和比对全部文件。只调用 compiler。输出保留 Alibaba Cloud 的 MIT 许可和第三方声明。不得发布模板原文或把编译器放入动作入口。

P01 用固定纪元替换编译器唯一一处生成时间。原版在不同时间编译同一工程时 pages 的短哈希不变，完整产物的字节不同。修订后 `generatedAt` 是占位值，不能当作采集或构建时间。摘要覆盖修订后的编译器和完整模板文件。换版必须重新审核来源、权利声明、精确匹配点和输出差异。上游可以固定时间且重复构建逐字节一致后删除 P01。

## 从编译到回放 · From compilation to replay

编译通过后仍需按[许可清单选择节点](projection.md)。隔离实验接受至多 32 个有简单布尔条件的 view，支持同一字段控制多个节点。动态模板、循环、样式控制、嵌套字段、自定义组件和原生组件都不能直接成为已审核的可见性计划。选择失败时保留缺口，不能把未识别的页面显示为已还原。运行时的 Component 生命周期测试仅验证实例隔离。

Run the archive check above for template boundaries. Then run the following tests for projected state, independent lifecycles and [offline playback](player.md). They use synthetic hosts. They do not measure WeChat device performance or visual pixel fidelity.

```sh
npm test -- wechatProjection wechatLifecycle wechatRoundtrip visualRecorder visualPlayer
```

## 使用上游录制器与播放器 · Upstream runtime lab

[受限结构回放示例](../../examples/wechat/README.md)在独立目录生成微信 CommonJS 模块与浏览器 ESM 模块。构建时验证同一份 @arms/miniapp-replay 0.1.0 归档，复用其模板编译器、原版录制器和 Replayer。使用显式字段许可与固定的渲染规则。原有 selectTemplate 和布尔回放接口仍按原规则工作。两条路径都不随 SDK 安装自动启用。

Use the [end-to-end example](../../examples/wechat/README.md) for the separate, reviewed event profile. The original boolean projection remains available. Neither experiment is exported by the published SDK.

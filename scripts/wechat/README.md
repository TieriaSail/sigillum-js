# 微信模板编译隔离实验

仅使用可信合成工程。工具没有接入录制和播放运行时，模板、告警、表达式和产物均留在本地。`coverage=static-only` 仅代表静态编译未给出告警，无法证明真实设备的画面还原能力。`gap` 表示编译器已报告边界，禁止把缺失内容当作空白页面。

在新临时目录执行 `npm pack @arms/miniapp-replay@0.1.0 --ignore-scripts --registry=https://registry.npmjs.org`。回到本库后执行以下命令，最后一个参数须为尚不存在的目录。

```sh
node scripts/wechat/check.mjs /tmp/example/arms-miniapp-replay-0.1.0.tgz
node scripts/wechat/compile.mjs /tmp/example/arms-miniapp-replay-0.1.0.tgz ./trusted-fixture ./local-build
```

输入归档的 URL、SHA-512、SHA-256、逐文件摘要和 npm 声明的 gitHead 均在 [上游清单](upstream.lock.json)。尚未验证对应源码仓库。先检查归档，再在独立临时目录中解压和比对全部文件。只调用 compiler。输出保留 Alibaba Cloud 的 MIT 许可和第三方声明。不得发布模板原文或把编译器放入动作入口。

P01 用固定纪元替换编译器唯一一处生成时间。原版在不同时间编译同一工程时 pages 的短哈希不变，完整产物的字节不同。修订后 `generatedAt` 是占位值，不能当作采集或构建时间。摘要覆盖修订后的编译器和完整模板文件。换版必须重新审核来源、权利声明、精确匹配点和输出差异。上游可以固定时间且重复构建逐字节一致后删除 P01。

# P2 本地设计工具

P2 的设计角色提交一组界面状态。每个状态有固定标识、可见标题、正文、操作和呈现方式。OpenPencil CLI 0.17.0 在本机生成可继续编辑的 .fig 文档，并用同一份图层数据导出 PNG。适配器用 CLI 重新打开 .fig，核对原生画框与文字图层数量。项目墙能按版本查看截图并下载源文件。[OpenPencil CLI 官方参考](https://openpencil.dev/reference/cli)

## 安装

从项目根目录运行。独立锁文件固定设计工具及其传递依赖。

```sh
mkdir -p .multiagenter/p2-tools
cp tools/openpencil/package*.json .multiagenter/p2-tools/
npm ci --prefix .multiagenter/p2-tools --ignore-scripts --no-audit --no-fund
.multiagenter/p2-tools/node_modules/.bin/openpencil --version
node --test test/p2-design.test.mjs
```

若工具已另行安装，可将 `MULTIAGENTER_OPENPENCIL` 设为 0.17.0 可执行文件的绝对路径。查找顺序为该配置、PATH、状态目录各祖先下的 `.multiagenter/p2-tools`。单独运行集成测试时可显式指定工具路径。

渲染默认使用 macOS 的 Arial Unicode MS，或 Linux 上的 Noto Sans CJK。可以用 `MULTIAGENTER_DESIGN_FONT` 指定有中文字形的本地字体文件。CLI 采用严格字体模式导出，字体文件只在当次渲染的临时目录参与排版。最终 .fig 内保留可编辑文字和字体名称，接收者可在装有该字体的设计编辑器中还原字形。

## 查看固定版本

每一版在当前状态目录的 `designs/<任务 ID>/v<版本号>/` 下有 `design.fig`、`preview.png` 和 `design.json`。清单记录源文件、预览和每个屏幕内容的 SHA-256。再次提交同一版会复用已固定的文件，存在不同内容时必须产生新版。局部改版会保留未受影响的状态规格。工作台可按分区摘要判断哪些确认仍然有效。

```sh
.multiagenter/p2-tools/node_modules/.bin/openpencil info /path/to/design.fig --json
```

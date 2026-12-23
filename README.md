# Multiagenter

Multiagenter 是一套在本机运行的研发工作台。给出 Git 工程和需求，先审方案与验收项，再由 Agent 在独立工作树实施。项目墙记录你批准的版本、执行的命令、候选提交和每项验收结果。缺少必要的独立验收时，候选保留在「待验收」。

[仓库与数据边界](docs/repositories.md) · [架构与自举协议](docs/architecture.md) · [开源执行计划](docs/oss-plan.md) · [接入跨仓验收器](docs/verifier.md) · [贡献指南](CONTRIBUTING.md) · [安全边界](SECURITY.md) · [Apache-2.0](LICENSE)

## 五分钟体验

已在 macOS 上验证。需要 Node.js 24、npm、Git 和 POSIX shell。桌面环境要允许监听本机回环地址，并能启动 Codex CLI 的系统沙箱。首次安装需要访问 npm 或使用已备好的缓存。已有本体仓的用户可直接在仓库根目录从 `npm ci` 开始。

```sh
git clone https://github.com/Dragonwarri0r/multiAgenter.git
cd multiAgenter
npm ci --ignore-scripts --no-audit --no-fund
npm run doctor
npm run demo
npm run demo:multi
```

安装完成后，两个演示均可离线运行，无需模型登录、设计软件、外部文档服务、设备或私有数据仓。`doctor` 中未登录、未安装 OpenPencil 或 Android 接入的提示不影响演示。演示使用锁文件安装的 CLI、临时用户目录和合成工程。退出时清理，结果打印在终端。

- **单仓**使用预设的模型响应。控制器实际创建任务，等待审批，重启后核对版本，自动批准这一个固定样例，再运行 `node check.mjs`。看到原仓返回 12、候选返回 10 和 Git 提交号，即为通过。
- **双仓**用预设的模型响应走完组队、方案、实施和审阅，实际运行首仓基线中的验收器。即使客户端候选替换了脚本，服务端停留在 v1 仍会失败。只重做服务端并通过后，第二张任务卡用同一对提交生成新的复验回执。

## 在自己的仓库试用

真实模式会把任务和相关工程上下文交给配置的模型服务，可能消耗额度。只接入允许交给模型的可信工程。在已登录的终端可跳过第一条命令。

```sh
npx --no-install codex login
npm run doctor -- --strict
npm start
```

1. 打开[本机项目墙](http://127.0.0.1:4317)，新建任务，填写本机 Git 工程的绝对路径。工程至少有一次提交。规划固定当前 HEAD，未提交的内容不会进入任务。
2. 首次试用可选「快速交付」，描述一处小修改及预期的自测。例如「将商品数量上限改为 10，保留下限，补边界测试」。自动模式会按账户额度与模型目录选模，找不到匹配型号时可从目录明确指定。额度耗尽时暂停执行。
3. 打开待确认卡片，核对基线、实施范围、每条 shell 命令和独立验收要求。确认对应版本后才开始实施。新审批记录会固定基线、方案及命令，恢复时发现变化会阻止实施。审批署名用于追溯，本机服务没有多用户认证。
4. 在详情查看候选提交、工作树、逐项结论和失败输出。用下列命令检查差异。候选保存在工作台的 Git 快照中，原仓不会自动合并或推送。决定采纳前先审查差异并保留状态目录。

```sh
git -C "<详情中的工作树>" show --stat HEAD
git -C "<详情中的工作树>" diff "<基线提交>" "<候选提交>"
```

按 Ctrl+C 关闭前台服务。再次使用同一状态目录可查看历史。执行中断的任务需核对现场后手动重试。命令沙箱会限制网络和写入范围，依赖下载应提前准备。沙箱不能替代对代码、模型输出和命令的审查。

## 选择流程

| 流程 | 适用场景 | 需要准备 |
| --- | --- | --- |
| 自动 | 一句话需求，由主 Agent 建议路线 | 单仓或已登记的工作区，所选流程的工具 |
| 快速 | 小改动，确认一次技术方案及验收项 | Git、Codex、可离线运行的自测 |
| 标准 | 产品、设计和工程需要分阶段确认 | 文档后端和 [OpenPencil 设计工具](docs/openpencil.md) |
| 工作区 | 跨仓改动、独立集成验收和版本复用 | 至少两个 Git 工程、文档后端和[首仓基线验收器](docs/verifier.md) |

公开源码包含通用验收器和本地 Markdown 存储。Android、TestManager、设备登记、真实回执与历史试点不随源码分发。涉及这些能力的旧记录应保留在原工作台。缺失扩展时不能把自测视为独立验收。

## 配置与排错

从启动命令所在终端设置环境变量。以下示例新建独立实例，适合在已有受管部署的机器上试用。

```sh
PORT=4320 MULTIAGENTER_STATE_DIR="$PWD/.multiagenter/trial" MULTIAGENTER_DOCUMENTS=markdown npm start
```

| 设置 | 行为 |
| --- | --- |
| `PORT` | 默认 4317，仅监听 127.0.0.1。占用时换端口 |
| `MULTIAGENTER_STATE_DIR` | 默认 `.multiagenter/`。自定义状态目录应在 Git 仓外，或放在仓库根的 `.multiagenter/` 下。若已有受管发布清单，未显式指定时 `npm start` 使用已激活版本和 `.multiagenter/p1-release/state/`。每个目录只运行一个控制器 |
| `MULTIAGENTER_RUN_TIMEOUT_MS` | 单次执行超时，默认 1800000 毫秒 |
| `MULTIAGENTER_CODEX_PATH` | 指定兼容的 CLI 绝对路径。默认使用锁文件安装的版本，保留 npm 平台可选依赖 |
| `MULTIAGENTER_DOCUMENTS` | `auto` 默认优先本机 Docspace CLI，没有时使用 Markdown。可固定为 `markdown` 或 `docspace`。原生文档仍需原 CLI 读回 |
| `MULTIAGENTER_DOCSPACE_BIN` | 显式指定 Docspace 可执行文件的绝对路径。无效配置会导致诊断失败。纯本地模式可显式选用 Markdown |
| `MULTIAGENTER_OPENPENCIL` 和 `MULTIAGENTER_DESIGN_FONT` | 设计 CLI 和本机中文字体的绝对路径 |
| `MULTIAGENTER_INTEGRATIONS=off` | 关闭宿主的专业接入，适用于通用回归 |

新建任务页按流程标出工具缺口。`/api/delivery/options` 的 `routes` 给出快速、标准和多仓流程的工具检查结果。登录状态、模型额度、实际设计渲染和设备在线状态需分别验证。

`npm run doctor` 离线检查工具和沙箱，未登录时会提示。加 `-- --strict` 要求已登录，`-- --json` 输出结构化结果。`-- --live` 会额外请求账户模型和额度元数据。若需要实际模型冒烟，`node scripts/verify-p0.mjs` 在专用样例上调用模型并自动核对和批准限定命令，可能消耗额度，临时证据会留在本机。系统沙箱失败时换到允许启动沙箱的宿主终端。遇到 SQLite 实验性提示可结合退出码和实际检查项判断。

## 框架和业务数据分仓

本体仓只跟踪框架、文档和合成样例。业务源码仍在各项目自己的仓库。需要保存交付索引时，可以在相邻目录初始化独立私有 Git 仓，默认名为 `<本体目录名>-data`。已有数据仓跳过第一条命令。运行框架和演示无需数据仓。

```sh
npm run data -- init
npm run data -- check
npm run data -- snapshot .multiagenter
```

最后一条仅在已有任务库时运行，参数为包含 `tasks.sqlite` 的实际状态目录。工具只读已交付任务，按摘要写入数据仓的 `deliveries/`，不自动提交或推送。可用 `MULTIAGENTER_DATA_REPO` 指定独立仓的绝对路径。私有仓需单独配置访问权限和远端，禁止复用本体的公开远端。详见[数据范围与操作步骤](docs/repositories.md)。

## 用工作台修改自身

把本体 Git 根作为单仓工程发单，宿主会识别自举任务。自举只使用通用需求和合成测试，禁用业务经验、设备绑定和跨仓组队。确认方案只授权在隔离工作树生成候选并执行列出的自测。版本切换由维护者单独执行，预验收使用合成任务库。详见[规则、命令与审批边界](docs/architecture.md)。

维护者可运行 `npm run hooks -- framework` 安装本体提交检查器。使用私有数据仓时可另行运行 `npm run hooks -- data`。两仓分别保存本地检查器，默认安装依赖不会写入 Git 钩子。

## 开发与发布

```sh
npm test
npm run oss:check
npm run oss:verify
npm run oss:export
npm run oss:audit -- dist/multiagenter
```

公开回归使用临时用户目录、清单内的测试和合成数据。`npm run test:all` 还执行当前仓库具备的本机集成及历史回放。`oss:verify` 在新临时目录安装锁定依赖、运行诊断、测试和两套演示。`oss:export` 将[精确文件清单](scripts/public-files.json)导出到全新的 `dist/multiagenter/`，已有目录会拒绝覆盖。可用 `npm run oss:export -- /path/to/new-dir` 指定另一个新目录。

`oss:check` 检查选入清单的文件。在候选中安装依赖或初始化 Git 之前，运行 `oss:audit` 核对全部目录、文件和源码摘要。任何额外文件（含隐藏文件）都会导致失败。

提交前先核对 `git diff --cached`，再在本体仓根目录执行以下检查。第一条读取暂存树，第二条还会比对工作区字节并核对完整历史中的已知业务路径。`.gitignore` 只影响未跟踪文件，无法清除已提交的数据。详见[发布检查](CONTRIBUTING.md#维护者发布检查)。

```sh
npm run oss:index
node scripts/oss.mjs check --tracked
```

发布范围限于审核过的本体仓及其源码包。业务数据仓、旧仓归档与运行目录应独立保管。包保留 `private: true`，以源码交付。参阅[变更记录](CHANGELOG.md)和[第三方说明](THIRD_PARTY_NOTICES.md)。

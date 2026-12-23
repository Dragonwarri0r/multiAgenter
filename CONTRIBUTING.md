# 参与开发

从[快速体验](README.md)开始，使用临时 Git 工程重现问题。提交改动时附上目的、行为变化、失败用例和实际运行的命令，区分模型模拟、真实工具与未验证事项。安全相关问题请走[私密报告流程](SECURITY.md)。

## 代码放在哪里

| 要做的事 | 入口 |
| --- | --- |
| 变更审批、停止或交付条件 | `src/core/`，补充旧状态恢复与过期审批用例 |
| 增加任务步骤或角色 | `src/workflows/`、`src/roles/`。标准流程和工作区的兼容入口为 `p2/`、`p4/` |
| 新增外部工具 | `src/adapters/` 放实现，`src/app/` 注册可用性，明确缺失和失败行为 |
| 添加跨仓验收项 | 先读[验收器协议](docs/verifier.md)。业务规则提交到目标工程 |
| 调整控制器、HTTP 和项目墙 | `controller.mjs`、`server.mjs`、`public/`。保留旧请求、任务标识、状态和接口 |
| 变更导入和回写 | `projects/`。用临时目录测试漂移、越界、回滚和本地编辑保护 |

## 提交前检查

先读[仓库边界与自举协议](docs/architecture.md)。新工具通过宿主适配器和显式命令接入，运行层不调用归档或发布脚本。自然数据先提炼为可复用的行为描述，再独立编写合成样例。建议在已审核的克隆中安装 `npm run hooks -- framework`。暂存后用 `npm run oss:index` 单独检查 Git 对象。

1. 添加最小合成测试。默认回归不使用用户目录、真实设备、访问令牌或模型账户。外部程序仅允许由可信本机配置选择。保留失败证据，缺少观察时不能自动判为通过。
2. 新增或重命名公开文件时，显式更新 [scripts/public-files.json](scripts/public-files.json)。配置、运行记录、音频、模型、构建缓存、凭据和设备标识不得放入示例或 Git。检查 `git status --short` 和 `git diff --check`。
3. 执行 `npm test`、`npm run oss:check`、`npm run oss:verify`。后者从临时导出树重新安装，检查受限环境中必须可用的本机端口和系统沙箱。可选设计工具单独按[设计说明](docs/openpencil.md)验证。
4. 改变外部依赖时同步锁文件和[第三方说明](THIRD_PARTY_NOTICES.md)。用户可感知的变更更新 README 和 [CHANGELOG](CHANGELOG.md)。

## 维护者发布检查

- 清单只决定导出哪些文件。未列入清单的新增文件仍可能被 Git 跟踪。不要直接把包含本地记录的工作仓设为公开仓。独立复核导出树、许可证、来源、敏感内容和发布说明。
- `npm run oss:export` 只创建新目录。复查打印的文件数和 SHA-256。摘要按文件路径排序，对每个文件计算 SHA-256，再对 `[路径, 摘要]` 数组的紧凑 JSON 计算 SHA-256。在源码根目录再次运行 `npm run oss:check` 可核对。
- 从开发仓运行 `npm run oss:audit -- dist/multiagenter`，或传入另一个新生成的路径。对解压出的候选重复此步骤，此时不应有 `.git`、`node_modules` 或任何其他额外文件。候选必须与当前开发仓的清单和字节相同。将已验收的摘要与压缩包校验文件分开保留。
- 在完整的本体仓将审核过的文件加入索引后执行 `node scripts/oss.mjs check --tracked`。核对索引路径、普通文件模式 100644 和字节，并拒绝可达历史中已知的业务数据和制品路径。CI 拉取完整历史执行检查，再独立安装验证。仍需人工核对历史内容、提交说明、未跟踪文件和托管设置。
- 按[分仓说明](docs/repositories.md)独立管理私有数据仓。不要把业务仓、旧混合仓的分支或标签拉进本体仓。工作台运行目录、凭据和二进制制品不纳入任一仓库。
- CI 使用只读权限和固定提交。更新时从 [checkout 发布页](https://github.com/actions/checkout/releases) 与 [setup-node 发布页](https://github.com/actions/setup-node/releases) 复核完整提交号、版本与兼容性。不要向来源不明的改动开放凭据。
- 先在独立仓库确认私密安全通道、CI 结果和版本，再决定发布。旧状态迁移前备份整个状态目录和原版本，停机后仅用副本演练。切勿共用同一写入目录或只迁移数据库。

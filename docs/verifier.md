# 接入基线验收器

先运行 `npm run demo:multi`。示例会创建两个临时 Git 仓，写入一份可直接阅读的[验收脚本](../examples/multi/.workbench/verify-integration.mjs)，构造版本不兼容、修复、固定版本后复验三个场景。[演示代码](../examples/multi/demo.mjs)通过实际控制器运行，模型响应和审阅意见由脚本模拟，审批只针对临时样例。核对客户端工作线只执行一次、服务端执行两次，以及第二张任务卡的候选清单与第一张相同。

## 在自己的工程启用

1. 选定第一个仓库作为验收规则的维护方。把脚本放在该仓根目录的 `.workbench/verify-integration.mjs`，审核后提交。基线验收器是一个独立 Node.js 文件，在临时目录运行。使用 Node 内置模块，避免依赖原仓相对导入、网络和安装产物。
2. 新建工作区任务，按顺序绑定 2 到 12 个仓库。输入模块标识及绝对路径。示例使用 `client`、`service`，每仓有一个含 `v1` 或 `v2` 的 `api.txt`。选择「工作区基线集成验收」。
3. 写明接口和验收目标。共享条款以 `[[modules:*]]` 起始，特定模块条款可用 `[[modules:service]]`。确认组队、接口版本和工作线自测。只给候选新增验收脚本无法满足基线检查。
4. 各线候选固定后，工作台从 Git 对象生成干净目录。执行的脚本来自**第一仓的基线提交**。所有检查通过后仍需完成独立审阅。已登记的版本可由后续任务选择复用。

## 输入与输出

`process.argv[2]` 是 JSON 文件路径。读取 `schemaVersion`，目前支持 `workspace.integration/v1`。`modules` 为有序数组。每项包含下列字段。

| 字段 | 含义 |
| --- | --- |
| `moduleId` | 工作区内唯一的工程标识 |
| `path` | 此次运行临时生成的候选目录。所有输入从这里读取 |
| `workspace` | 原工程标识路径，用于绑定来源，不能作为候选输入 |
| `baseline`、`commit`、`tree` | 已批准基线、候选提交及对应 Git 树 |
| `sha256` | 该树文件清单的 SHA-256 摘要 |

标准输出写一个 JSON 对象。诊断写入标准错误，不输出账户、凭据、私有路径或原始业务数据。

```json
{
  "schemaVersion": "workspace.integration/v1",
  "checks": [
    {
      "id": "api-v2",
      "passed": false,
      "detail": "client=v2, service=v1",
      "affectedModules": ["service"]
    }
  ]
}
```

- 新脚本应输出 `schemaVersion`。旧脚本可省略该字段，显式指定未知版本将被拒绝。宿主独立保存 `workspace.integration.receipt/v1` 回执，仍支持早期无版本字段的回执。
- `checks` 非空，每项 `id` 不能有首尾空白或控制字符，按 Unicode NFC 规范化后唯一，`passed` 必须是布尔值，`detail` 是非空证据说明。工作台只采纳[约定字段](../src/contracts/verifier.mjs)。总体状态、运行编号和候选摘要由工作台生成。
- 失败项可列出有证据指向的 `affectedModules`。只允许本工作区内的不重复标识。全部失败项有明确归属时，工作台可只重开对应工作线。无法确定时省略，留给集成复核。
- 优先正常退出并输出检查结果。脚本崩溃、超时、输出不完整、回执重复、缺文件或越界链接会阻止通过。退出状态 1 至 125 且输出了有效的失败检查时可保留失败证据。运行时限 120 秒，输出上限 512 KiB。
- 工作台使用只读断网沙箱。旧版本复验重新核对来源任务、工作区、合同、模块顺序、候选提交、验收脚本和回执摘要，从已保存的 Git 对象恢复相同候选，生成新的运行记录。审阅中断后重试也会核对磁盘回执。修改验收算法需先更新首仓基线，另建任务。不要用新脚本覆盖旧结论。

回归可运行 `node --test test/p4-generic-gate.test.mjs test/public-runtime.test.mjs`。查看[执行实现](../p4/workspace-gate.mjs)和[宿主登记表](../p4/registry.mjs)。普通工程只需提交验收脚本，任务输入不能指定额外宿主程序。

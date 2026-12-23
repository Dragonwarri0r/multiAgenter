# 第三方组件

本源码包包含安装清单和锁文件，不打包 `node_modules`、外部程序、模型、字体或设备制品。下表记录本版直接依赖和主要工具的来源，供维护者复核。

| 组件 | 使用方式 | 版本与许可信息来源 |
| --- | --- | --- |
| `@openai/codex-sdk` | 真实模型会话 | 0.172.0，Apache-2.0，见[主锁文件](package-lock.json) |
| `@openai/codex` 及平台可选包 | SDK 引入，提供 CLI 和命令沙箱 | 0.172.0 系列，主锁文件列为 Apache-2.0 |
| `@open-pencil/cli` | 标准流程按需另装，读取和渲染设计文件 | 0.17.0，MIT，见[独立锁文件](tools/openpencil/package-lock.json) |

Node.js、内置 SQLite、Git 和系统 shell 由宿主提供。Docspace、本机中文字体以及受管发布验收可用的 Playwright 和 Chrome 由用户自行配置。专业设备服务不在公开源码中。

项目源码使用 [Apache-2.0](LICENSE)。组件许可记录取自本版锁文件。可选工具的传递依赖具有各自的许可条件。若另行分发依赖、二进制、字体或其他资源，请逐项复核其上游许可证、版权与通知文件。模型服务另需账户和相应服务权限。

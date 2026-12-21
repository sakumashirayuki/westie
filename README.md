# my-agent-harness

一个最小 Agent Harness，使用模型原生 Tool Calling 执行工具并继续对话。HTTP 服务基于 NestJS。支持 CLI、Web 运行台和 macOS 桌面客户端。

## 环境要求

- macOS，以及用于构建进程收容 helper 的 Command Line Tools
- Node.js 22.23 或更高版本、npm 10 或更高版本
- DeepSeek 或 OpenAI API Key、Tavily API Key

## 安装

在仓库根目录执行：

```bash
npm ci
```

更新依赖时，在仓库根目录执行：

```bash
npx --yes npm@11.21.1 update
```

该命令更新根项目和 Web 的依赖及锁文件。npm 10.9.8 在解析部分依赖时会报 `edgesOut` 错误，因此更新依赖时使用 npm 11；日常按锁文件安装仍可使用 npm 10 的 `npm ci`。

## 启动

### macOS 桌面客户端

```bash
npm run desktop:dev
```

命令会构建当前代码、准备运行环境并打开窗口。首次启动时，按提示打开配置目录，在其中的 `.env` 填写模型和 API Key，重新启动应用。桌面版使用 `~/Library/Application Support/westie` 下的独立配置和数据，不读取仓库根目录的 `.env`。

打包、安装及配置说明见 [macOS 桌面版](./docs/macos-desktop.md)。

### Web 运行台

先创建并编辑仓库根目录的配置文件，填写模型和 Tavily API Key：

```bash
cp .env.example .env
npm run build
npm run start:server
```

打开 `http://127.0.0.1:3000`。前端开发时，在一个终端启动服务，在另一个终端启动 Vite：

```bash
# 终端 1
npm run build:server
npm run start:server

# 终端 2
npm run dev:web
```

Vite 会将 `/v1` 代理到本地服务。会话、HTTP 接口与诊断命令见 [Web 服务与会话](./docs/web-runtime.md)。

### CLI

CLI 使用仓库根目录的 `.env`，以启动时的当前目录作为 workspace。配置好 `.env` 后执行：

```bash
npm run build
npm start -- "上海现在几点？"
```

## 模型配置

| Provider | `LLM_PROVIDER` | 必需环境变量 |
| --- | --- | --- |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` |
| OpenAI | `openai` | `OPENAI_API_KEY`、`OPENAI_MODEL` |

省略 `LLM_PROVIDER` 时默认使用 OpenAI。其他配置项及示例见 [.env.example](./.env.example)，模型调用的超时与重试规则见 [运行边界](./docs/runtime-boundaries.md)。

## 开发与验证

```bash
npm run check           # 类型检查
npm run build           # 构建服务和前端
npm test                # 服务和前端测试
npm run test:e2e        # 构建并运行浏览器测试
npm run test:desktop    # 桌面进程测试
npm run desktop:pack    # 生成 arm64 .app 和 .dmg
```

浏览器测试首次运行前执行 `npx playwright install chromium`；CI 环境也需安装浏览器。测试使用临时数据库、工作目录和本地模拟模型响应；失败时截图和 trace 保存在 `test-results/`。可以用 `npm run test:e2e -- --grep "名称"` 选择用例。测试需要启动浏览器并访问本地端口；Harness 的 Workspace Sandbox 禁止本地端口监听，使用 Harness 的 Full Access 模式运行。

## 文档

- [工具与 MCP 配置](./docs/tools-and-mcp.md)：内置工具、执行模式、MCP Server 和设置面板。
- [项目记忆](./docs/project-memory.md)：同一仓库跨 worktree 共享的 Markdown 记忆、目录位置、工具和限制。
- [Stop Hook](./docs/stop-hook.md)：项目完成检查的配置、输入输出与执行规则。
- [Web 服务与会话](./docs/web-runtime.md)：HTTP 接口、持久化、会话诊断和前端开发。
- [Agent 运行机制](./docs/agent-runtime.md)：运行限制、模型协议、上下文和代码结构。
- [macOS 桌面版](./docs/macos-desktop.md)：打包、用户目录、配置和生命周期。
- [全部文档](./docs/README.md)：运行边界、SSE 协议和架构决策等。

## 后续规划

- [ ] 在 Run 执行过程中增量保存 transcript，确保服务意外中断后，下一轮仍能读取已完成的工具调用、结果和子 Agent 交接报告。
- [ ] 基于 worktree 的 sub-agent 写隔离：给需要写隔离的 sub agent 分配独立 Git worktree，消除并发写同一文件的冲突。
- [ ] 上下文投影计算优化：`buildContext` 复用同一次 `estimateRequestBytes`；缓存工具 schema 的序列化字节；增量维护 transcript 字节，避免每个 step 对全量 transcript 做 Zod 校验与 JSON 序列化。
- [ ] 在 `eval-repos` 中对照评测 `AGENTS.md` 的任务收敛与压缩后恢复指引，比较功能验收通过数、重复读取、运行耗时和 Token 用量。
- [ ] LLM 推理前缀缓存命中率优化：当前只计量命中率，目标是主动提升前缀缓存命中、降低重复输入 token 计费。
- [ ] 调整上下文压缩请求，沿用普通推理请求的系统提示词、工具定义和原始消息顺序，将摘要指令追加到末尾，提高压缩时的前缀缓存命中率。
- [ ] 支持流式工具执行，单个工具调用的参数接收完整且满足执行条件后即可开始执行，无需等待模型输出整轮响应。
- [ ] `read` 大文件分页：移除 64 KiB 整文件限制，按行流式读取，以行数和输出字节数限制单页，并返回下一页的起始行。
- [ ] `bash` 输出留存：将 stdout 和 stderr 流式写入有容量上限的日志，返回受限预览和回读路径。将预览上限与进程输出硬上限分开，触及硬上限时标明日志只保存了部分输出。

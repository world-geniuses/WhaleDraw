# WhaleDraw Canvas Agent

DSH 插件内置的本地画布桥接服务，负责在 DeepSeek Harness (DSH) 宿主与 WhaleDraw 画布页面之间转发工具调用、画布快照与只读观察事件。

## 通道与职责

- 仅监听本机 `127.0.0.1`（默认端口 `17371`，可通过 `PORT` 覆盖），配置文件保存在 `~/.infinite-canvas/canvas-agent.json`（原子写入，损坏时先备份 `.corrupt-*`）。
- 通过 `/agent/dsh/connect`、`/agent/dsh/watch`、`/agent/dsh/tools`、`/agent/dsh/disconnect` 为 DSH 原生工具提供按会话、客户端与画布隔离的独占控制和只读观察。
- 通过 `/events` SSE、`/canvas/state`、`/canvas/result` 与同源画布页面保持状态同步。
- 随 DSH 插件打包内置于 `plugins/dsh-infinite-canvas/dist/agent`，不再单独分发或接入 Codex / Claude / 独立 stdio MCP。

## 本地开发

```bash
cd canvas-agent
npm install
npm run build
npm test
```

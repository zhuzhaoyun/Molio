# @molio/cli — Agent Instructions

本包的 CLI 子命令、MCP stdio server、离线知识库回退（`local-fallback.ts`）、`import type` 依赖红线与 `output.ts` 输出汇规范统一维护在同目录 [`CLAUDE.md`](./CLAUDE.md)（单一真值源，避免双份文档漂移）。修改本包代码前请先读取 `apps/cli/CLAUDE.md`，改动后执行 `pnpm --filter @molio/cli test` 与 `pnpm --filter @molio/cli typecheck`。

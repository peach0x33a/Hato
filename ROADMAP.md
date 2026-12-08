# 🗺️ Hato 架构演进与工程改进路线图（ROADMAP）

> 本文档收录已完成架构审查、但**不阻塞当前线上核心对话与投递**的中长期演进项与工程债务清理计划。
> 线上的高优先级安全/功能缺陷会在当前修复批次先行落地；涉及底层配置模型重构、大模块拆分与运维纵深加固的任务按以下路线图分阶段推进。

---

## 1. 分级安全自我配置（Tier 2 `self_config`）✅ 已落地

> Phase 1 已完成：Tier 0/1/2 分级模型、硬禁区 Denylist、切换前探活（Fail Fast）、精确 `before -> after` Diff、5 分钟短时效一次性确认码（含 QQ 文本核验）、`.bak` 备份与 `config_audit_logs` 审计台账均已接入并覆盖单元测试。

### 背景与目标
目前在聊天中，当主人要求助手调整 `worker.routing_mode`（如从 `smart` 切到 `always_default`）或启用/切换外部 CLI 后端（如 `antigravity-cli`）及模型思考强度时，`self_config` 因安全白名单限制仅支持只读查看（`inspect`），不得不每次手动 SSH 编辑 `hato.toml`。
目标是**在严格遵守最小权限原则（PoLP）与快速失败（Fail Fast）的前提下**，为模型提供一条受控、可审计的自助配置变更通道。

### 分级权限模型
- **Tier 0（免确认，仅只读/关系记忆）**
  - `inspect`、`set_relationship_fact`、`delete_relationship_fact`（保持现状立即生效）。
- **Tier 1（常规确认）**
  - 现有白名单内的软运行参数、`model_slots`、`thinking_level`、`soul.md` / `blocks/*.md`（沿用现有单次确认后写盘 + 热重载）。
- **Tier 2（高敏受控确认）**
  - 仅受控开放日常切换频繁、且不破坏权限边界的配置项：
    - `worker.default_backend`
    - `worker.routing_mode`
    - `worker.external_cli.<backend>.{enabled, model, effort}`
    - `persona.agy.{model, effort}`
- **硬禁区（永不开放，写死 Denylist + 单测锁定）**
  - `worker.execution_mode`（严禁模型自我提权至 `vm_unrestricted`）
  - `skip_permissions`、`approval`、`sandbox`、`command`、`acp_args`、`env`
  - `owner.channels.*`、`paths.*`、`*_env`、`base_url`、`network.proxies`、`web.console.*`

### 必需安全守卫
1. **切换前自动探活（Fail Fast）**：启用或切换外部 CLI 后端前，先复用 `cli-probe` 检查目标命令是否已安装且握手可用；不可用直接拒绝生成确认单。
2. **精确 Diff 与短时效一次性令牌**：确认卡片强制展示逐字段 `before -> after` Diff，绑定短时效（如 5 分钟）一次性确认令牌（Telegram Inline 按钮 / QQ 确认码）。
3. **自动备份与审计台账**：批准后经 `ConfigMutationService` 原子写盘并生成 `.bak` 备份、触发热重载，并在 SQLite 记录操作人/变更明细/时间审计日志。

- **主要涉及**：[`src/persona/self-config.ts`](src/persona/self-config.ts)、[`src/gateway/confirmation.ts`](src/gateway/confirmation.ts)、[`src/worker/cli-probe.ts`](src/worker/cli-probe.ts)

---

## 2. 配置系统 SSOT 与 KISS 深度减法 ✅ 已落地

> Phase 2 已完成：移除 SQLite `model_slot_*` 覆盖与 `home_unbound:*` 墓碑及 `owners.proactive_channel` 镜像（统一经 `ConfigMutationService` 原子写回 `models.toml`/`hato.toml` 并触发 `reload()`）；配置消费方切换为 `getConfig()` 按需拉取与有状态变更钩子，写入/热重载统一串行入队；移除无用 `worker.sandbox`、死事件与死能力字段；新增 `src/version.ts`（`HATO_VERSION`）并在 `loadHatoConfig()` 归一化全局默认配置（`HATO_CONFIG_DEFAULTS`）。

### 核心目标
消除当前配置链路中叠加的「双源覆盖 + 局部缓存 + 样板转换 + 死代码」，回归 **单一事实来源（SSOT）** 与 **简单设计（KISS / YAGNI）**。

### 具体改造项
1. **消除 `models.toml` vs SQLite `runtime_settings` 双源分裂**
   - 移除 `runtime_settings` 中的 `model_slot_overrides`、`model_slot_thinking_overrides` 以及 `ModelRegistry` 内的覆盖校验与 `clearSlotOverrides()` 状态机。
   - `/model set`、`self_config`、Web Console 思考强度调整统一通过 `ConfigMutationService` 原子写回 `models.toml` 并触发 `reload()`，彻底杜绝手工编辑 `models.toml` 后被数据库旧 override 默默盖回的问题。
2. **消灭 9 份私存配置副本与 7 处手工广播**
   - 将私存 `hatoConfig` 快照的模块（`MemoryCurator`、`BrowserRuntime`、`TelegramAdapter`、`QqAdapter`、`CompactionManager`、`MemoryEchoStore`、`HindsightStore` 等）统一改为通过 `getHatoConfig()` 按需拉取最新配置（仅连接重建等有状态组件保留变更钩子）。
   - 将所有配置写入口（`/sethome`、`toggleGateway`、`unbindHome`、`setProactiveChannel`、Web 保存 `models`/`.env`/Prompt）统一收口到 `ConfigMutationService` 串行队列 + `reloadAll()`。
3. **清理 YAGNI 死代码与冗余镜像**
   - 移除零运行时消费的 `worker.sandbox`（`src/config/app.ts` Schema、`src/setup/presets.ts`、`web/src/api.ts` 与 `web/src/components/console/settings/WorkerSection.tsx` 表单）。
   - 移除零发射/零订阅的死事件 `open_loop_due`、`job_failed`（`src/bus/actor-bus.ts`）以及零读取的 `ChannelCapabilities.maxBubblesPerTurn` / `proactiveSupported`（`src/gateway/types.ts`）。
   - 精简 `src/config/store.ts` 的 Home 绑定三态状态机（去除 `home_unbound:*` 墓碑与 `owners.proactive_channel` 冗余镜像），以 `hato.toml` 为唯一绑定来源。
4. **加载期一次性归一化 & 版本号单源化**
   - 在 `loadHatoConfig()` 校验阶段一次性补齐默认值并定型结构，逐步淘汰 `src/config/app.ts` 中 25 个重复的 `resolve*Config()` 样板函数。
   - 抽出单一常量从 `package.json` 导出版本号，替换 `src/mcp/pool.ts`、`src/dispatch/context-server.ts`、`src/persona/agy/mcp-server.ts`、`src/worker/acp/client.ts`、`src/persona/agy/acp-session.ts` 中的 5 处硬编码版本号。

---

## 3. 架构解耦与上帝文件拆分（AHA & SoC） ✅ 已落地

> Phase 3 已完成：
> - **3.1 运行时契约瘦身与构造期依赖注入**：从 `IPersonaRuntime` 移除空方法 `syncThinkingLevelFromRegistry`、`getToolIndexText` 及两阶段 `attachToolHost()`；通过 `createEmptyPersonaToolHost()` 在构造期直接注入 `PersonaToolHost`（清除 `PersonaRuntime` 内 12 个分散 `*Handler` 字段/setter 与 `main.ts` 的 `attachToolHost()` 调用）。
> - **3.2 `MemoryStore` 工厂化与关怀提取解耦**：新增 `src/memory/factory.ts`（`MemoryStoreFactory` 统一负责按 `provider`/`endpoint` 创建、复用、热重载刷新、凭据隔离与关闭回收）与 `src/memory/open-loop-extractor.ts`（独立负责 curator 产出的 `open_loops` 过滤、去重与持久化）；彻底移除 `src/memory/curator.ts` 与 `src/main.ts` 内的 `instanceof MemoryEchoStore` / `HindsightStore` 及硬编码 provider 分支。
> - **3.3 上帝文件按领域拆清（外部契约与测试全兼容）**：
>   - `src/web-console/server.ts` → 拆出 `sse-hub.ts`、`home-routes.ts`、`config-routes.ts`、`probe-routes.ts`、`ticket-routes.ts`、`stats-routes.ts`。
>   - `src/db/repo.ts` → 拆出 `src/db/repos/{types,message-repo,ticket-repo,open-loop-repo,memory-repo,trace-repo,settings-repo}.ts`，以 `HatoRepository` 作为向后兼容门面。
>   - `src/persona/tools.ts` → 拆出 `src/persona/tools/{types,schedule,tickets,memory,web,delivery,self-config,media}.ts`（原 1,780 行收敛为 ~49 行入口）。
>   - `src/main.ts` → 拆出 `src/bootstrap/{outbound-router,ticket-notifier,reloader}.ts`，`main.ts` 专注纯 Composition Root。
>   - 注：`src/persona/agent.ts` 与前端大组件（`TrajectoryPanel.tsx`、`ModelsConfigPanel.tsx`、`ChatPanel.tsx`）按原规划随后续功能迭代渐进拆分。
> - **3.4 `EventBus` 评估结论**：保留精简后的 5 事件强类型 `EventBus`（Phase 2 已剔除死事件；当前 12+ 集成与编排测试以及 `tests/actor-bus.test.ts` 将其作为模块解耦与 Spy 隔离缝隙），同时已将运行时所有 `bus.on(...)` 订阅集中收口至 `src/bootstrap/ticket-notifier.ts`。

### 核心目标
修补因早期过度套用 `Builtin` 运行时假设造成的仓促抽象（AHA），并将职责过载的千行级文件按领域边界逐步拆清（SoC）。

### 具体改造项
1. **消除 `IPersonaRuntime` 仓促抽象与两阶段 `null` 注入**
   - 瘦身 `IPersonaRuntime`（`src/persona/runtime-interface.ts`），移除仅属于 `builtin` 引擎的空方法（`syncThinkingLevelFromRegistry`、`getToolIndexText` 等）。
   - 将 `PersonaToolHost` 12 项全 `null` 的构造后 `attachToolHost()` 两阶段挂载改为构造期显式必传依赖，消灭半初始化态与各处判空。
2. **修复 `MemoryStore` 抽象泄漏与职责耦合**
   - 下沉 `MemoryStoreFactory` 统一负责按 `provider` / `endpoint` 创建与缓存 Store，彻底清除 `src/memory/curator.ts` 内的 `instanceof MemoryEchoStore` 与硬编码 provider 分支。
   - 将 `MemoryCurator` 中的「长期记忆异步提炼/重试」与「主动关怀 `open_loop` 发现与去重」拆分为独立模块。
3. **渐进拆分千行级上帝文件（保持外部契约与测试全通过）**
   - [`src/web-console/server.ts`](src/web-console/server.ts)（~3,000 行）→ 沿用现有 `*-routes.ts` 模式拆出 `config-routes.ts`、`probe-routes.ts`、`ticket-routes.ts`、`stats-routes.ts`、`home-routes.ts`、`sse-hub.ts`。
   - [`src/db/repo.ts`](src/db/repo.ts)（~2,727 行）→ 按业务聚合拆分为 `MessageRepo`、`TicketRepo`、`OpenLoopRepo`、`MemoryRepo`、`TraceRepo`、`SettingsRepo`。
   - [`src/persona/tools.ts`](src/persona/tools.ts)（~1,827 行）→ 按领域拆分为 `src/persona/tools/{memory,web,delivery,tickets,schedule,self-config,media}.ts`。
   - [`src/main.ts`](src/main.ts)（~1,682 行）→ 拆出 `outbound-router.ts`、`ticket-notifier.ts`、`reloader.ts`，仅保留纯 Composition Root。
   - [`src/persona/agent.ts`](src/persona/agent.ts)（~2,390 行）及前端大组件（`TrajectoryPanel.tsx`、`ModelsConfigPanel.tsx`、`ChatPanel.tsx`）随后续功能迭代渐进拆分。
4. **评估 `EventBus` 必要性**
   - 当前单进程内 5 个活跃事件均只有 `main.ts` 唯一订阅者；后续评估收敛为显式强类型回调对象，提升静态可追踪性与错误传播明确度。

---

## 4. 安全纵深与运维体验加固（PoLP 进阶）

1. **Web Console 媒体鉴权升级**
   - 将 `/api/chat/media`、`/api/stickers/*/image`、`/api/notebook/*/image` 的 URL `?token=<主密钥>` 查询参数鉴权升级为 `HttpOnly; SameSite=Strict` 会话 Cookie 或短时效（如 5 分钟）派生 HMAC 签名，防止控制台主密钥进入浏览器历史、Referer 或反代访问日志。
2. **非 `root` 最小权限服务部署**
   - 完善 [`scripts/install.sh`](scripts/install.sh) 与 systemd unit 模板，支持并以独立低权用户（如 `hato`）作为默认运行身份，在操作系统层面对 `~/.hato/.env` 与 `vm_unrestricted` Worker 进程做真实权限隔离（不再仅靠 System Prompt 软约束）。
3. **历史冗余状态清理 Sidecar 脚本**
   - 遵循 `AGENTS.md` 迁移隔离规范（绝不在 `src/` 运行时写入历史兼容代码），在 `scripts/` 下提供独立可重复执行的维护脚本（如 `scripts/cleanup-legacy-state.ts`），支持 `--dry-run` 清理 SQLite 中历史旧键（无后缀 `home_channel`、残留 `model_slot_overrides`、未使用的默认 `owner` 占位行等）。
4. **云端记忆自动召回独立超时预算**
   - 为每轮对话前的 `MemoryEcho` `auto-recall` 增加独立短超时预算（如 3–5s），与手动 `recall_memory` / 后台 `retain` 解耦，避免记忆服务波动时白白阻塞主对话 15 秒首字延迟。
5. **（探索项）受控自开发与安全自重启闭环**
   - 围绕 `/opt/hato` 基线快照、强制门禁（`typecheck` + `bun test` + `build:web`）、通过 `systemd-run` 脱离 `hato.service` cgroup 执行重启以及健康检查失败自动回滚，评估可控的工程自维护流程。

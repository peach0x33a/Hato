import {
  FileText,
  Laptop,
  Layers,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { type Dispatch, type SetStateAction, useMemo } from "react";
import type {
  ExternalCliPermissionPreset,
  ExternalCliProbeEntry,
  HatoConfig,
} from "@/api";
import { ConsoleInput, ConsoleSelect } from "@/components/console/ConsolePrimitives";
import {
  CLI_CHOICE_ICONS,
  CliModelSelector,
  listEnabledBackendOptions,
  NumericConsoleInput,
  PERMISSION_PRESET_OPTIONS,
  SettingsCardGroup,
  SettingsRow,
} from "@/components/console/settings/Primitives";
import {
  BACKEND_CONFIG_KEYS,
  BACKEND_DISPLAY_NAMES,
  CLI_CHOICE_LABELS,
  FOLLOW_PRESET_VALUE,
  isWorkerBackendEnabledInConfig,
  resolveEffectiveDefaultBackendInDraft,
} from "@/components/console/settings/types";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";

const ALL_EXTERNAL_BACKENDS: Array<ExternalCliProbeEntry["backend"]> = [
  "antigravity-cli",
  "codex-cli",
  "opencode-v2",
  "external-pi",
  "claude-code",
];

function probeSortPriority(probe: ExternalCliProbeEntry, enabled: boolean): number {
  if (probe.available && enabled) return 0;
  if (probe.available) return 1;
  if (probe.installed) return 2;
  return 3;
}

export interface WorkerSectionProps {
  draft: HatoConfig;
  setDraft: Dispatch<SetStateAction<HatoConfig>>;
  extCliCfg: HatoConfig["worker"]["external_cli"];
  setExtCliCfg: (patch: Partial<HatoConfig["worker"]["external_cli"]>) => void;
  setVmConfirmOpen: (open: boolean) => void;
  applyAllNoApprovalPreset: () => void;
  envRows: Array<{ id: string; key: string; value: string }>;
  updateEnvRows: (next: Array<{ id: string; key: string; value: string }>) => void;
  cliProbes: ExternalCliProbeEntry[];
  probingClis: boolean;
  loadCliProbes: (forceRefresh?: boolean) => Promise<void>;
  setDiagCopied: (copied: boolean) => void;
  setDiagBackend: (backend: ExternalCliProbeEntry["backend"] | null) => void;
  setBackendOptionOverride: (
    backend: ExternalCliProbeEntry["backend"],
    key: string,
    value: string | boolean | undefined,
  ) => void;
  readEnumOverrideValue: (
    backend: ExternalCliProbeEntry["backend"],
    key: string,
    backendCfg: Record<string, unknown>,
  ) => string;
  loadingModelsByBackend: Record<string, boolean>;
  refreshBackendModels: (backend: ExternalCliProbeEntry["backend"]) => Promise<void>;
  patchBackendConfig: (
    backend: ExternalCliProbeEntry["backend"],
    patch: Record<string, string | boolean | string[] | undefined>,
  ) => void;
}

export function WorkerSection({
  draft,
  setDraft,
  extCliCfg,
  setExtCliCfg,
  setVmConfirmOpen,
  applyAllNoApprovalPreset,
  envRows,
  updateEnvRows,
  cliProbes,
  probingClis,
  loadCliProbes,
  setDiagCopied,
  setDiagBackend,
  setBackendOptionOverride,
  readEnumOverrideValue,
  loadingModelsByBackend,
  refreshBackendModels,
  patchBackendConfig,
}: WorkerSectionProps) {
  const enabledBackendOptions = listEnabledBackendOptions(draft);
  const effectiveDefaultBackend = resolveEffectiveDefaultBackendInDraft(draft);

  const { displayProbes, unaddedBackends, readyCount, isInitialProbing } = useMemo(() => {
    const addedSet = new Set(
      ALL_EXTERNAL_BACKENDS.filter((b) => isWorkerBackendEnabledInConfig(draft, b)),
    );
    const unadded = ALL_EXTERNAL_BACKENDS.filter((b) => !addedSet.has(b));
    const initial = cliProbes.length === 0;

    if (initial) {
      const placeholders = ALL_EXTERNAL_BACKENDS.filter((b) => addedSet.has(b)).map((backend) => {
        const cfgKey = BACKEND_CONFIG_KEYS[backend];
        const backendCfg = (extCliCfg[cfgKey] as Record<string, unknown> | undefined) ?? {};
        const entry: ExternalCliProbeEntry = {
          backend,
          enabled: true,
          command:
            typeof backendCfg.command === "string" && backendCfg.command.trim()
              ? backendCfg.command.trim()
              : backend,
          installed: false,
          available: false,
          hostSummary: {},
          options: [],
          effectiveArgsPreview: [],
          probedAtMs: 0,
        };
        return { probe: entry, isPlaceholder: true };
      });
      return {
        displayProbes: placeholders,
        unaddedBackends: unadded,
        readyCount: 0,
        isInitialProbing: true,
      };
    }

    const sorted = cliProbes
      .filter((p) => addedSet.has(p.backend))
      .sort((a, b) => probeSortPriority(a, true) - probeSortPriority(b, true))
      .map((probe) => ({ probe, isPlaceholder: false }));

    const ready = sorted.filter((item) => item.probe.available).length;
    return {
      displayProbes: sorted,
      unaddedBackends: unadded,
      readyCount: ready,
      isInitialProbing: false,
    };
  }, [cliProbes, draft, extCliCfg]);

  return (
    <div className="flex flex-col gap-6">
      <SettingsCardGroup
        title="权限与执行策略"
        description="仅作用于 Hato 启动的后台任务进程，不会修改本机全局配置"
      >
        <SettingsRow title="默认 Worker 后端" description="高难/仓库任务或关闭智能分流时优先使用的已启用后端">
          <div className="w-full sm:w-56">
            <ConsoleSelect
              size="sm"
              value={effectiveDefaultBackend}
              options={enabledBackendOptions}
              onValueChange={(val) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    default_backend: val as HatoConfig["worker"]["default_backend"],
                  },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="任务分流策略"
          description="智能分流会把单文件小脚本/简单命令交给内置 builtin-pi，仓库或复杂工程再交给默认后端"
        >
          <div className="w-full sm:w-56">
            <ConsoleSelect
              size="sm"
              value={draft.worker.routing_mode ?? "smart"}
              options={[
                { value: "smart", label: "智能分流（轻量内置）" },
                { value: "always_default", label: "始终使用默认后端" },
              ]}
              onValueChange={(val) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    routing_mode: val as "smart" | "always_default",
                  },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="机器独占权"
          description="默认关闭。开启后 Hato 与 Worker 将获得整机持久工作目录与完整执行权限（仍保留审批机制且严格禁止读取 .env 密钥）"
        >
          <Switch
            ariaLabel="机器独占权"
            checked={draft.worker.execution_mode === "vm_unrestricted"}
            onCheckedChange={(checked) => {
              if (checked) {
                setVmConfirmOpen(true);
              } else {
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    execution_mode: "isolated",
                  },
                }));
              }
            }}
          />
        </SettingsRow>
        {draft.worker.execution_mode === "vm_unrestricted" ? (
          <SettingsRow
            title="VM 持久工作目录"
            description="留空则默认使用当前用户主目录（~）作为持久工作目录"
          >
            <div className="w-full sm:w-56">
              <ConsoleInput
                value={draft.worker.vm_workdir ?? ""}
                placeholder="~"
                onChange={(val) =>
                  setDraft((prev) => ({
                    ...prev,
                    worker: {
                      ...prev.worker,
                      vm_workdir: val,
                    },
                  }))
                }
              />
            </div>
          </SettingsRow>
        ) : null}
        <SettingsRow
          title="全局权限预设"
          description="作为各后端选择「跟随全局」时的默认策略；下方可对单个后端单独覆写"
        >
          <div className="w-full sm:w-56">
            <ConsoleSelect
              size="sm"
              value={
                extCliCfg.permission_preset === "custom"
                  ? "follow_host"
                  : (extCliCfg.permission_preset ?? "auto_safe")
              }
              options={PERMISSION_PRESET_OPTIONS}
              onValueChange={(val) =>
                setExtCliCfg({ permission_preset: val as ExternalCliPermissionPreset })
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="复用本机配置"
          description="继承本机已有账号登录与供应商中转设置"
        >
          <Switch
            ariaLabel="复用本机配置"
            checked={extCliCfg.reuse_host_auth_and_provider ?? true}
            onCheckedChange={(on) => setExtCliCfg({ reuse_host_auth_and_provider: on })}
          />
        </SettingsRow>
        <SettingsRow
          title="继承本机个人 MCP"
          description="开启后同步加载本机已配置的个人 MCP 服务"
        >
          <Switch
            ariaLabel="继承本机个人 MCP"
            checked={extCliCfg.inherit_host_mcp ?? false}
            onCheckedChange={(on) => setExtCliCfg({ inherit_host_mcp: on })}
          />
        </SettingsRow>
        <SettingsRow
          title="本机 MCP 白名单 (host_mcp_allowlist)"
          description="仅继承指定名称的本机 MCP 服务（逗号分隔，留空表示不限制）"
        >
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={(extCliCfg.host_mcp_allowlist ?? []).join(", ")}
              onChange={(v) => {
                const items = v
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                setExtCliCfg({ host_mcp_allowlist: items.length > 0 ? items : undefined });
              }}
              placeholder="例如 github, fetch"
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="允许访问的仓库白名单 (allowed_repos)"
          description="允许外部 CLI Worker 挂载或操作的仓库目录列表（逗号分隔）"
        >
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={(extCliCfg.allowed_repos ?? []).join(", ")}
              onChange={(v) => {
                const items = v
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                setExtCliCfg({ allowed_repos: items });
              }}
              placeholder="留空表示不额外放行"
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="外部 CLI 超时毫秒 (timeout_ms)"
          description="外部 CLI 单次任务执行的默认超时时间（最低 1000，默认 600000）"
        >
          <div className="w-full sm:w-36">
            <NumericConsoleInput
              size="sm"
              value={extCliCfg.timeout_ms ?? 600000}
              fallback={600000}
              min={1000}
              onCommit={(timeout_ms) => setExtCliCfg({ timeout_ms })}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="工作区保留天数 (workspace_ttl_days)"
          description="隔离任务工作区自动清理前的保留天数（最低 1，默认 7）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.worker.workspace_ttl_days}
              fallback={7}
              min={1}
              onCommit={(workspace_ttl_days) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: { ...prev.worker, workspace_ttl_days },
                }))
              }
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="内置沙箱资源限制 (worker.sandbox)"
        description="isolated 模式下 Docker 容器沙箱的镜像与资源配额"
      >
        <SettingsRow title="沙箱镜像 (image)" description="Docker 镜像名称">
          <div className="w-full sm:w-64">
            <ConsoleInput
              size="sm"
              value={draft.worker.sandbox?.image ?? "hato-sandbox:latest"}
              onChange={(image) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    sandbox: {
                      image: image || "hato-sandbox:latest",
                      memory_limit: prev.worker.sandbox?.memory_limit ?? "2g",
                      cpus: prev.worker.sandbox?.cpus ?? "2",
                      pids_limit: prev.worker.sandbox?.pids_limit ?? 256,
                    },
                  },
                }))
              }
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow title="内存 / CPU / PID 上限" description="容器资源配额（memory_limit / cpus / pids_limit）">
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <ConsoleInput
              size="sm"
              className="w-20 font-mono"
              value={draft.worker.sandbox?.memory_limit ?? "2g"}
              onChange={(memory_limit) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    sandbox: {
                      image: prev.worker.sandbox?.image ?? "hato-sandbox:latest",
                      memory_limit: memory_limit || "2g",
                      cpus: prev.worker.sandbox?.cpus ?? "2",
                      pids_limit: prev.worker.sandbox?.pids_limit ?? 256,
                    },
                  },
                }))
              }
              placeholder="2g"
            />
            <ConsoleInput
              size="sm"
              className="w-16 font-mono"
              value={draft.worker.sandbox?.cpus ?? "2"}
              onChange={(cpus) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    sandbox: {
                      image: prev.worker.sandbox?.image ?? "hato-sandbox:latest",
                      memory_limit: prev.worker.sandbox?.memory_limit ?? "2g",
                      cpus: cpus || "2",
                      pids_limit: prev.worker.sandbox?.pids_limit ?? 256,
                    },
                  },
                }))
              }
              placeholder="2"
            />
            <NumericConsoleInput
              size="sm"
              className="w-24"
              value={draft.worker.sandbox?.pids_limit ?? 256}
              fallback={256}
              min={1}
              onCommit={(pids_limit) =>
                setDraft((prev) => ({
                  ...prev,
                  worker: {
                    ...prev.worker,
                    sandbox: {
                      image: prev.worker.sandbox?.image ?? "hato-sandbox:latest",
                      memory_limit: prev.worker.sandbox?.memory_limit ?? "2g",
                      cpus: prev.worker.sandbox?.cpus ?? "2",
                      pids_limit,
                    },
                  },
                }))
              }
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <div className="flex flex-col gap-3 rounded-xl border border-amber-500/30 bg-amber-500/6 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-2.5">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-foreground">一键完全访问（高权限）</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              无需批准即可编辑文件并运行可访问网络的命令，且将清除各后端单独覆写设置
            </div>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0 border-amber-500/40 text-amber-700 hover:bg-amber-500/12 dark:text-amber-300"
          onClick={applyAllNoApprovalPreset}
        >
          <ShieldAlert className="size-3.5" />
          设为完全访问
        </Button>
      </div>

      <SettingsCardGroup
        title="环境变量"
        description="注入到所有外置 CLI Worker 进程中的自定义环境变量（如镜像源、证书路径等）"
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              updateEnvRows([
                ...envRows,
                { id: `env-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, key: "", value: "" },
              ])
            }
          >
            <Plus className="size-3.5" />
            添加变量
          </Button>
        }
      >
        {envRows.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-muted-foreground">
            暂无自定义环境变量，仅保留基础系统变量与代理配置
          </div>
        ) : (
          envRows.map((row, idx) => (
            <div
              key={row.id}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-2.5"
            >
              <div className="w-full sm:w-52">
                <ConsoleInput
                  size="sm"
                  aria-label={`环境变量名 ${idx + 1}`}
                  placeholder="变量名 (如 PIP_INDEX_URL)"
                  value={row.key}
                  onChange={(nextKey) =>
                    updateEnvRows(
                      envRows.map((r) => (r.id === row.id ? { ...r, key: nextKey } : r)),
                    )
                  }
                />
              </div>
              <div className="min-w-0 flex-1">
                <ConsoleInput
                  size="sm"
                  aria-label={`环境变量值 ${idx + 1}`}
                  placeholder="变量值"
                  value={row.value}
                  onChange={(nextValue) =>
                    updateEnvRows(
                      envRows.map((r) => (r.id === row.id ? { ...r, value: nextValue } : r)),
                    )
                  }
                />
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                aria-label={`删除环境变量 ${row.key || idx + 1}`}
                onClick={() => updateEnvRows(envRows.filter((r) => r.id !== row.id))}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))
        )}
      </SettingsCardGroup>

      <section className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">外部执行后端</h3>
            <span className="text-[11px] text-muted-foreground/80">
              {isInitialProbing && displayProbes.length > 0
                ? `正在探测 ${displayProbes.length} 个已添加后端…`
                : `已添加 ${displayProbes.length} 个 · 已就绪 ${readyCount}${probingClis ? " · 刷新中…" : ""}`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {unaddedBackends.length > 0 ? (
              <ConsoleSelect
                size="sm"
                className="w-40"
                value=""
                placeholder="+ 添加后端"
                onValueChange={(next) => {
                  if (next) {
                    patchBackendConfig(next as ExternalCliProbeEntry["backend"], {
                      enabled: true,
                    });
                  }
                }}
                options={unaddedBackends.map((backend) => {
                  const cached = cliProbes.find((p) => p.backend === backend);
                  return {
                    value: backend,
                    label: BACKEND_DISPLAY_NAMES[backend],
                    hint: cached
                      ? cached.available
                        ? "已就绪"
                        : cached.installed
                          ? "握手异常"
                          : "未安装"
                      : undefined,
                  };
                })}
              />
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={probingClis}
              onClick={() => void loadCliProbes(true)}
            >
              <RefreshCw className={`size-3.5 ${probingClis ? "animate-spin" : ""}`} />
              {probingClis ? "探测中…" : "刷新后端状态"}
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          {displayProbes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/80 bg-card/40 px-4 py-6 text-center text-xs text-muted-foreground">
              尚未添加外部执行后端。点击右上角「+ 添加后端」按需启用 Codex / Antigravity / OpenCode / Pi / Claude Code。
            </div>
          ) : null}
          {displayProbes.map(({ probe, isPlaceholder }) => {
            const cfgKey = BACKEND_CONFIG_KEYS[probe.backend];
            const backendCfg = (extCliCfg[cfgKey] as Record<string, unknown> | undefined) ?? {};

            return (
              <div
                key={probe.backend}
                className="divide-y divide-border/70 rounded-xl border border-border/80 bg-card/60"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold text-foreground">
                      {BACKEND_DISPLAY_NAMES[probe.backend]}
                    </span>
                    {isPlaceholder ? (
                      <AnimatedBadge status="info" size="sm" pulse>
                        探测中…
                      </AnimatedBadge>
                    ) : probe.available ? (
                      <AnimatedBadge status="success" size="sm">
                        已就绪
                      </AnimatedBadge>
                    ) : (
                      <AnimatedBadge
                        status={probe.installed ? "danger" : "warning"}
                        size="sm"
                      >
                        {probe.installed ? "版本不兼容" : "未安装"}
                      </AnimatedBadge>
                    )}
                  </div>

                  <div className="flex items-center gap-2.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      onClick={() => {
                        setDiagCopied(false);
                        setDiagBackend(probe.backend);
                      }}
                    >
                      <FileText className="size-3.5" />
                      诊断
                    </Button>
                    <Switch
                      ariaLabel={`启用 ${BACKEND_DISPLAY_NAMES[probe.backend]}`}
                      checked={
                        typeof backendCfg.enabled === "boolean"
                          ? backendCfg.enabled
                          : probe.enabled
                      }
                      onCheckedChange={(on) =>
                        setBackendOptionOverride(probe.backend, "enabled", on)
                      }
                    />
                  </div>
                </div>

                {!probe.installed ? (
                  <p className="px-4 py-3 text-xs text-muted-foreground">
                    未检测到 {probe.command} 命令，安装后点击「刷新后端状态」即可启用
                  </p>
                ) : probe.reason ? (
                  <div className="bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
                    {probe.reason}
                  </div>
                ) : null}

                {probe.options.map((opt) => {
                  const rawOverride = backendCfg[opt.key];
                  if (opt.kind === "enum") {
                    const currentStr = readEnumOverrideValue(
                      probe.backend,
                      opt.key,
                      backendCfg,
                    );
                    const followLabel =
                      opt.key === "effort"
                        ? typeof opt.hostDefault === "string" && opt.hostDefault
                          ? `跟随本机 (${opt.hostDefault})`
                          : "跟随本机"
                        : "跟随全局";
                    const followIcon =
                      opt.key === "effort" ? (
                        <Laptop className="size-3.5 text-muted-foreground" />
                      ) : (
                        <Layers className="size-3.5 text-muted-foreground" />
                      );
                    const selectOptions = [
                      {
                        value: FOLLOW_PRESET_VALUE,
                        label: followLabel,
                        icon: followIcon,
                      },
                      ...(opt.choices ?? []).map((c) => ({
                        value: c,
                        label: CLI_CHOICE_LABELS[c] ?? c,
                        icon: CLI_CHOICE_ICONS[c],
                      })),
                    ];
                    return (
                      <div
                        key={opt.key}
                        className="flex h-12 items-center justify-between gap-4 px-4"
                      >
                        <span className="text-[13px] font-medium text-foreground">
                          {opt.label}
                        </span>
                        <ConsoleSelect
                          size="sm"
                          className="w-48 shrink-0"
                          value={currentStr}
                          options={selectOptions}
                          onValueChange={(next) =>
                            setBackendOptionOverride(
                              probe.backend,
                              opt.key,
                              next === FOLLOW_PRESET_VALUE ? undefined : next,
                            )
                          }
                        />
                      </div>
                    );
                  }

                  const boolValue =
                    typeof rawOverride === "boolean"
                      ? rawOverride
                      : Boolean(opt.effectiveHatoValue);
                  return (
                    <div
                      key={opt.key}
                      className="flex h-12 items-center justify-between gap-4 px-4"
                    >
                      <span className="text-[13px] font-medium text-foreground">
                        {opt.label}
                      </span>
                      <Switch
                        ariaLabel={`${BACKEND_DISPLAY_NAMES[probe.backend]} ${opt.label}`}
                        checked={boolValue}
                        onCheckedChange={(on) =>
                          setBackendOptionOverride(probe.backend, opt.key, on)
                        }
                      />
                    </div>
                  );
                })}

                <div className="flex flex-col gap-2 px-4 py-2.5 sm:min-h-12 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <span className="shrink-0 text-[13px] font-medium text-foreground">
                    模型
                  </span>
                  <CliModelSelector
                    value={typeof backendCfg.model === "string" ? backendCfg.model.trim() : ""}
                    models={probe.models ?? []}
                    defaultLabel="跟随本机"
                    loading={Boolean(loadingModelsByBackend[probe.backend])}
                    refreshDisabled={!probe.installed}
                    refreshAriaLabel={`刷新 ${BACKEND_DISPLAY_NAMES[probe.backend]} 模型列表`}
                    onRefresh={() => void refreshBackendModels(probe.backend)}
                    onChange={(next) => patchBackendConfig(probe.backend, { model: next })}
                    className="sm:w-72"
                  />
                </div>

                <div className="flex h-12 items-center justify-between gap-4 px-4">
                  <span className="text-[13px] font-medium text-foreground">
                    额外 ACP 参数
                  </span>
                  <ConsoleInput
                    size="sm"
                    className="w-56 font-mono"
                    value={
                      Array.isArray(backendCfg.acp_args)
                        ? backendCfg.acp_args.join(" ")
                        : ""
                    }
                    placeholder="空格分隔，如 --disable-telemetry"
                    onChange={(val) => {
                      const args = val
                        .split(/\s+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      patchBackendConfig(probe.backend, {
                        acp_args: args.length > 0 ? args : undefined,
                      });
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

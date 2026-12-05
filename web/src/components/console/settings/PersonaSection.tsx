import { AlertTriangle, Bot, Plus, Terminal, Trash2 } from "lucide-react";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { api, type ExternalCliModelOption, type HatoConfig } from "@/api";
import { ConsoleInput, ConsoleSelect } from "@/components/console/ConsolePrimitives";
import {
  CliModelSelector,
  NumericConsoleInput,
  SettingsCardGroup,
  SettingsRow,
} from "@/components/console/settings/Primitives";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";

export interface PersonaSectionProps {
  draft: HatoConfig;
  setDraft: Dispatch<SetStateAction<HatoConfig>>;
  initialLoop: "builtin" | "agy";
  onToast?: (input: {
    title: string;
    description?: string;
    status?: "info" | "success" | "error";
  }) => void;
}

type PersonaAgyConfig = NonNullable<NonNullable<HatoConfig["persona"]>["agy"]>;

const LOOP_OPTIONS = [
  {
    value: "builtin",
    label: "Builtin（内置主对话循环）",
    icon: <Bot className="size-3.5 text-muted-foreground" />,
  },
  {
    value: "agy",
    label: "Antigravity CLI (ACP)",
    icon: <Terminal className="size-3.5 text-muted-foreground" />,
  },
];

const PERSONA_AGY_CACHE_KEY = "hato.personaAgyProbeCache";

type CachedPersonaAgyProbe = {
  command: string;
  installed: boolean;
  resolvedPath?: string;
  models: ExternalCliModelOption[];
  error?: string;
};

function readStoredPersonaAgyCache(): CachedPersonaAgyProbe | null {
  try {
    const raw = window.localStorage.getItem(PERSONA_AGY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedPersonaAgyProbe;
    return parsed && typeof parsed.command === "string" && Array.isArray(parsed.models)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function writeStoredPersonaAgyCache(value: CachedPersonaAgyProbe): void {
  try {
    window.localStorage.setItem(PERSONA_AGY_CACHE_KEY, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

let cachedPersonaAgyProbe: CachedPersonaAgyProbe | null =
  typeof window !== "undefined" ? readStoredPersonaAgyCache() : null;

export function PersonaSection({
  draft,
  setDraft,
  initialLoop,
  onToast,
}: PersonaSectionProps) {
  const loop = draft.persona?.loop ?? "builtin";
  const agy = draft.persona?.agy ?? {};
  const loopChanged = loop !== initialLoop;
  const effectiveCommand = agy.command?.trim() || "agy";
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const syncedOnceRef = useRef(false);

  const [agyProbeState, setAgyProbeState] = useState<{
    loading: boolean;
    installed: boolean;
    resolvedPath?: string;
    models: ExternalCliModelOption[];
    error?: string;
  }>(() => {
    if (cachedPersonaAgyProbe && cachedPersonaAgyProbe.command === effectiveCommand) {
      return {
        loading: false,
        installed: cachedPersonaAgyProbe.installed,
        resolvedPath: cachedPersonaAgyProbe.resolvedPath,
        models: cachedPersonaAgyProbe.models,
        error: cachedPersonaAgyProbe.error,
      };
    }
    return {
      loading: false,
      installed: true,
      models: [],
    };
  });

  const loadPersonaAgyModels = useCallback(async (refresh = false) => {
    const showLoading = refresh || !cachedPersonaAgyProbe;
    if (showLoading) {
      setAgyProbeState((prev) => ({ ...prev, loading: true }));
    }
    try {
      const res = await api.getPersonaAgyModels(refresh);
      const nextCache: CachedPersonaAgyProbe = {
        command: res.command,
        installed: res.installed,
        resolvedPath: res.resolvedPath,
        models: res.models,
        error: res.error,
      };
      cachedPersonaAgyProbe = nextCache;
      writeStoredPersonaAgyCache(nextCache);
      setAgyProbeState({
        loading: false,
        installed: res.installed,
        resolvedPath: res.resolvedPath,
        models: res.models,
        error: res.error,
      });
      if (refresh) {
        onToastRef.current?.({
          title: "Antigravity 模型列表已刷新",
          description: `共发现 ${res.models.length} 个可用模型`,
          status: "success",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgyProbeState((prev) => ({ ...prev, loading: false, error: msg }));
      if (refresh) {
        onToastRef.current?.({
          title: "刷新 Antigravity 模型失败",
          description: msg,
          status: "error",
        });
      }
    }
  }, []);

  useEffect(() => {
    if (loop !== "agy") return;
    if (syncedOnceRef.current) return;
    syncedOnceRef.current = true;
    if (!cachedPersonaAgyProbe || cachedPersonaAgyProbe.command !== effectiveCommand) {
      void loadPersonaAgyModels(false);
    }
  }, [effectiveCommand, loop, loadPersonaAgyModels]);

  const tgCount = draft.owner.channels.tg.user_ids.length;
  const qqCount = draft.owner.channels.qq.open_ids.length;
  const multiOwnerViolation = loop === "agy" && (tgCount > 1 || qqCount > 1);

  const patchAgy = (patch: Partial<PersonaAgyConfig>) => {
    setDraft((prev) => {
      const nextAgy: PersonaAgyConfig = {
        ...(prev.persona?.agy ?? {}),
        ...patch,
      };
      for (const key of ["command", "model", "effort", "app_data_dir"] as const) {
        const val = nextAgy[key];
        if (typeof val === "string" && val.trim() === "") {
          delete nextAgy[key];
        }
      }
      if (Array.isArray(nextAgy.builtin_readonly_paths) && nextAgy.builtin_readonly_paths.length === 0) {
        delete nextAgy.builtin_readonly_paths;
      }
      if (Array.isArray(nextAgy.acp_args) && nextAgy.acp_args.length === 0) {
        delete nextAgy.acp_args;
      }
      return {
        ...prev,
        persona: {
          ...prev.persona,
          agy: nextAgy,
        },
      };
    });
  };

  const readonlyPathsText = (agy.builtin_readonly_paths ?? []).join(", ");
  const acpArgsText = (agy.acp_args ?? []).join(" ");

  const [envRows, setEnvRows] = useState<Array<{ id: string; key: string; value: string }>>(() =>
    Object.entries(agy.env ?? {}).map(([key, value], idx) => ({
      id: `agy-env-${idx}-${key}`,
      key,
      value,
    })),
  );

  useEffect(() => {
    const record = draft.persona?.agy?.env ?? {};
    const currentNonEmpty: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      if (k) currentNonEmpty[k] = row.value;
    }
    if (JSON.stringify(record) !== JSON.stringify(currentNonEmpty)) {
      setEnvRows(
        Object.entries(record).map(([key, value], idx) => ({
          id: `agy-env-${idx}-${key}`,
          key,
          value,
        })),
      );
    }
  }, [draft.persona?.agy?.env]);

  const commitEnvRows = (nextRows: Array<{ id: string; key: string; value: string }>) => {
    setEnvRows(nextRows);
    const nextEnv: Record<string, string> = {};
    for (const row of nextRows) {
      const k = row.key.trim();
      if (k) nextEnv[k] = row.value;
    }
    patchAgy({ env: Object.keys(nextEnv).length > 0 ? nextEnv : undefined });
  };

  return (
    <div className="flex flex-col gap-6">
      <SettingsCardGroup
        title="主对话运行引擎"
        description="选择主对话 (Persona) 使用内置 LLM 循环，或通过 Antigravity CLI (ACP) 驱动。"
      >
        <SettingsRow
          title="Persona 循环模式"
          description={
            loop === "agy"
              ? "当前使用 Antigravity CLI (ACP) 驱动主对话；切换引擎后需重启 Hato 服务生效。"
              : "当前使用内置主对话循环（模型来自「模型 → 功能槽位」中的 persona 槽位）；切换引擎后需重启 Hato 服务生效。"
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <ConsoleSelect
              size="sm"
              value={loop}
              onValueChange={(next) =>
                setDraft((prev) => ({
                  ...prev,
                  persona: {
                    ...prev.persona,
                    loop: next as "builtin" | "agy",
                  },
                }))
              }
              options={LOOP_OPTIONS}
              className="w-60"
            />
            {loopChanged ? (
              <AnimatedBadge status="warning" pulse>
                保存后需重启生效
              </AnimatedBadge>
            ) : null}
          </div>
        </SettingsRow>

        {multiOwnerViolation ? (
          <div className="flex items-start gap-2.5 bg-amber-500/10 px-4 py-3 text-xs text-amber-600 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <p className="leading-relaxed">
              合规限制：开启 <code>persona.loop = "agy"</code> 时仅允许单用户使用（当前 Telegram 白名单 {tgCount} 个，QQ {qqCount} 个）。请先缩减为单个用户再保存。
            </p>
          </div>
        ) : null}
      </SettingsCardGroup>

      {loop === "agy" ? (
        <SettingsCardGroup
          title="Antigravity ACP 配置"
          description="配置主对话使用的 agy 二进制路径、模型、数据目录与内置工具权限。"
          actions={
            agyProbeState.loading && agyProbeState.models.length === 0 ? (
              <AnimatedBadge status="info" pulse>
                探测模型中…
              </AnimatedBadge>
            ) : (
              <AnimatedBadge status={agyProbeState.installed ? "success" : "warning"}>
                {agyProbeState.installed
                  ? agyProbeState.models.length > 0
                    ? `已就绪 · ${agyProbeState.models.length} 个模型`
                    : "已检测到 agy"
                  : "未检测到 agy"}
              </AnimatedBadge>
            )
          }
        >
          <SettingsRow
            title="CLI 命令路径 (command)"
            description={
              agyProbeState.resolvedPath
                ? `默认使用 agy（当前检测到：${agyProbeState.resolvedPath}）；若在 systemd 下找不到，可直接填绝对路径。`
                : "默认使用 agy；可填绝对路径（如 /root/.local/bin/agy）。留空则使用默认值 agy。"
            }
          >
            <ConsoleInput
              size="sm"
              value={agy.command ?? ""}
              onChange={(val) => patchAgy({ command: val })}
              placeholder="agy"
              className="w-full font-mono sm:w-64"
            />
          </SettingsRow>

          <SettingsRow
            title="主对话模型 (model)"
            description="用于 Antigravity ACP 会话的完整模型 ID（思考强度由模型后缀决定，如 -low / -medium / -high / -xhigh，默认 gemini-4-hydrogen-low）。"
          >
            <CliModelSelector
              value={agy.model?.trim() ?? ""}
              models={agyProbeState.models}
              defaultLabel="默认 (gemini-4-hydrogen-low)"
              customPlaceholder="gemini-4-hydrogen-low"
              loading={agyProbeState.loading}
              refreshDisabled={!agyProbeState.installed && !agyProbeState.loading}
              refreshAriaLabel="刷新 agy 可用模型列表"
              onRefresh={() => void loadPersonaAgyModels(true)}
              onChange={(next) => patchAgy({ model: next })}
              className="sm:w-72"
            />
          </SettingsRow>

          <SettingsRow
            title="应用数据目录 (app_data_dir)"
            description="传递给 agy acp --app-data-dir。默认 hato-persona（与本机 IDE 隔离）；若要直接复用宿主机登录态与配置，可填 antigravity-cli。"
          >
            <ConsoleInput
              size="sm"
              value={agy.app_data_dir ?? ""}
              onChange={(val) => patchAgy({ app_data_dir: val })}
              placeholder="hato-persona"
              className="w-full font-mono sm:w-64"
            />
          </SettingsRow>

          <SettingsRow
            title="仅暴露核心 MCP 工具 (core_tools_only)"
            description="开启后仅向 AGY 暴露核心工具组（记忆、提醒、文件发送、委派 Worker 等），减少上下文工具噪音。默认开启。"
          >
            <Switch
              checked={agy.core_tools_only ?? true}
              onCheckedChange={(checked) => patchAgy({ core_tools_only: checked })}
            />
          </SettingsRow>

          <SettingsRow
            title="允许 AGY 内置工具 (allow_builtin_tools)"
            description="默认关闭（只走 Hato MCP 工具）。开启后仅放行下方配置目录内的只读文件工具。"
          >
            <Switch
              checked={agy.allow_builtin_tools ?? false}
              onCheckedChange={(checked) => patchAgy({ allow_builtin_tools: checked })}
            />
          </SettingsRow>

          <SettingsRow
            title="内置工具只读白名单路径 (builtin_readonly_paths)"
            description="逗号分隔的路径列表；留空则使用默认路径（Hato 数据目录、prompts、skills 等）。"
          >
            <ConsoleInput
              size="sm"
              value={readonlyPathsText}
              onChange={(val) => {
                const items = val
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                patchAgy({ builtin_readonly_paths: items.length > 0 ? items : undefined });
              }}
              placeholder="留空使用默认只读目录，多路径用逗号分隔"
              className="w-full font-mono sm:w-72"
            />
          </SettingsRow>

          <SettingsRow
            title="Steer 合并防抖 (steer_debounce_ms)"
            description="主对话执行期间收到新消息时的合并防抖毫秒数（0 - 15000，默认 1500）。"
          >
            <NumericConsoleInput
              size="sm"
              value={agy.steer_debounce_ms ?? 1500}
              fallback={1500}
              min={0}
              max={15000}
              onCommit={(val) => patchAgy({ steer_debounce_ms: Math.min(15000, Math.max(0, val)) })}
              className="w-32"
            />
          </SettingsRow>

          <SettingsRow
            title="静默超时 (silent_timeout_ms)"
            description="ACP 回合无输出超时判定毫秒数（最低 5000，默认 120000）。"
          >
            <NumericConsoleInput
              size="sm"
              value={agy.silent_timeout_ms ?? 120000}
              fallback={120000}
              min={5000}
              onCommit={(val) => patchAgy({ silent_timeout_ms: Math.max(5000, val) })}
              className="w-32"
            />
          </SettingsRow>

          <SettingsRow
            title="额外 ACP 启动参数 (acp_args)"
            description="附加到 agy acp 命令行后的额外参数，用空格分隔。"
          >
            <ConsoleInput
              size="sm"
              value={acpArgsText}
              onChange={(val) => {
                const args = val
                  .split(/\s+/)
                  .map((s) => s.trim())
                  .filter(Boolean);
                patchAgy({ acp_args: args.length > 0 ? args : undefined });
              }}
              placeholder="例如：--disable-telemetry"
              className="w-full font-mono sm:w-72"
            />
          </SettingsRow>

          <SettingsRow
            title="自定义环境变量 (env)"
            description="注入到主对话 agy acp 子进程的额外环境变量"
            alignTop
          >
            <div className="flex w-full flex-col gap-2 sm:w-80">
              {envRows.map((row) => (
                <div key={row.id} className="flex items-center gap-1.5">
                  <ConsoleInput
                    size="sm"
                    value={row.key}
                    onChange={(k) =>
                      commitEnvRows(
                        envRows.map((r) => (r.id === row.id ? { ...r, key: k } : r)),
                      )
                    }
                    placeholder="KEY"
                    className="w-32 font-mono"
                  />
                  <ConsoleInput
                    size="sm"
                    value={row.value}
                    onChange={(v) =>
                      commitEnvRows(
                        envRows.map((r) => (r.id === row.id ? { ...r, value: v } : r)),
                      )
                    }
                    placeholder="VALUE"
                    className="flex-1 font-mono"
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="删除环境变量"
                    onClick={() =>
                      commitEnvRows(envRows.filter((r) => r.id !== row.id))
                    }
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    commitEnvRows([
                      ...envRows,
                      {
                        id: `agy-env-${Date.now()}-${envRows.length}`,
                        key: "",
                        value: "",
                      },
                    ])
                  }
                >
                  <Plus className="mr-1 size-3.5" />
                  添加变量
                </Button>
              </div>
            </div>
          </SettingsRow>
        </SettingsCardGroup>
      ) : null}
    </div>
  );
}

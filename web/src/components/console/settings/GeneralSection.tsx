import { Plus, RefreshCw, Trash2, User } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { HatoConfig, TelegramUserProfile } from "@/api";
import { ConsoleInput, ConsoleSelect } from "@/components/console/ConsolePrimitives";
import {
  NumericConsoleInput,
  SettingsCardGroup,
  SettingsRow,
  THEME_OPTIONS,
} from "@/components/console/settings/Primitives";
import { getAvatarInitials, getAvatarTone } from "@/components/console/settings/types";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { cn } from "@/lib/utils";

export interface GeneralSectionProps {
  draft: HatoConfig;
  setDraft: Dispatch<SetStateAction<HatoConfig>>;
  consoleCfg: { enabled: boolean; host: string; port: number; auth_token_env?: string };
  setConsoleCfg: (patch: Partial<{ enabled: boolean; host: string; port: number; auth_token_env?: string }>) => void;
  tgWhitelistIds: Array<string | number>;
  tgProfiles: Record<string, TelegramUserProfile>;
  loadingTgProfiles: boolean;
  loadTgProfiles: (ids: Array<string | number>, forceRefresh?: boolean) => Promise<void>;
  newTgIdInput: string;
  setNewTgIdInput: (value: string) => void;
  handleAddTgWhitelistIds: () => void;
  handleRemoveTgWhitelistId: (idStr: string) => void;
  theme: string | undefined;
  setTheme: (theme: string) => void;
}

export function GeneralSection({
  draft,
  setDraft,
  consoleCfg,
  setConsoleCfg,
  tgWhitelistIds,
  tgProfiles,
  loadingTgProfiles,
  loadTgProfiles,
  newTgIdInput,
  setNewTgIdInput,
  handleAddTgWhitelistIds,
  handleRemoveTgWhitelistId,
  theme,
  setTheme,
}: GeneralSectionProps) {
  return (
    <div className="flex flex-col gap-6">
      <SettingsCardGroup title="主人与身份">
        <SettingsRow title="主人账号标识" description="默认会话关联的主人 ID">
          <div className="w-full sm:w-64">
            <ConsoleInput
              size="sm"
              value={draft.owner.canonical_user_id}
              onChange={(v) =>
                setDraft((p) => ({ ...p, owner: { ...p.owner, canonical_user_id: v } }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow title="时区" description="用于日程提醒、时间展示与日志记录">
          <div className="w-full sm:w-64">
            <ConsoleInput
              size="sm"
              value={draft.owner.timezone}
              onChange={(v) =>
                setDraft((p) => ({ ...p, owner: { ...p.owner, timezone: v } }))
              }
              placeholder="Asia/Shanghai"
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="主动消息通道 (proactive_channel)"
          description="定时提醒或后台任务主动推送给主人时优先使用的通道"
        >
          <div className="w-full sm:w-64">
            <ConsoleSelect
              size="sm"
              value={draft.owner.proactive_channel}
              onValueChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  owner: {
                    ...p.owner,
                    proactive_channel: v as "tg" | "qq" | "last_active",
                  },
                }))
              }
              options={[
                { value: "last_active", label: "最近活跃通道 (last_active)" },
                { value: "tg", label: "Telegram (tg)" },
                { value: "qq", label: "QQ (qq)" },
              ]}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="免打扰时段 (quiet_hours)"
          description="在此时间段内暂缓非紧急主动推送（HH:MM 格式，例如 23:00 - 08:00）"
        >
          <div className="flex w-full items-center gap-2 sm:w-64">
            <ConsoleInput
              size="sm"
              value={draft.owner.quiet_hours.start}
              onChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  owner: {
                    ...p.owner,
                    quiet_hours: { ...p.owner.quiet_hours, start: v },
                  },
                }))
              }
              onBlur={() => {
                if (!/^\d{1,2}:\d{2}$/.test(draft.owner.quiet_hours.start.trim())) {
                  setDraft((p) => ({
                    ...p,
                    owner: {
                      ...p.owner,
                      quiet_hours: { ...p.owner.quiet_hours, start: "23:00" },
                    },
                  }));
                }
              }}
              placeholder="23:00"
              className="font-mono"
            />
            <span className="text-xs text-muted-foreground">至</span>
            <ConsoleInput
              size="sm"
              value={draft.owner.quiet_hours.end}
              onChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  owner: {
                    ...p.owner,
                    quiet_hours: { ...p.owner.quiet_hours, end: v },
                  },
                }))
              }
              onBlur={() => {
                if (!/^\d{1,2}:\d{2}$/.test(draft.owner.quiet_hours.end.trim())) {
                  setDraft((p) => ({
                    ...p,
                    owner: {
                      ...p.owner,
                      quiet_hours: { ...p.owner.quiet_hours, end: "08:00" },
                    },
                  }));
                }
              }}
              placeholder="08:00"
              className="font-mono"
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="上下文压缩与热区清空"
        description="控制上下文摘要压缩方式，以及工作记忆热区何时归档长期记忆并清空"
      >
        <SettingsRow
          title="上下文压缩方式"
          description="使用 curator 时以独立精简提示词低成本压缩；复用主对话时参照 CodingAgent 做法，以只读分支复用当前对话完整前缀（含系统提示词、工具声明与热区消息）命中提示词缓存，不修改当前会话且禁止执行工具"
        >
          <div className="w-full sm:w-64">
            <ConsoleSelect
              size="sm"
              value={draft.context.compaction_mode ?? "curator"}
              onValueChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: {
                    ...p.context,
                    compaction_mode:
                      v === "reuse_conversation" ? "reuse_conversation" : "curator",
                  },
                }))
              }
              options={[
                { value: "curator", label: "使用 curator（独立低成本槽位）" },
                { value: "reuse_conversation", label: "复用主对话（只读分支命中缓存）" },
              ]}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          title="清空模式"
          description="定时模式按每日固定时间清空（聊天时自动顺延）；缓存模式趁提示词缓存未过期时预摘要并在闲置后归档"
        >
          <div className="w-full sm:w-64">
            <ConsoleSelect
              size="sm"
              value={draft.context.clear_mode ?? "idle"}
              onValueChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: {
                    ...p.context,
                    clear_mode:
                      v === "scheduled" ? "scheduled" : v === "idle" ? "idle" : "cache",
                  },
                }))
              }
              options={[
                { value: "cache", label: "缓存模式（趁缓存未过期归档）" },
                { value: "scheduled", label: "定时模式（每日定时清空归档）" },
                { value: "idle", label: "静默模式（无对话超时直接清空，不发请求）" },
              ]}
            />
          </div>
        </SettingsRow>

        {(draft.context.clear_mode ?? "idle") === "scheduled" ? (
          <>
            <SettingsRow
              title="每日清空时间"
              description={`按主人时区（${draft.owner.timezone || "Asia/Shanghai"}）触发，格式 HH:MM`}
            >
              <div className="w-full sm:w-40">
                <ConsoleInput
                  size="sm"
                  value={draft.context.scheduled_clear_time ?? "01:00"}
                  onChange={(v) =>
                    setDraft((p) => ({
                      ...p,
                      context: { ...p.context, scheduled_clear_time: v },
                    }))
                  }
                  placeholder="01:00"
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title="活跃聊天顺延（分钟）"
              description="到达清空时间或顺延期内有新消息时，每发一条消息向后顺延的分钟数"
            >
              <div className="w-full sm:w-40">
                <ConsoleInput
                  size="sm"
                  type="number"
                  min={1}
                  value={String(draft.context.scheduled_defer_minutes ?? 30)}
                  onChange={(v) => {
                    const num = Math.max(1, Number(v) || 30);
                    setDraft((p) => ({
                      ...p,
                      context: { ...p.context, scheduled_defer_minutes: num },
                    }));
                  }}
                  placeholder="30"
                />
              </div>
            </SettingsRow>
          </>
        ) : (
          <>
            {(draft.context.clear_mode ?? "idle") === "cache" ? (
              <SettingsRow
                title="热缓存预摘要时间（分钟）"
                description="无新消息后趁提示词缓存未失效生成过渡摘要草稿"
              >
                <div className="w-full sm:w-40">
                  <ConsoleInput
                    size="sm"
                    type="number"
                    min={1}
                    value={String(draft.context.pre_compact_after_minutes)}
                    onChange={(v) => {
                      const num = Math.max(1, Number(v) || 50);
                      setDraft((p) => ({
                        ...p,
                        context: { ...p.context, pre_compact_after_minutes: num },
                      }));
                    }}
                    placeholder="50"
                  />
                </div>
              </SettingsRow>
            ) : null}
            <SettingsRow
              title={
                (draft.context.clear_mode ?? "idle") === "idle"
                  ? "无对话静默清空时间（分钟）"
                  : "闲置归档提交时间（分钟）"
              }
              description={
                (draft.context.clear_mode ?? "idle") === "idle"
                  ? "无新消息超过该时长后直接清空并归档热区，不发起摘要请求"
                  : "无新消息后将旧热区写入长期记忆并提交压缩摘要"
              }
            >
              <div className="w-full sm:w-40">
                <ConsoleInput
                  size="sm"
                  type="number"
                  min={1}
                  value={String(draft.context.idle_commit_after_minutes)}
                  onChange={(v) => {
                    const num = Math.max(1, Number(v) || 60);
                    setDraft((p) => ({
                      ...p,
                      context: { ...p.context, idle_commit_after_minutes: num },
                    }));
                  }}
                  placeholder="60"
                />
              </div>
            </SettingsRow>
          </>
        )}
      </SettingsCardGroup>

      <SettingsCardGroup
        title="上下文与记忆高级阈值"
        description="控制热区消息水位、时间分割标记、历史回看窗口及 Open Loops 触发策略"
      >
        <SettingsRow
          title="热区高水位 (hot_messages_high_watermark)"
          description="热区消息数达到该值时触发压缩（最低 4）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.context.hot_messages_high_watermark}
              fallback={40}
              min={4}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: { ...p.context, hot_messages_high_watermark: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="压缩后保留消息数 (hot_messages_keep_after_compact)"
          description="每次压缩后保留在热区的最近消息条数（最低 1）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.context.hot_messages_keep_after_compact}
              fallback={12}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: { ...p.context, hot_messages_keep_after_compact: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="触发压缩最小消息数 (min_messages_to_compact)"
          description="待压缩区间至少包含的消息条数（最低 2）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.context.min_messages_to_compact}
              fallback={8}
              min={2}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: { ...p.context, min_messages_to_compact: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="对话间隔标记阈值 (gap_marker_threshold_minutes)"
          description="两条消息间隔超过该分钟数时在上下文中插入时间间隔标记（最低 1）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.context.gap_marker_threshold_minutes}
              fallback={30}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: { ...p.context, gap_marker_threshold_minutes: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="历史回看限制 (lookback)"
          description="单次热区回看的最大步数、总消息数与小时跨度"
        >
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>步数</span>
              <NumericConsoleInput
                size="sm"
                className="w-20"
                value={draft.context.lookback.max_step_count}
                fallback={10}
                min={1}
                onCommit={(v) =>
                  setDraft((p) => ({
                    ...p,
                    context: {
                      ...p.context,
                      lookback: { ...p.context.lookback, max_step_count: v },
                    },
                  }))
                }
              />
            </div>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>消息</span>
              <NumericConsoleInput
                size="sm"
                className="w-20"
                value={draft.context.lookback.max_total_messages}
                fallback={80}
                min={1}
                onCommit={(v) =>
                  setDraft((p) => ({
                    ...p,
                    context: {
                      ...p.context,
                      lookback: { ...p.context.lookback, max_total_messages: v },
                    },
                  }))
                }
              />
            </div>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>小时</span>
              <NumericConsoleInput
                size="sm"
                className="w-20"
                value={draft.context.lookback.max_hours}
                fallback={24}
                min={1}
                onCommit={(v) =>
                  setDraft((p) => ({
                    ...p,
                    context: {
                      ...p.context,
                      lookback: { ...p.context.lookback, max_hours: v },
                    },
                  }))
                }
              />
            </div>
          </div>
        </SettingsRow>
        <SettingsRow
          title="Open Loops 延迟与连发上限"
          description="聊天结束后延迟多少分钟跟进（min 0），以及连续未回复时的最大追问次数（min 1）"
        >
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>延迟(分)</span>
              <NumericConsoleInput
                size="sm"
                className="w-24"
                value={draft.memory.open_loops.defer_after_chat_minutes}
                fallback={30}
                min={0}
                onCommit={(v) =>
                  setDraft((p) => ({
                    ...p,
                    memory: {
                      ...p.memory,
                      open_loops: { ...p.memory.open_loops, defer_after_chat_minutes: v },
                    },
                  }))
                }
              />
            </div>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>上限</span>
              <NumericConsoleInput
                size="sm"
                className="w-20"
                value={draft.memory.open_loops.max_unanswered_streak}
                fallback={2}
                min={1}
                onCommit={(v) =>
                  setDraft((p) => ({
                    ...p,
                    memory: {
                      ...p.memory,
                      open_loops: { ...p.memory.open_loops, max_unanswered_streak: v },
                    },
                  }))
                }
              />
            </div>
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="Telegram 白名单"
        description="仅列表中的账号可通过 Telegram Bot 发起私聊"
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loadingTgProfiles || tgWhitelistIds.length === 0}
            onClick={() => void loadTgProfiles(tgWhitelistIds, true)}
          >
            <RefreshCw className={`size-3.5 ${loadingTgProfiles ? "animate-spin" : ""}`} />
            刷新用户资料
          </Button>
        }
      >
        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
          <div className="flex-1">
            <ConsoleInput
              size="sm"
              value={newTgIdInput}
              onChange={setNewTgIdInput}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddTgWhitelistIds();
                }
              }}
              placeholder="输入 Telegram 用户 ID（支持逗号分隔）"
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={handleAddTgWhitelistIds}
            disabled={!newTgIdInput.trim()}
          >
            <Plus className="size-3.5" />
            添加到白名单
          </Button>
        </div>

        {tgWhitelistIds.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            暂无 Telegram 白名单用户，请在上方输入用户 ID 添加。
          </div>
        ) : (
          tgWhitelistIds.map((rawId) => {
            const idStr = String(rawId).trim();
            const profile = tgProfiles[idStr];
            const initials = getAvatarInitials(idStr, profile?.displayName);
            const tone = getAvatarTone(idStr);

            return (
              <div
                key={idStr}
                className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/20"
              >
                <div className="flex min-w-0 items-center gap-3">
                  {profile?.avatarDataUrl ? (
                    <img
                      src={profile.avatarDataUrl}
                      alt={profile.displayName || idStr}
                      className="size-9 shrink-0 rounded-full object-cover ring-1 ring-border/80"
                    />
                  ) : profile?.displayName ? (
                    <div
                      className={cn(
                        "grid size-9 shrink-0 place-items-center rounded-full border text-xs font-semibold",
                        tone,
                      )}
                    >
                      {initials}
                    </div>
                  ) : (
                    <div className="grid size-9 shrink-0 place-items-center rounded-full border border-border/70 bg-muted/50 text-muted-foreground">
                      <User className="size-4" />
                    </div>
                  )}

                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {profile?.displayName || `用户 ${idStr}`}
                      </span>
                      {profile?.username ? (
                        <span className="font-mono text-xs text-muted-foreground">
                          @{profile.username}
                        </span>
                      ) : null}
                      {profile && !profile.ok ? (
                        <span
                          title={profile.error}
                          className="text-[11px] text-muted-foreground/75"
                        >
                          未同步资料
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                      ID: {idStr}
                    </div>
                  </div>
                </div>

                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={`移除用户 ${idStr}`}
                  onClick={() => handleRemoveTgWhitelistId(idStr)}
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            );
          })
        )}
      </SettingsCardGroup>

      <SettingsCardGroup title="外观与控制台">
        <SettingsRow title="界面外观" description="切换控制台浅色、深色或跟随系统主题">
          <div className="w-full sm:w-44">
            <ConsoleSelect
              size="sm"
              value={theme ?? "system"}
              options={THEME_OPTIONS}
              onValueChange={(val) => setTheme(val)}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="启用 Web 控制台"
          description="关闭后将停止本地管理界面服务（修改需重启服务生效）"
        >
          <Switch
            ariaLabel="启用 Web 控制台"
            checked={consoleCfg.enabled}
            onCheckedChange={(on) => setConsoleCfg({ enabled: on })}
          />
        </SettingsRow>
        <SettingsRow title="监听地址" description="默认仅限本机。其他监听地址需要访问令牌，修改地址后重启生效。">
          <div className="w-full sm:w-52">
            <ConsoleInput
              size="sm"
              value={consoleCfg.host}
              onChange={(v) => setConsoleCfg({ host: v })}
            />
          </div>
        </SettingsRow>
        <SettingsRow title="服务端口" description="修改端口需重启服务生效">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={consoleCfg.port}
              fallback={3820}
              min={1}
              onCommit={(port) => setConsoleCfg({ port })}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="访问令牌环境变量"
          description="填写存放令牌的环境变量名。仅本机回环监听可以留空。"
        >
          <div className="w-full sm:w-64">
            <ConsoleInput
              size="sm"
              value={consoleCfg.auth_token_env ?? ""}
              onChange={(v) => setConsoleCfg({ auth_token_env: v.trim() || undefined })}
              placeholder="例如 HATO_CONSOLE_TOKEN"
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="LLM 调用重试 (llm_retry)"
        description="主对话与功能模型调用遇到临时错误或限流时的指数退避重试策略"
      >
        <SettingsRow title="最大重试次数 (max_retries)" description="允许重试的次数上限（0 - 10，默认 5）">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.llm_retry?.max_retries ?? 5}
              fallback={5}
              min={0}
              max={10}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  llm_retry: { ...p.llm_retry, max_retries: Math.min(10, Math.max(0, v)) },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow title="初始延迟 (initial_delay_ms)" description="首次重试前的等待毫秒数（默认 1000）">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.llm_retry?.initial_delay_ms ?? 1000}
              fallback={1000}
              min={0}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  llm_retry: { ...p.llm_retry, initial_delay_ms: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow title="退避倍数 (backoff_multiplier)" description="每次重试延迟的指数倍增系数（最低 1，默认 2）">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.llm_retry?.backoff_multiplier ?? 2}
              fallback={2}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  llm_retry: { ...p.llm_retry, backoff_multiplier: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow title="最大退避延迟 (max_delay_ms)" description="单次重试等待的最大毫秒数（默认 15000）">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.llm_retry?.max_delay_ms ?? 15000}
              fallback={15000}
              min={0}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  llm_retry: { ...p.llm_retry, max_delay_ms: v },
                }))
              }
            />
          </div>
        </SettingsRow>
        <SettingsRow title="启用随机抖动 (jitter)" description="在重试等待时间中加入随机抖动，避免并发雪崩">
          <Switch
            ariaLabel="启用随机抖动"
            checked={draft.llm_retry?.jitter ?? true}
            onCheckedChange={(on) =>
              setDraft((p) => ({
                ...p,
                llm_retry: { ...p.llm_retry, jitter: on },
              }))
            }
          />
        </SettingsRow>
        <SettingsRow
          title="重试提示阈值 (notify_after_retry)"
          description="连续重试达到第 N 次时通知用户正在重试（0 - 10，设为 0 关闭提示，默认 3）"
        >
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.llm_retry?.notify_after_retry ?? 3}
              fallback={3}
              min={0}
              max={10}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  llm_retry: {
                    ...p.llm_retry,
                    notify_after_retry: Math.min(10, Math.max(0, v)),
                  },
                }))
              }
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="版本更新检查 (updates)"
        description="自动检查 Hato 新版本发布并决定是否通过 IM 通知"
      >
        <SettingsRow title="自动检查更新 (check_enabled)" description="定期检查 GitHub Release 是否有新版本">
          <Switch
            ariaLabel="自动检查更新"
            checked={draft.updates?.check_enabled ?? true}
            onCheckedChange={(on) =>
              setDraft((p) => ({
                ...p,
                updates: { ...p.updates, check_enabled: on },
              }))
            }
          />
        </SettingsRow>
        <SettingsRow title="更新通道 (channel)" description="选择 stable（正式版）或 nightly（每日构建）">
          <div className="w-full sm:w-48">
            <ConsoleSelect
              size="sm"
              value={draft.updates?.channel ?? "stable"}
              onValueChange={(v) =>
                setDraft((p) => ({
                  ...p,
                  updates: {
                    ...p.updates,
                    channel: v === "nightly" ? "nightly" : "stable",
                  },
                }))
              }
              options={[
                { value: "stable", label: "stable（正式版）" },
                { value: "nightly", label: "nightly（每日构建）" },
              ]}
            />
          </div>
        </SettingsRow>
        <SettingsRow title="IM 更新推送 (im_notify_enabled)" description="发现新版本时主动通过聊天通道提醒主人">
          <Switch
            ariaLabel="IM 更新推送"
            checked={draft.updates?.im_notify_enabled ?? false}
            onCheckedChange={(on) =>
              setDraft((p) => ({
                ...p,
                updates: { ...p.updates, im_notify_enabled: on },
              }))
            }
          />
        </SettingsRow>
        <SettingsRow title="检查间隔小时 (check_interval_hours)" description="两次检查之间的间隔小时数（1 - 168，默认 24）">
          <div className="w-full sm:w-32">
            <NumericConsoleInput
              size="sm"
              value={draft.updates?.check_interval_hours ?? 24}
              fallback={24}
              min={1}
              max={168}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  updates: {
                    ...p.updates,
                    check_interval_hours: Math.min(168, Math.max(1, v)),
                  },
                }))
              }
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>

      <SettingsCardGroup
        title="数据与目录路径 (paths)"
        description="底层存储与目录位置（修改后需重启 Hato 服务生效，请确保目标路径存在或可写）"
      >
        <SettingsRow title="SQLite 数据库 (sqlite)" description="主数据库文件路径">
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={draft.paths.sqlite}
              onChange={(v) =>
                setDraft((p) => ({ ...p, paths: { ...p.paths, sqlite: v } }))
              }
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow title="工作区目录 (workspaces_dir)" description="Worker 隔离/任务工作区根目录">
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={draft.paths.workspaces_dir}
              onChange={(v) =>
                setDraft((p) => ({ ...p, paths: { ...p.paths, workspaces_dir: v } }))
              }
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow title="提示词目录 (prompts_dir)" description="系统与角色提示词目录">
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={draft.paths.prompts_dir}
              onChange={(v) =>
                setDraft((p) => ({ ...p, paths: { ...p.paths, prompts_dir: v } }))
              }
              className="font-mono"
            />
          </div>
        </SettingsRow>
        <SettingsRow title="技能目录 (skills_dir)" description="可选自定义 Skills 根目录；留空使用默认路径">
          <div className="w-full sm:w-72">
            <ConsoleInput
              size="sm"
              value={draft.paths.skills_dir ?? ""}
              onChange={(v) =>
                setDraft((p) => {
                  const nextPaths = { ...p.paths };
                  if (v.trim() === "") delete nextPaths.skills_dir;
                  else nextPaths.skills_dir = v;
                  return { ...p, paths: nextPaths };
                })
              }
              placeholder="默认 ~/.hato/skills"
              className="font-mono"
            />
          </div>
        </SettingsRow>
      </SettingsCardGroup>
    </div>
  );
}

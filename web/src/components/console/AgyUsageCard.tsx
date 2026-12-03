import { Gauge, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AgyUsageBucket, type AgyUsageSnapshot } from "@/api";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/motion/card";

export interface AgyUsageCardProps {
  variant?: "card" | "section";
  refreshSignal?: number;
  onToast?: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
}

function formatResetTime(resetTime: string | null): string {
  if (!resetTime) return "满额";
  const d = new Date(resetTime);
  if (Number.isNaN(d.getTime())) return resetTime;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatFetchedTime(fetchedAt: string): string {
  const d = new Date(fetchedAt);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function getBucketLabel(bucket: AgyUsageBucket): string {
  if (bucket.window === "5h") return "5 小时剩余";
  if (bucket.window === "weekly") return "每周剩余";
  return bucket.name;
}

function getBarColorClass(remainingPercent: number): string {
  if (remainingPercent >= 50) return "bg-emerald-500";
  if (remainingPercent >= 20) return "bg-amber-500";
  return "bg-destructive";
}

function getPercentTextClass(remainingPercent: number): string {
  if (remainingPercent >= 50) return "text-emerald-600 dark:text-emerald-400";
  if (remainingPercent >= 20) return "text-amber-600 dark:text-amber-400";
  return "text-destructive";
}

export function AgyUsageCard({
  variant = "card",
  refreshSignal = 0,
  onToast,
}: AgyUsageCardProps) {
  const [data, setData] = useState<AgyUsageSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);

  const fetchUsage = useCallback(
    async (manualRefresh: boolean) => {
      if (manualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      try {
        const res = await api.getAgyUsage({ refresh: manualRefresh });
        if (!mountedRef.current) return;
        setData(res);
        if (manualRefresh && !res.ok && res.active) {
          onToast?.({
            title: "刷新 agy 额度失败",
            description: res.error || "未知错误",
            status: "error",
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (manualRefresh) {
          onToast?.({
            title: "刷新 agy 额度失败",
            description: msg,
            status: "error",
          });
        }
        setData((prev) =>
          prev ?? {
            ok: false,
            active: true,
            roles: [],
            command: "agy",
            fetchedAt: new Date().toISOString(),
            groups: [],
            error: msg,
          },
        );
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [onToast],
  );

  useEffect(() => {
    mountedRef.current = true;
    void fetchUsage(false);
    return () => {
      mountedRef.current = false;
    };
  }, [fetchUsage]);

  const prevSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal > 0 && refreshSignal !== prevSignalRef.current) {
      prevSignalRef.current = refreshSignal;
      void fetchUsage(true);
    }
  }, [refreshSignal, fetchUsage]);

  if (!loading && data && !data.active) {
    return null;
  }

  const roleLabels =
    data?.roles.map((r) => (r === "persona" ? "Persona" : "Worker")) ?? [];

  const body = (
    <div className="flex flex-col gap-3">
      {loading && !data ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <RefreshCw className="size-3.5 animate-spin" />
          正在查询 agy 额度…
        </div>
      ) : data && !data.ok ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs text-destructive">
          <span className="min-w-0 truncate">
            查询 Antigravity (agy) 额度失败：{data.error || "未知错误"}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2 text-xs"
            disabled={refreshing}
            onClick={() => void fetchUsage(true)}
          >
            重试
          </Button>
        </div>
      ) : data && data.groups.length === 0 ? (
        <div className="py-2 text-xs text-muted-foreground">暂无额度分组数据</div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {data?.groups.map((group) => (
            <div
              key={group.name}
              className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-muted/20 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{group.name}</span>
                {group.description && (
                  <span
                    className="max-w-[60%] truncate text-[10px] text-muted-foreground"
                    title={group.description}
                  >
                    {group.description.replace(/^Models within this group:\s*/i, "")}
                  </span>
                )}
              </div>

              <div className="flex flex-col gap-2.5">
                {group.buckets.map((bucket) => (
                  <div key={bucket.id} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-muted-foreground">{getBucketLabel(bucket)}</span>
                      <div className="flex items-baseline gap-2 tabular-nums">
                        <span className="text-[11px] text-muted-foreground/80">
                          {bucket.resetTime ? `重置 ${formatResetTime(bucket.resetTime)}` : "满额"}
                        </span>
                        <span className={`font-mono font-semibold ${getPercentTextClass(bucket.remainingPercent)}`}>
                          {bucket.remainingPercent}%
                        </span>
                      </div>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${getBarColorClass(bucket.remainingPercent)}`}
                        style={{ width: `${Math.max(0, Math.min(100, bucket.remainingPercent))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const headerActions = (
    <div className="flex items-center gap-2">
      {roleLabels.map((role) => (
        <AnimatedBadge
          key={role}
          className="border-border/70 bg-secondary text-[10px] font-medium text-secondary-foreground"
        >
          {role}
        </AnimatedBadge>
      ))}
      {data?.fetchedAt && (
        <span className="hidden text-[11px] tabular-nums text-muted-foreground sm:inline">
          {formatFetchedTime(data.fetchedAt)}
        </span>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2 text-xs"
        disabled={loading || refreshing}
        onClick={() => void fetchUsage(true)}
      >
        <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
        刷新额度
      </Button>
    </div>
  );

  if (variant === "section") {
    return (
      <div className="flex flex-col gap-2.5 px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <Gauge className="size-3.5 text-primary" />
            <span>Antigravity (agy) 额度用量</span>
          </div>
          {headerActions}
        </div>
        {body}
      </div>
    );
  }

  return (
    <Card
      variant="muted"
      className="rounded-2xl border border-border/80 bg-card/75 px-1 shadow-sm transition-colors hover:border-primary/35 hover:shadow-md"
    >
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Gauge className="size-4 text-primary" />
            Antigravity (agy) 额度用量
          </CardTitle>
          {headerActions}
        </div>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { loadHatoConfig, type HatoConfig } from "./app.js";
import type { ModelRegistry, ModelSlot, ModelsFileConfig, ResolvedModelSlot } from "./models.js";
import { reloadSecretEnv } from "./secrets.js";
import {
  mergeEnvFile,
  updateModelSlotInFile,
  updateModelSlotThinkingInFile,
  writeHatoConfig,
  writeModelsConfig,
} from "./store.js";

export interface ConfigMutationServiceDeps<TReload = unknown> {
  hatoConfigPath: string;
  modelsConfigPath?: string;
  envPath?: string;
  getFallbackConfig?: () => HatoConfig;
  getModelRegistry?: () => ModelRegistry;
  onReload: () => Promise<TReload>;
}

/**
 * Serializes all runtime configuration / model / secret mutations and reloads so upper layers
 * (`persona`, `web-console`, `slash`) never race on `hato.toml`, `models.toml`, or `.env` writes.
 */
export class ConfigMutationService<TReload = unknown> {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ConfigMutationServiceDeps<TReload>) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async writeHatoConfigAndReload(
    config: HatoConfig,
    opts?: { backup?: boolean },
  ): Promise<{ path: string; backupPath?: string; reload: TReload }> {
    return this.enqueue(async () => {
      const writeRes = writeHatoConfig(this.deps.hatoConfigPath, config, {
        backup: opts?.backup ?? true,
      });
      const reload = await this.deps.onReload();
      return { ...writeRes, reload };
    });
  }

  async patchHatoConfigAndReload(
    patcher: (base: HatoConfig) => HatoConfig,
    opts?: { backup?: boolean },
  ): Promise<{ path: string; backupPath?: string; config: HatoConfig; reload: TReload }> {
    return this.enqueue(async () => {
      const absPath = resolve(this.deps.hatoConfigPath);
      const base = existsSync(absPath)
        ? loadHatoConfig(this.deps.hatoConfigPath)
        : this.deps.getFallbackConfig
          ? this.deps.getFallbackConfig()
          : loadHatoConfig(this.deps.hatoConfigPath);
      const next = patcher(base);
      const writeRes = writeHatoConfig(this.deps.hatoConfigPath, next, {
        backup: opts?.backup ?? true,
      });
      const reload = await this.deps.onReload();
      return { ...writeRes, config: next, reload };
    });
  }

  async writeModelsConfigAndReload(
    config: ModelsFileConfig,
    opts?: { backup?: boolean },
  ): Promise<{ path: string; backupPath?: string; reload: TReload }> {
    return this.enqueue(async () => {
      const registry = this.deps.getModelRegistry?.();
      const targetPath = this.deps.modelsConfigPath ?? registry?.getConfigPath();
      if (!targetPath) {
        throw new Error("modelsConfigPath is not configured on ConfigMutationService");
      }
      const writeRes = writeModelsConfig(targetPath, config, {
        backup: opts?.backup ?? true,
        extraProviders: registry?.getExtraProviders(),
      });
      registry?.reload();
      const reload = await this.deps.onReload();
      return { ...writeRes, reload };
    });
  }

  async setModelSlotAndReload(
    slotInput: string,
    targetInput: string,
    opts?: { backup?: boolean },
  ): Promise<{ resolved: ResolvedModelSlot; path: string; backupPath?: string; reload: TReload }> {
    return this.enqueue(async () => {
      const registry = this.deps.getModelRegistry?.();
      if (!registry) {
        throw new Error("getModelRegistry is not configured on ConfigMutationService");
      }
      const updated = updateModelSlotInFile(registry, slotInput, targetInput, opts);
      const reload = await this.deps.onReload();
      return { ...updated, reload };
    });
  }

  async setModelSlotThinkingAndReload(
    slotInput: string,
    levelInput: string | null,
    opts?: { backup?: boolean },
  ): Promise<{
    result: {
      slot: ModelSlot;
      requested: ModelThinkingLevel | null;
      effective: ModelThinkingLevel;
      reasoningSupported: boolean;
    };
    path: string;
    backupPath?: string;
    reload: TReload;
  }> {
    return this.enqueue(async () => {
      const registry = this.deps.getModelRegistry?.();
      if (!registry) {
        throw new Error("getModelRegistry is not configured on ConfigMutationService");
      }
      const updated = updateModelSlotThinkingInFile(registry, slotInput, levelInput, opts);
      const reload = await this.deps.onReload();
      return { ...updated, reload };
    });
  }

  async mergeEnvAndReload(updates: Record<string, string | null | undefined>): Promise<{
    writtenKeys: string[];
    deletedKeys: string[];
    reload: TReload;
  }> {
    return this.enqueue(async () => {
      const envPath = this.deps.envPath ?? ".env";
      const merged = mergeEnvFile(envPath, updates);
      reloadSecretEnv(envPath, merged.deletedKeys);
      const reload = await this.deps.onReload();
      return { ...merged, reload };
    });
  }

  async reloadSecretsAndRuntime(deletedKeys?: string[]): Promise<TReload> {
    return this.enqueue(async () => {
      reloadSecretEnv(this.deps.envPath ?? ".env", deletedKeys);
      return this.deps.onReload();
    });
  }

  async reloadRuntime(): Promise<TReload> {
    return this.enqueue(() => this.deps.onReload());
  }

  async runExclusive<T>(task: () => Promise<T> | T): Promise<T> {
    return this.enqueue(async () => await task());
  }
}

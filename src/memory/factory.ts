import {
  resolveHindsightConfig,
  resolveMemoryEchoConfig,
  resolveMemoryProvider,
  type HatoConfig,
} from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository } from "../db/repo.js";
import { HindsightStore } from "./hindsight.js";
import { MemoryEchoStore } from "./memoryecho.js";
import { normalizeMemoryEndpointKey, type MemoryStore } from "./store.js";

export interface MemoryStoreFactoryDeps {
  getConfig: () => HatoConfig;
  proxyRouter: ScopedProxyRouter;
  repo: HatoRepository;
  initialStores?: readonly MemoryStore[];
}

interface MemoryProviderDescriptor {
  isFallbackEnabled: (config: HatoConfig) => boolean;
  getEndpointUrl: (config: HatoConfig) => string;
  createLive: (deps: MemoryStoreFactoryDeps) => MemoryStore;
  createFallback: (deps: MemoryStoreFactoryDeps, config: HatoConfig) => MemoryStore;
}

const MEMORY_PROVIDER_DESCRIPTORS: Record<string, MemoryProviderDescriptor> = {
  memoryecho: {
    isFallbackEnabled: (config) => config.memory.memoryecho?.enabled !== false,
    getEndpointUrl: (config) => resolveMemoryEchoConfig(config).baseUrl,
    createLive: (deps) =>
      new MemoryEchoStore(() => resolveMemoryEchoConfig(deps.getConfig()), deps.proxyRouter, deps.repo),
    createFallback: (deps, config) =>
      new MemoryEchoStore(
        { ...resolveMemoryEchoConfig(config), enabled: true },
        deps.proxyRouter,
        deps.repo,
      ),
  },
  hindsight: {
    isFallbackEnabled: (config) => Boolean(config.memory.hindsight?.base_url?.trim()),
    getEndpointUrl: (config) => resolveHindsightConfig(config).baseUrl,
    createLive: (deps) =>
      new HindsightStore(() => resolveHindsightConfig(deps.getConfig()), deps.proxyRouter, deps.repo),
    createFallback: (deps, config) =>
      new HindsightStore(
        { ...resolveHindsightConfig(config), enabled: true },
        deps.proxyRouter,
        deps.repo,
      ),
  },
};

function storeRegistrationKey(provider: string, endpointKey?: string | null): string {
  const normalizedEndpoint = normalizeMemoryEndpointKey(endpointKey) ?? "";
  return `${provider.trim()}\0${normalizedEndpoint}`;
}

/**
 * Owns creation, endpoint-scoped caching, reload refresh, and shutdown disposal
 * of concrete `MemoryStore` backends, insulating `MemoryCurator` and `main.ts`
 * from provider constructors and `instanceof` checks.
 */
export class MemoryStoreFactory {
  private activeStore: MemoryStore | null = null;
  private readonly registeredStores = new Map<string, MemoryStore>();
  private readonly fallbackStores = new Map<string, MemoryStore>();
  private readonly closedStores = new Set<MemoryStore>();
  private disposed = false;

  constructor(private readonly deps: MemoryStoreFactoryDeps) {
    if (deps.initialStores) {
      for (const store of deps.initialStores) {
        this.registerStore(store);
      }
    }
  }

  getActiveStore(): MemoryStore | null {
    return this.activeStore;
  }

  /**
   * Synchronize the active MemoryStore against current config.
   * Reuses and reloads an existing store only when provider & normalized endpoint match;
   * otherwise keeps the retired store cached under its original endpoint & credentials.
   */
  syncActiveStore(): MemoryStore | null {
    const config = this.deps.getConfig();
    const provider = resolveMemoryProvider(config);
    const descriptor = MEMORY_PROVIDER_DESCRIPTORS[provider];
    if (!descriptor) {
      this.activeStore = null;
      return null;
    }

    const expectedKey = normalizeMemoryEndpointKey(descriptor.getEndpointUrl(config));
    if (
      this.activeStore &&
      this.activeStore.providerName === provider &&
      normalizeMemoryEndpointKey(this.activeStore.endpointKey) === expectedKey
    ) {
      this.activeStore.onConfigReloaded?.();
      return this.activeStore;
    }

    const nextStore = descriptor.createLive(this.deps);
    this.registerStore(nextStore);
    this.activeStore = nextStore;
    return nextStore;
  }

  registerStore(store: MemoryStore): void {
    this.registeredStores.set(
      storeRegistrationKey(store.providerName, store.endpointKey),
      store,
    );
  }

  isStoreUsable(store: MemoryStore, provider: string): boolean {
    return store.providerName === provider && store.isConfigured();
  }

  resolveStoreForTarget(
    provider: string,
    expectedEndpointKey?: string | null,
    activeStoreOverride?: MemoryStore | null,
  ): MemoryStore | null {
    const normalized = provider.trim();
    if (!normalized || normalized === "none") return null;

    const currentActive = activeStoreOverride !== undefined ? activeStoreOverride : this.activeStore;
    const expectedKey = normalizeMemoryEndpointKey(expectedEndpointKey);

    if (expectedKey) {
      if (
        currentActive &&
        normalizeMemoryEndpointKey(currentActive.endpointKey) === expectedKey &&
        this.isStoreUsable(currentActive, normalized)
      ) {
        return currentActive;
      }

      const exact = this.registeredStores.get(storeRegistrationKey(normalized, expectedKey));
      if (
        exact &&
        normalizeMemoryEndpointKey(exact.endpointKey) === expectedKey &&
        this.isStoreUsable(exact, normalized)
      ) {
        return exact;
      }

      for (const store of this.registeredStores.values()) {
        if (
          normalizeMemoryEndpointKey(store.endpointKey) === expectedKey &&
          this.isStoreUsable(store, normalized)
        ) {
          return store;
        }
      }

      return this.resolveFallbackStore(normalized, expectedKey);
    }

    if (currentActive && this.isStoreUsable(currentActive, normalized)) {
      return currentActive;
    }

    for (const store of this.registeredStores.values()) {
      if (this.isStoreUsable(store, normalized)) {
        return store;
      }
    }

    return this.resolveFallbackStore(normalized, null);
  }

  private resolveFallbackStore(
    provider: string,
    expectedKey: string | null,
  ): MemoryStore | null {
    const descriptor = MEMORY_PROVIDER_DESCRIPTORS[provider];
    if (!descriptor) return null;

    const config = this.deps.getConfig();
    if (!descriptor.isFallbackEnabled(config)) return null;

    const configEndpointKey = normalizeMemoryEndpointKey(descriptor.getEndpointUrl(config));
    if (expectedKey && configEndpointKey !== expectedKey) {
      return null;
    }

    const cacheKey = storeRegistrationKey(provider, expectedKey ?? configEndpointKey);
    const cached = this.fallbackStores.get(cacheKey);
    if (cached && this.isStoreUsable(cached, provider)) {
      return this.disposed ? null : cached;
    }

    const fallback = descriptor.createFallback(this.deps, config);
    if (!fallback.isConfigured()) {
      return null;
    }
    if (this.disposed) {
      fallback.close?.();
      return null;
    }
    this.fallbackStores.set(cacheKey, fallback);
    return fallback;
  }

  collectAllStores(extra?: MemoryStore | null): Set<MemoryStore> {
    const stores = new Set<MemoryStore>();
    if (extra) stores.add(extra);
    if (this.activeStore) stores.add(this.activeStore);
    for (const store of this.registeredStores.values()) {
      stores.add(store);
    }
    for (const store of this.fallbackStores.values()) {
      stores.add(store);
    }
    return stores;
  }

  beginShutdown(extra?: MemoryStore | null): void {
    this.disposed = true;
    for (const store of this.collectAllStores(extra)) {
      try {
        store.beginShutdown?.();
      } catch {
        // Ignore store beginShutdown errors on shutdown
      }
    }
  }

  closeAll(extra?: MemoryStore | null): void {
    this.disposed = true;
    for (const store of this.collectAllStores(extra)) {
      if (this.closedStores.has(store)) continue;
      this.closedStores.add(store);
      try {
        store.close?.();
      } catch {
        // Ignore store cleanup errors on shutdown
      }
    }
  }
}

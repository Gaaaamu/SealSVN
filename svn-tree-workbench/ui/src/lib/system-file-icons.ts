import { useEffect, useMemo, useState } from "preact/hooks";
import type { TreeNode } from "../types.js";
import { systemFileIconKey } from "./file-visual.js";

const FILE_ICON_BATCH_SIZE = 128;
const MAX_CACHED_FILE_ICONS = 512;
const MAX_CONCURRENT_FILE_ICON_REQUESTS = 2;

export interface SystemFileIconApi {
  fileIcons(keys: string[]): Promise<{ icons: Record<string, string> }>;
}

function collectIconKeys(nodes: readonly TreeNode[], keys: Set<string>): void {
  for (const node of nodes) {
    const directory = node.kind === "directory";
    if (directory) {
      keys.add(systemFileIconKey(node.name, true, false));
      keys.add(systemFileIconKey(node.name, true, true));
      collectIconKeys(node.children, keys);
    } else {
      keys.add(systemFileIconKey(node.name, false));
    }
  }
}

export function collectSystemFileIconKeys(nodes: readonly TreeNode[]): string[] {
  const keys = new Set<string>();
  collectIconKeys(nodes, keys);
  return [...keys].sort();
}

export class SystemFileIconCache {
  private readonly icons = new Map<string, string>();
  private readonly activeRequestByKey = new Map<string, symbol>();
  private activeApiRequests = 0;
  private readonly apiRequestQueue: Array<() => void> = [];

  snapshot(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.icons);
  }

  private store(key: string, icon: string): void {
    this.icons.delete(key);
    this.icons.set(key, icon);
    while (this.icons.size > MAX_CACHED_FILE_ICONS) {
      const oldestKey = this.icons.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.icons.delete(oldestKey);
    }
  }

  private reserveApiRequest(): Promise<() => void> {
    if (this.activeApiRequests < MAX_CONCURRENT_FILE_ICON_REQUESTS) {
      this.activeApiRequests += 1;
      return Promise.resolve(this.createApiRequestRelease());
    }
    return new Promise<void>((resolve) => {
      this.apiRequestQueue.push(resolve);
    }).then(() => this.createApiRequestRelease());
  }

  private createApiRequestRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.apiRequestQueue.shift();
      if (next) {
        next();
        return;
      }
      this.activeApiRequests -= 1;
    };
  }

  private async loadBatch(
    api: SystemFileIconApi,
    batch: readonly string[],
    requestToken: symbol,
  ): Promise<void> {
    const release = await this.reserveApiRequest();
    try {
      const currentKeys = batch.filter((key) => this.activeRequestByKey.get(key) === requestToken);
      if (currentKeys.length === 0) return;
      let response: { icons: Record<string, string> };
      try {
        response = await api.fileIcons(currentKeys);
      } catch {
        return;
      }
      for (const key of currentKeys) {
        if (this.activeRequestByKey.get(key) !== requestToken) continue;
        if (Object.prototype.hasOwnProperty.call(response.icons, key)) {
          this.store(key, response.icons[key]!);
        } else {
          this.icons.delete(key);
        }
      }
    } finally {
      for (const key of batch) {
        if (this.activeRequestByKey.get(key) === requestToken) {
          this.activeRequestByKey.delete(key);
        }
      }
      release();
    }
  }

  async load(api: SystemFileIconApi, keys: readonly string[]): Promise<Readonly<Record<string, string>>> {
    if (keys.length === 0) return this.snapshot();
    const uniqueKeys = [...new Set(keys)];
    const requestToken = Symbol("system-file-icons-request");
    for (const key of uniqueKeys) this.activeRequestByKey.set(key, requestToken);
    const batches = Array.from(
      { length: Math.ceil(uniqueKeys.length / FILE_ICON_BATCH_SIZE) },
      (_, index) => uniqueKeys.slice(index * FILE_ICON_BATCH_SIZE, (index + 1) * FILE_ICON_BATCH_SIZE),
    );
    await Promise.all(batches.map((batch) => this.loadBatch(api, batch, requestToken)));
    return this.snapshot();
  }
}

const iconCachesByApi = new WeakMap<SystemFileIconApi, SystemFileIconCache>();

export function systemFileIconCacheForApi(api: SystemFileIconApi): SystemFileIconCache {
  let cache = iconCachesByApi.get(api);
  if (!cache) {
    cache = new SystemFileIconCache();
    iconCachesByApi.set(api, cache);
  }
  return cache;
}

export function useSystemFileIcons(api: SystemFileIconApi, nodes: readonly TreeNode[]): Readonly<Record<string, string>> {
  const keys = useMemo(() => collectSystemFileIconKeys(nodes), [nodes]);
  const signature = keys.join("\0");
  const cache = systemFileIconCacheForApi(api);
  const [state, setState] = useState<{
    cache: SystemFileIconCache;
    icons: Record<string, string>;
  }>(() => ({ cache, icons: { ...cache.snapshot() } }));

  useEffect(() => {
    setState({ cache, icons: { ...cache.snapshot() } });
    if (keys.length === 0) return;
    let active = true;
    void cache.load(api, keys)
      .then((icons) => {
        if (active) setState({ cache, icons: { ...icons } });
      });
    return () => { active = false; };
  }, [api, cache, signature]);

  return state.cache === cache ? state.icons : cache.snapshot();
}

/**
 * 反查页的 IPC 门面（M2）。
 *
 * 加载是**异步两段式**的：
 * 1. `schemes()` 拿方案列表（很轻，立即返回）；
 * 2. `buildIndex()` 让后端在后台线程建索引，前端轮询 `indexStatus()`，
 *    `ready` 之后才取 `sources()` 与查询。
 *
 * 这样打开反查页不会卡住——小鹤音形有 12 个词表、16 万条，解析约 1 秒。
 */

import { call, isTauri } from "../../ipc/client";
import { mockInvoke } from "../../ipc/mock";
import type {
  LookupIndexStatus,
  LookupQuery,
  LookupResult,
  LookupSchemeOption,
  LookupSourcesResult,
  SymbolHit,
} from "../../ipc/types";

async function backend<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    return mockInvoke<T>(cmd, args ?? {});
  }
  return call<T>(cmd, args);
}

export const lookupApi = {
  /**
   * 确保后端已注册方案列表。
   *
   * 方案是在 `env_list_schemes` 里注册进 `AppState` 的，深链到反查页时
   * 工作台并未挂载，若不先调一次，方案下拉会是空的。
   */
  ensureSchemes: async (): Promise<void> => {
    try {
      await backend("env_list_schemes", { userDir: null });
    } catch {
      // 环境未就绪时忽略：反查会退回「全部文件」
    }
  },

  /** 可选的方案（已按设置过滤） */
  schemes: (): Promise<LookupSchemeOption[]> =>
    backend<LookupSchemeOption[]>("lookup_schemes"),

  /** 索引状态（轮询用，不触发构建） */
  indexStatus: (schemaId?: string | null): Promise<LookupIndexStatus> =>
    backend<LookupIndexStatus>("lookup_index_status", { schemaId: schemaId ?? null }),

  /** 启动后台构建（幂等） */
  buildIndex: (schemaId?: string | null): Promise<LookupIndexStatus> =>
    backend<LookupIndexStatus>("lookup_build_index", { schemaId: schemaId ?? null }),

  /** 来源列表（需索引就绪） */
  sources: (schemaId?: string | null): Promise<LookupSourcesResult> =>
    backend<LookupSourcesResult>("lookup_sources", { schemaId: schemaId ?? null }),

  /** 执行反查（在指定方案的词表范围内） */
  query: (request: LookupQuery, schemaId?: string | null): Promise<LookupResult> =>
    backend<LookupResult>("lookup_query", {
      request,
      schemaId: schemaId ?? null,
    }),

  /** 重建索引（清缓存后重新后台构建） */
  rebuild: (schemaId?: string | null): Promise<LookupIndexStatus> =>
    backend<LookupIndexStatus>("lookup_rebuild", { schemaId: schemaId ?? null }),

  /** 符号查询：可传符号本身（《）或触发键（<） */
  symbol: (keyword: string, limit = 50, schemaId?: string | null): Promise<SymbolHit[]> =>
    backend<SymbolHit[]>("symbol_query", { keyword, limit, schemaId: schemaId ?? null }),
};

/** 结果行的浮层提示：把来源列表压成一行 */
export function describeSources(hit: { sources: { name: string; lineNo: number }[] }): string {
  return hit.sources.map((s) => `${s.name}:${s.lineNo}`).join("、");
}
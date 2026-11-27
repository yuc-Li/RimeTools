/**
 * 方案选择的统一策略（工作台 / 反查 / 输入法 三处共用）。
 *
 * 优先级（从高到低）：
 * 1. **上次用过的方案**（存在 localStorage，切换方案时写入）——
 *    最符合直觉：你在哪切过，下次就停在哪，不用每次再点一下；
 * 2. **设置里的默认方案**（`settings.preferredSchema`）——机器换、缓存清了也还在；
 * 3. 方案文件里标记为「当前」的（`isCurrent`）；
 * 4. Rime 当前激活的方案（`isActive`）；
 * 5. 列表第一个。
 *
 * 在设置里点「设为默认」时会一并覆盖本机记忆，保证那一刻立刻生效——
 * 否则会出现「我设了默认却还是打开另一个」的困惑。
 */

import { call, isTauri } from "../ipc/client";
import { mockInvoke } from "../ipc/mock";
import type { AppSettings } from "../ipc/types";

/** 只依赖「能用来挑默认值」的字段，工作台/反查/输入法三处的结构都能传进来 */
export interface SchemeLike {
  schemaId: string;
  isCurrent?: boolean;
  isActive?: boolean;
}

const LAST_KEY = "rimetools.scheme.last";

/** 读取本机记忆的上次方案 */
export function getLastScheme(): string | null {
  try {
    return window.localStorage.getItem(LAST_KEY);
  } catch {
    // 隐私模式等场景 localStorage 可能不可用，按「没有记忆」处理
    return null;
  }
}

/** 记住用户这次选的方案（后续所有页面都用它作为首选） */
export function rememberScheme(schemaId: string): void {
  try {
    window.localStorage.setItem(LAST_KEY, schemaId);
  } catch {
    // 存不下就算了，不影响功能
  }
}

/** 清除记忆（恢复为默认方案 / Rime 当前方案） */
export function forgetScheme(): void {
  try {
    window.localStorage.removeItem(LAST_KEY);
  } catch {
    /* 忽略 */
  }
}

// 设置里的默认方案：缓存一下，避免每个页面各查一次
let cachedPreferred: string | null | undefined;

async function fetchPreferred(): Promise<string | null> {
  if (cachedPreferred !== undefined) return cachedPreferred;
  try {
    const settings: AppSettings = isTauri()
      ? await call<AppSettings>("settings_get")
      : await mockInvoke<AppSettings>("settings_get", {});
    cachedPreferred = settings.preferredSchema ?? null;
  } catch {
    cachedPreferred = null;
  }
  return cachedPreferred;
}

/** 设置变更后让缓存失效 */
export function invalidatePreferredScheme(): void {
  cachedPreferred = undefined;
}

/**
 * 解析本次应默认选中的方案。
 *
 * 只在列表里挑，不会返回不存在的 id；返回 `null` 表示列表为空。
 */
export async function resolveInitialScheme<T extends SchemeLike>(
  list: T[],
): Promise<string | null> {
  if (list.length === 0) return null;

  const known = (id: string | null | undefined) =>
    id && list.some((s) => s.schemaId === id) ? id : null;

  const remembered = known(getLastScheme());
  if (remembered) return remembered;

  const preferred = known(await fetchPreferred());
  if (preferred) return preferred;

  return (
    list.find((s) => s.isCurrent)?.schemaId ??
    list.find((s) => s.isActive)?.schemaId ??
    list[0].schemaId
  );
}
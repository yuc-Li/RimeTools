/**
 * 反查页（M2）：只读查询当前输入法方案加载的词表与符号表。
 *
 * 加载策略（对应「点开太卡」的修复）：
 * 1. 进页先只取方案列表，立即可交互；
 * 2. 选中方案后**后台**建索引，轮询状态，期间显示进度而不是白屏；
 * 3. 就绪后才允许查询，来源列表与统计随之出现。
 *
 * 约束：全程只读，不改任何文件；索引只覆盖用户目录（系统预设不在范围内）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toAppError } from "../../ipc/client";
import type {
  LookupIndexStatus,
  LookupMode,
  LookupResult,
  LookupSchemeOption,
  LookupSourcesResult,
  SourceOrigin,
  SymbolHit,
} from "../../ipc/types";
import { describeSources, lookupApi } from "./api";
import { rememberScheme, resolveInitialScheme } from "../../lib/schemePrefs";
import "./lookup.css";

type View = "dict" | "symbol";

const ORIGIN_LABEL: Record<SourceOrigin, string> = {
  user: "用户",
  system: "系统",
};

const POLL_INTERVAL_MS = 250;

export default function Lookup() {
  const [view, setView] = useState<View>("dict");
  const [mode, setMode] = useState<LookupMode>("text");
  const [keyword, setKeyword] = useState("");
  const [exact, setExact] = useState(false);

  const [schemes, setSchemes] = useState<LookupSchemeOption[]>([]);
  const [schemaId, setSchemaId] = useState<string | null>(null);
  const [status, setStatus] = useState<LookupIndexStatus | null>(null);
  const [sources, setSources] = useState<LookupSourcesResult | null>(null);
  const [result, setResult] = useState<LookupResult | null>(null);
  const [symbols, setSymbols] = useState<SymbolHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 轮询句柄，切换方案/卸载时清掉，避免串台 */
  const pollRef = useRef<number | null>(null);

  const ready = status?.state === "ready";
  const building = status?.state === "building";
  const failed = status?.state === "failed";

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  /** 轮询直到就绪/失败 */
  const waitForIndex = useCallback(
    (id: string | null) => {
      stopPolling();
      pollRef.current = window.setInterval(async () => {
        try {
          const next = await lookupApi.indexStatus(id);
          setStatus(next);
          if (next.state === "ready" || next.state === "failed") {
            stopPolling();
          }
        } catch {
          // 状态查询失败就停止轮询，避免无限打日志
          stopPolling();
        }
      }, POLL_INTERVAL_MS);
    },
    [stopPolling],
  );

  /** 索引就绪后再取来源列表 */
  useEffect(() => {
    if (!ready) {
      if (!sources) setSources(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const list = await lookupApi.sources(schemaId);
        if (!cancelled) setSources(list);
      } catch (e) {
        if (!cancelled) setError(toAppError(e).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // 只在「就绪」状态变化时拉取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, schemaId]);

  /** 进入页面：先拿方案（轻），再后台建索引 */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await lookupApi.ensureSchemes();
      try {
        const list = await lookupApi.schemes();
        if (cancelled) return;
        setSchemes(list);
        // 上次用过的 → 设置里的默认方案 → Rime 当前方案 → 第一个
        const preferred = await resolveInitialScheme(list);
        if (cancelled) return;
        setSchemaId(preferred);
      } catch (e) {
        if (!cancelled) setError(toAppError(e).message);
      }
    })();
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [stopPolling]);

  /** 方案变化 → 启动后台构建 → 轮询 */
  useEffect(() => {
    if (schemaId === null) return;
    let cancelled = false;
    setStatus(null);
    setResult(null);
    setSymbols(null);
    setSources(null);
    void (async () => {
      try {
        const started = await lookupApi.buildIndex(schemaId);
        if (cancelled) return;
        setStatus(started);
        if (started.state === "building") {
          waitForIndex(schemaId);
        }
      } catch (e) {
        if (!cancelled) setError(toAppError(e).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schemaId]);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const rebuild = useCallback(async () => {
    if (!schemaId) return;
    setError(null);
    setResult(null);
    setSymbols(null);
    try {
      const started = await lookupApi.rebuild(schemaId);
      setStatus(started);
      if (started.state === "building") waitForIndex(schemaId);
    } catch (e) {
      setError(toAppError(e).message);
    }
  }, [schemaId, waitForIndex]);

  const runSearch = useCallback(async () => {
    const kw = keyword.trim();
    if (!kw || !ready) return;
    setBusy(true);
    setError(null);
    try {
      if (view === "dict") {
        setResult(
          await lookupApi.query(
            { mode, keyword: kw, exact, sourceIds: [], limit: 200 },
            schemaId,
          ),
        );
      } else {
        setSymbols(await lookupApi.symbol(kw, 50, schemaId));
      }
    } catch (e) {
      setError(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  }, [keyword, mode, exact, view, ready, schemaId]);

  const stats = useMemo(() => {
    if (status?.state !== "ready") return null;
    return {
      files: status.files,
      entries: status.entries,
      failed: status.failedFiles,
    };
  }, [status]);

  const scheme = schemes.find((s) => s.schemaId === schemaId) ?? null;

  return (
    <div className="lookup">
      <header className="lk-header">
        <div>
          <h1 className="lk-title">反查</h1>
          <p className="lk-sub">
            只读检索当前方案加载的词表与符号表，不改动任何文件。
            {stats ? (
              <>
                {" "}
                已加载 {stats.files} 个词表、{stats.entries.toLocaleString()} 条
                {stats.failed > 0 ? `（${stats.failed} 个解析失败）` : ""}。
              </>
            ) : null}
          </p>
        </div>
        <button
          type="button"
          className="ui-btn"
          onClick={() => void rebuild()}
          disabled={!schemaId || building}
        >
          重建索引
        </button>
      </header>

      <div className="lk-scope">
        <span className="lk-scope__label">输入法方案</span>
        <select
          className="lk-select"
          value={schemaId ?? ""}
          disabled={building}
          onChange={(e) => {
            setSchemaId(e.target.value);
            rememberScheme(e.target.value);
          }}
        >
          {schemes.map((s) => (
            <option key={s.schemaId} value={s.schemaId}>
              {s.name}（{s.schemaId}）{s.isActive ? " · 当前" : ""}
            </option>
          ))}
        </select>
        <IndexStateBadge status={status} />
        {scheme ? <span className="lk-scope__hint">{scheme.descriptor}</span> : null}
      </div>

      {building ? (
        <div className="lk-loading">
          <span className="ui-spinner" aria-hidden />
          <div>
            <p className="lk-loading__title">正在后台加载「{scheme?.name ?? "方案"}」的词表…</p>
            <p className="lk-hint">
              词表解析在后台线程进行，页面可以先操作；加载完成后即可查询。
              大方案（如小鹤音形 16 万条）约需 1 秒。
            </p>
          </div>
        </div>
      ) : null}

      {failed ? (
        <div className="ui-alert">
          索引构建失败：{status?.error ?? "未知原因"}
        </div>
      ) : null}

      <div className="lk-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === "dict"}
          className={`lk-tab ${view === "dict" ? "lk-tab--active" : ""}`}
          onClick={() => setView("dict")}
        >
          词典反查
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "symbol"}
          className={`lk-tab ${view === "symbol" ? "lk-tab--active" : ""}`}
          onClick={() => setView("symbol")}
        >
          符号打法
        </button>
      </div>

      <div className="lk-toolbar">
        <input
          className="lk-input"
          type="search"
          disabled={!ready}
          placeholder={
            !ready
              ? "词表加载中，请稍候…"
              : view === "dict"
                ? mode === "text"
                  ? "输入词，查它的编码（如 你好）"
                  : "输入编码，查对应的词（如 nihc）"
                : "输入符号或按键（如 《 或 <）"
          }
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void runSearch();
          }}
        />

        {view === "dict" ? (
          <>
            <select
              className="lk-select"
              value={mode}
              disabled={!ready}
              onChange={(e) => setMode(e.target.value as LookupMode)}
            >
              <option value="text">按词查编码</option>
              <option value="code">按编码查词</option>
            </select>
            <label className="lk-check">
              <input
                type="checkbox"
                checked={exact}
                disabled={!ready}
                onChange={(e) => setExact(e.target.checked)}
              />
              完全匹配
            </label>
          </>
        ) : null}

        <button
          type="button"
          className="ui-btn ui-btn--primary"
          onClick={() => void runSearch()}
          disabled={!ready || busy || keyword.trim().length === 0}
        >
          {busy ? "查询中…" : "查询"}
        </button>
      </div>

      {error ? <div className="ui-alert">{error}</div> : null}

      {view === "dict" ? (
        <DictResults result={result} schemaName={sources?.schemaName ?? scheme?.name ?? "当前方案"} />
      ) : (
        <SymbolResults symbols={symbols} />
      )}

      {sources && sources.sources.length > 0 ? (
        <footer className="lk-footer">
          索引来源：
          <span className="lk-sources">
            {sources.sources.slice(0, 8).map((s) => (
              <span key={s.id} className="ui-badge ui-badge--muted" title={s.id}>
                {s.name} · {s.entryCount}
              </span>
            ))}
            {sources.sources.length > 8 ? ` 等 ${sources.sources.length} 个` : ""}
          </span>
        </footer>
      ) : null}
    </div>
  );
}

function IndexStateBadge({ status }: { status: LookupIndexStatus | null }) {
  if (!status) return null;
  switch (status.state) {
    case "building":
      return <span className="ui-badge ui-badge--info">词表加载中…</span>;
    case "ready":
      return <span className="ui-badge ui-badge--ok">就绪</span>;
    case "failed":
      return <span className="ui-badge ui-badge--danger">加载失败</span>;
    default:
      return <span className="ui-badge ui-badge--muted">未加载</span>;
  }
}

function DictResults({
  result,
  schemaName,
}: {
  result: LookupResult | null;
  schemaName: string;
}) {
  if (!result) {
    return <p className="lk-hint">输入关键词后回车或点「查询」；可先在上方选择输入法方案。</p>;
  }
  if (result.hits.length === 0) {
    return (
      <p className="lk-hint">
        没有命中。「{schemaName}」的 {result.scannedSources} 个词表里没有匹配项。
        反查只覆盖该方案实际加载的用户侧词表，系统预设不在范围内。
      </p>
    );
  }
  return (
    <div className="lk-results">
      <div className="lk-count">
        命中 {result.total} 条{result.truncated ? `（仅显示前 ${result.hits.length} 条）` : ""}
      </div>
      <table className="lk-table">
        <thead>
          <tr>
            <th>词</th>
            <th>编码</th>
            <th>来源</th>
          </tr>
        </thead>
        <tbody>
          {result.hits.map((hit) => (
            <tr key={`${hit.text}\u0000${hit.code}`}>
              <td className="lk-cell-text">{hit.text}</td>
              <td>
                <code className="lk-code">{hit.code}</code>
              </td>
              <td className="lk-cell-src" title={describeSources(hit)}>
                {hit.sources.map((s, i) => (
                  <span key={`${s.id}-${s.lineNo}`} className="lk-src">
                    {i > 0 ? "、" : ""}
                    {s.name}
                    <span className="lk-src-origin">{ORIGIN_LABEL[s.origin]}</span>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SymbolResults({ symbols }: { symbols: SymbolHit[] | null }) {
  if (!symbols) {
    return <p className="lk-hint">输入符号本身（如 《）或它的按键（如 &lt;）后查询。</p>;
  }
  if (symbols.length === 0) {
    return <p className="lk-hint">符号表里没有匹配项。</p>;
  }
  return (
    <div className="lk-results">
      <div className="lk-count">命中 {symbols.length} 条</div>
      <table className="lk-table">
        <thead>
          <tr>
            <th>按键</th>
            <th>可打出的符号</th>
            <th>形态</th>
            <th>输入方式</th>
            <th>来源</th>
          </tr>
        </thead>
        <tbody>
          {symbols.map((s) => (
            <tr key={`${s.key}-${s.shape}-${s.scope}`}>
              <td>
                <code className="lk-code">{s.key}</code>
              </td>
              <td className="lk-cell-symbols">{s.symbols.join(" ")}</td>
              <td>{s.shape === "full" ? "全角" : "半角"}</td>
              <td className="lk-cell-mode">
                {s.mode === "commit" ? "直接输入即出字" : `输入 /${s.key} 后选候选`}
              </td>
              <td className="lk-cell-src">{s.scope}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
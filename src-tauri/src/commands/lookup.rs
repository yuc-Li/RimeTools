//! 只读反查命令（M2）：按**当前输入法方案**加载它的词表来查词/查码，以及查符号打法。
//!
//! 为什么要按方案：不同方案用的词表完全不同——小鹤音形是 `xhup_dicts/*`，
//! 小鹤双拼是主词典 + `custom_phrase_double.txt`。混在一起查会得到无关结果，
//! 也会把几十万条的附属码表都读进内存。
//!
//! 为什么要异步：小鹤音形有 12 个词表、16 万条，解析约 1 秒。
//! 页面打开时**不能**阻塞在这上面——先拿到方案列表与选择框，索引在后台线程构建，
//! 前端轮询 `lookup_index_status`，就绪后才允许查询。

use crate::lookup_cache::{CacheSlot, LookupCache, SharedLookupCache};
use crate::state::AppState;
use rime_core::lookup::{query, LookupQuery, LookupResult, LookupSourceSummary};
use rime_core::types::{AppError, ErrorCode, SchemeInfo};
use rime_platform::symbols::{self, SymbolHit};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupSchemeOption {
    pub schema_id: String,
    pub name: String,
    pub is_active: bool,
    pub is_double_pinyin: bool,
    pub descriptor: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupIndexStatus {
    pub schema_id: String,
    /// `idle` | `building` | `ready` | `failed`
    pub state: String,
    pub files: u32,
    pub entries: u64,
    pub failed_files: u32,
    pub error: Option<String>,
    pub user_dir: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupSourcesResult {
    pub schema_id: String,
    pub schema_name: String,
    pub sources: Vec<LookupSourceSummary>,
    pub symbol_sources: Vec<String>,
    pub failed: u32,
}

fn user_dir(state: &AppState) -> std::path::PathBuf {
    if let Some(dir) = state.settings().user_dir {
        return dir;
    }
    rime_platform::detect_frontends()
        .into_iter()
        .next()
        .map(|f| f.user_dir)
        .unwrap_or_default()
}

fn shared_dir() -> std::path::PathBuf {
    rime_platform::fcitx5_shared_dir()
}

fn resolve_scheme(state: &AppState, schema_id: Option<&str>) -> Option<SchemeInfo> {
    if let Some(id) = schema_id {
        if id == "*" {
            return None;
        }
        if let Some(s) = state.scheme(id) {
            return Some(s);
        }
    }
    state.active_scheme()
}

fn cache_key(scheme: Option<&SchemeInfo>) -> String {
    scheme
        .map(|s| s.schema_id.clone())
        .unwrap_or_else(|| "*".to_owned())
}

fn describe(s: &SchemeInfo) -> String {
    let kind = if s.is_double_pinyin {
        "双拼"
    } else {
        match s.translator_kind {
            rime_core::types::TranslatorKind::Table => "码表",
            rime_core::types::TranslatorKind::Script => "拼音",
            _ => "未知",
        }
    };
    format!("{kind} · {}", s.schema_id)
}

/// 方案列表（按设置过滤，很轻量，不构建索引）。
#[tauri::command]
pub fn lookup_schemes(state: State<'_, AppState>) -> Result<Vec<LookupSchemeOption>, AppError> {
    let schemes = state.visible_schemes();
    Ok(schemes
        .iter()
        .map(|s| LookupSchemeOption {
            schema_id: s.schema_id.clone(),
            name: s.name.clone(),
            is_active: s.is_active,
            is_double_pinyin: s.is_double_pinyin,
            descriptor: describe(s),
        })
        .collect())
}

fn status_of(state: &AppState, scheme: Option<&SchemeInfo>) -> LookupIndexStatus {
    let key = cache_key(scheme);
    let dir = user_dir(state);
    match state.lookup_slot(&key) {
        None => LookupIndexStatus {
            schema_id: key,
            state: "idle".to_owned(),
            files: 0,
            entries: 0,
            failed_files: 0,
            error: None,
            user_dir: dir.to_string_lossy().to_string(),
        },
        Some(CacheSlot::Building) => LookupIndexStatus {
            schema_id: key,
            state: "building".to_owned(),
            files: 0,
            entries: 0,
            failed_files: 0,
            error: None,
            user_dir: dir.to_string_lossy().to_string(),
        },
        Some(CacheSlot::Ready(cache)) => LookupIndexStatus {
            schema_id: key,
            state: "ready".to_owned(),
            files: cache.sources.len() as u32,
            entries: cache.entry_count(),
            failed_files: cache.failed,
            error: None,
            user_dir: dir.to_string_lossy().to_string(),
        },
        Some(CacheSlot::Failed(err)) => LookupIndexStatus {
            schema_id: key,
            state: "failed".to_owned(),
            files: 0,
            entries: 0,
            failed_files: 0,
            error: Some(err),
            user_dir: dir.to_string_lossy().to_string(),
        },
    }
}

/// 查询索引状态（前端轮询用，不触发构建）。
#[tauri::command]
pub fn lookup_index_status(
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LookupIndexStatus, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    Ok(status_of(&state, scheme.as_ref()))
}

/// 启动后台构建；幂等：已在构建或已就绪时直接返回当前状态。
#[tauri::command]
pub fn lookup_build_index(
    app: AppHandle,
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LookupIndexStatus, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    let key = cache_key(scheme.as_ref());

    if matches!(
        state.lookup_slot(&key),
        Some(CacheSlot::Building) | Some(CacheSlot::Ready(_))
    ) {
        return Ok(status_of(&state, scheme.as_ref()));
    }

    // 先在当前线程取好路径与方案，再交给后台线程
    let dir = user_dir(&state);
    if dir.as_os_str().is_empty() {
        return Err(AppError::new(
            ErrorCode::UserDirInvalid,
            "未找到 Rime 用户目录，无法建立反查索引",
        )
        .with_hint("请在「设置 → 用户目录」里手动指定"));
    }
    let shared = shared_dir();
    state.set_lookup_slot(key.clone(), CacheSlot::Building);

    let build_key = key.clone();
    let build_scheme = scheme.clone();
    std::thread::spawn(move || {
        let cache =
            SharedLookupCache::new(LookupCache::build(&dir, &shared, build_scheme.as_ref()));
        let st = app.state::<AppState>();
        st.set_lookup_slot(build_key, CacheSlot::Ready(cache));
    });

    Ok(status_of(&state, scheme.as_ref()))
}

/// 来源列表（只在索引就绪后返回；不触发构建）。
#[tauri::command]
pub fn lookup_sources(
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LookupSourcesResult, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    let key = cache_key(scheme.as_ref());
    let cache = state.ready_lookup_cache(&key).ok_or_else(|| {
        AppError::new(ErrorCode::NotFound, "反查索引尚未就绪")
            .with_hint("等待词表加载完成，或点「重建索引」重试")
    })?;

    Ok(LookupSourcesResult {
        schema_id: cache.key.clone(),
        schema_name: cache.schema_name.clone(),
        sources: cache.sources.iter().map(|s| s.summary()).collect(),
        symbol_sources: cache.symbols.sources.clone(),
        failed: cache.failed,
    })
}

/// 执行反查（需要索引已就绪）。
#[tauri::command]
pub fn lookup_query(
    request: LookupQuery,
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LookupResult, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    let cache = state
        .ready_lookup_cache(&cache_key(scheme.as_ref()))
        .ok_or_else(|| {
            AppError::new(ErrorCode::NotFound, "反查索引尚未就绪")
                .with_hint("等待词表加载完成后再查询")
        })?;
    Ok(query(&cache.sources, &request))
}

/// 重建：清掉缓存后重新启动后台构建。
#[tauri::command]
pub fn lookup_rebuild(
    app: AppHandle,
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LookupIndexStatus, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    state.clear_lookup_cache();
    lookup_build_index(app, schema_id, state).map_err(|e| {
        // 清空后失败也要能反映出来
        let _ = scheme;
        e
    })
}

/// 符号查询：可传符号本身或触发键；按方案取对应的 punctuator（需要索引就绪）。
#[tauri::command]
pub fn symbol_query(
    keyword: String,
    limit: Option<u32>,
    schema_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<SymbolHit>, AppError> {
    let scheme = resolve_scheme(&state, schema_id.as_deref());
    let cache = state
        .ready_lookup_cache(&cache_key(scheme.as_ref()))
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "反查索引尚未就绪"))?;
    if cache.symbols.entries.is_empty() {
        return Err(AppError::new(
            ErrorCode::NotFound,
            "没有找到符号表（检查系统 symbols.yaml 是否存在）",
        ));
    }
    Ok(symbols::search(
        &cache.symbols,
        &keyword,
        limit.unwrap_or(50) as usize,
    ))
}

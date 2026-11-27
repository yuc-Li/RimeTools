//! 设置命令（PRD FR-8）。
//!
//! M1 阶段：内存态 + 默认值。持久化（tauri-plugin-store）在 T1.9 接入。

use crate::state::AppState;
use rime_core::types::{AppError, AppSettings};
use tauri::State;

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Result<AppSettings, AppError> {
    Ok(state.settings())
}

#[tauri::command]
pub fn settings_update(
    patch: serde_json::Value,
    state: State<'_, AppState>,
) -> Result<AppSettings, AppError> {
    let updated = state.update_settings(|s| apply_patch(s, &patch));
    Ok(updated)
}

/// 在文件管理器中打开某个目录（契约 `docs/ipc.md` §3.7 `settings_open_dir`）。
///
/// `which` 取值：`user`（Rime 用户目录）、`backup`（备份目录）、`log`（日志目录）、
/// 或直接传绝对路径。
#[tauri::command]
pub fn settings_open_dir(
    which: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, AppError> {
    use tauri_plugin_opener::OpenerExt;

    let settings = state.settings();
    let dir = match which.as_str() {
        "user" => settings.user_dir.or_else(|| {
            rime_platform::detect_frontends()
                .into_iter()
                .next()
                .map(|f| f.user_dir)
        }),
        "backup" => Some(state.backup_dir()),
        "log" => {
            crate::settings_file::settings_path().and_then(|p| p.parent().map(|d| d.to_path_buf()))
        }
        other => Some(std::path::PathBuf::from(other)),
    }
    .ok_or_else(|| {
        AppError::new(
            rime_core::types::ErrorCode::NotFound,
            format!("无法确定要打开的目录：{which}"),
        )
    })?;

    if !dir.exists() {
        // 备份目录可能在首次备份前不存在，顺手建出来比报错更友好
        if std::fs::create_dir_all(&dir).is_err() {
            return Err(AppError::new(
                rime_core::types::ErrorCode::NotFound,
                format!("目录不存在：{}", dir.display()),
            ));
        }
    }

    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| {
            AppError::new(rime_core::types::ErrorCode::Internal, "打开目录失败")
                .with_detail(e.to_string())
        })?;
    Ok(serde_json::json!({ "ok": true, "path": dir.to_string_lossy() }))
}

#[tauri::command]
pub fn settings_reset(state: State<'_, AppState>) -> Result<AppSettings, AppError> {
    Ok(state.update_settings(|s| *s = AppSettings::default()))
}

/// 把部分更新的 `patch` 应用到设置上。
///
/// 只覆盖显式给出的字段：前端只传变动的项，未出现的字段必须保持原值，
/// 否则一次主题切换就会把备份策略重置成默认值。
///
/// 单独抽出来是为了可测试：命令本身依赖 Tauri 的 `State`，没法直接单测。
pub(crate) fn apply_patch(settings: &mut rime_core::types::AppSettings, patch: &serde_json::Value) {
    if let Some(v) = patch.get("userDir") {
        settings.user_dir = v.as_str().map(std::path::PathBuf::from);
    }
    if let Some(v) = patch.get("autoDeployAfterSave").and_then(|v| v.as_bool()) {
        settings.auto_deploy_after_save = v;
    }
    if let Some(v) = patch.get("theme").and_then(|v| v.as_str()) {
        settings.theme = match v {
            "light" => rime_core::types::Theme::Light,
            "dark" => rime_core::types::Theme::Dark,
            _ => rime_core::types::Theme::System,
        };
    }
    if let Some(v) = patch.get("language").and_then(|v| v.as_str()) {
        settings.language = v.to_owned();
    }
    // 默认方案：`null` 表示跟随 Rime 当前方案
    if let Some(v) = patch.get("preferredSchema") {
        settings.preferred_schema = v.as_str().map(str::to_owned);
    }
    // 「启用的方案」：空数组表示不限制（全部显示）
    if let Some(v) = patch.get("enabledSchemas") {
        if let Some(list) = v.as_array() {
            settings.enabled_schemas = list
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect();
        }
    }
    if let Some(b) = patch.get("backup") {
        if let Some(v) = b.get("enabled").and_then(|v| v.as_bool()) {
            settings.backup.enabled = v;
        }
        if let Some(v) = b.get("dir") {
            settings.backup.dir = v.as_str().map(std::path::PathBuf::from);
        }
        if let Some(v) = b.get("keepCount").and_then(|v| v.as_u64()) {
            settings.backup.keep_count = v as u32;
        }
        if let Some(v) = b.get("scheduledEnabled").and_then(|v| v.as_bool()) {
            settings.backup.scheduled_enabled = v;
        }
        if let Some(v) = b.get("scheduledIntervalHours").and_then(|v| v.as_u64()) {
            settings.backup.scheduled_interval_hours = v as u32;
        }
    }
}

#[cfg(test)]
mod patch_tests {
    use super::*;
    use rime_core::types::{AppSettings, Theme};

    fn json(value: serde_json::Value) -> serde_json::Value {
        value
    }

    #[test]
    fn enabled_schemas_is_applied() {
        let mut settings = AppSettings::default();
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "enabledSchemas": ["xhup", "double_pinyin_flypy"] })),
        );
        assert_eq!(
            settings.enabled_schemas,
            vec!["xhup", "double_pinyin_flypy"]
        );
    }

    #[test]
    fn empty_enabled_schemas_means_show_all() {
        let mut settings = AppSettings {
            enabled_schemas: vec!["xhup".to_owned()],
            ..Default::default()
        };
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "enabledSchemas": [] })),
        );
        assert!(settings.enabled_schemas.is_empty(), "空数组应清空限制");
    }

    #[test]
    fn missing_enabled_schemas_keeps_current_value() {
        let mut settings = AppSettings {
            enabled_schemas: vec!["xhup".to_owned()],
            ..Default::default()
        };
        apply_patch(&mut settings, &json(serde_json::json!({ "theme": "dark" })));
        assert_eq!(
            settings.enabled_schemas,
            vec!["xhup"],
            "只改主题时不能把方案范围重置掉"
        );
        assert_eq!(settings.theme, Theme::Dark);
    }

    #[test]
    fn preferred_schema_can_be_set_and_cleared() {
        let mut settings = AppSettings::default();
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "preferredSchema": "xhup" })),
        );
        assert_eq!(settings.preferred_schema.as_deref(), Some("xhup"));

        // 传 null = 清掉默认，回到跟随 Rime 当前方案
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "preferredSchema": null })),
        );
        assert_eq!(settings.preferred_schema, None);
    }

    #[test]
    fn missing_preferred_schema_keeps_value() {
        let mut settings = AppSettings {
            preferred_schema: Some("xhup".to_owned()),
            ..Default::default()
        };
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "theme": "light" })),
        );
        assert_eq!(settings.preferred_schema.as_deref(), Some("xhup"));
    }

    #[test]
    fn non_string_entries_are_ignored() {
        let mut settings = AppSettings::default();
        apply_patch(
            &mut settings,
            &json(serde_json::json!({ "enabledSchemas": ["xhup", 42, null] })),
        );
        assert_eq!(settings.enabled_schemas, vec!["xhup"]);
    }
}

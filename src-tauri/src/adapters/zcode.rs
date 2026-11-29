//! ZCode (Z.ai) adapter.
//!
//! ZCode maintains a read-only SQLite database under `~/.zcode/cli/db/db.sqlite`.
//! We only read it (WAL-safe read-only connection) to discover sessions, the
//! authoritative runtime presence, model/tool usage, and todo lists. No hooks
//! are required for monitoring; approval flows are a later integration.

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::*;
use crate::util;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MAX_SESSIONS: usize = 6;
const RECENT_DAYS: i64 = 3;
/// 每个父会话最多展示多少个子代理会话，避免一个父 Agent 拉起几十个子会话时刷屏。
const MAX_SUBAGENT_CHILDREN_PER_PARENT: usize = 6;
/// 子代理会话只有“有运行态记录”或最近这么多分钟内有更新时才展示。
const SUBAGENT_RECENT_MINUTES: i64 = 30;

pub struct ZCodeAdapter {
    quota_cache: Option<(Instant, Vec<QuotaWindow>)>,
    quota_attempt: Option<Instant>,
}

impl ZCodeAdapter {
    pub fn new() -> Self {
        Self {
            quota_cache: None,
            quota_attempt: None,
        }
    }

    fn root(ctx: &ScanContext) -> PathBuf {
        if let Ok(value) = std::env::var("ZCODE_HOME") {
            if !value.trim().is_empty() {
                return PathBuf::from(value);
            }
        }
        ctx.home.join(".zcode")
    }

    /// ZCode writes plan balances into its rotating main log. Parse the latest
    /// structured `billing/balance` line; cache it to avoid re-reading the log
    /// every scan. This is an account-level quota, applied to root sessions.
    fn account_quota(&mut self, root: &Path) -> Option<Vec<QuotaWindow>> {
        if let Some((fetched, quota)) = &self.quota_cache {
            if fetched.elapsed() < Duration::from_secs(60) {
                return Some(quota.clone());
            }
        }
        if self
            .quota_attempt
            .map(|attempt| attempt.elapsed() < Duration::from_secs(30))
            .unwrap_or(false)
        {
            return self.quota_cache.as_ref().map(|(_, quota)| quota.clone());
        }
        self.quota_attempt = Some(Instant::now());
        let quotas = read_log_quota(root).unwrap_or_default();
        self.quota_cache = Some((Instant::now(), quotas.clone()));
        if quotas.is_empty() {
            None
        } else {
            Some(quotas)
        }
    }
}

impl Adapter for ZCodeAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Zcode
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let root = Self::root(ctx);
        let db_path = root.join("cli/db/db.sqlite");
        if !db_path.is_file() {
            return AdapterOutput::not_installed(
                "未检测到 ZCode CLI 数据库；安装并至少运行一次 ZCode 后会自动接入",
            );
        }
        match scan_db(&db_path, ctx.now) {
            Ok(mut output) => {
                if output.agents.iter().any(|agent| !agent.is_subagent) {
                    if let Some(quota) = self.account_quota(&root) {
                        for agent in output.agents.iter_mut().filter(|agent| !agent.is_subagent) {
                            agent
                                .quota
                                .retain(|item| !item.id.starts_with("zcode-plan-"));
                            agent.quota.extend(quota.clone());
                        }
                    }
                }
                output.note = Some(
                    "只读 SQLite · 余额来自 ZCode 本地日志；安装 hooks 后可支持审批".to_string(),
                );
                output
            }
            Err(error) => {
                AdapterOutput::not_installed(format!("无法只读打开 ZCode 数据库：{error}"))
            }
        }
    }
}

type AdapterResult = Result<AdapterOutput, String>;

/// `session` 表里与监控相关、且可能随版本迁移缺失的列/表是否存在。
/// 全部按“存在才读”处理，旧 schema 只降级、不报错。
#[derive(Clone, Copy)]
struct Schema {
    has_presence: bool,
    has_model_usage: bool,
    has_turn_usage: bool,
    has_tool_usage: bool,
    has_todo: bool,
    has_task_type: bool,
    has_parent_id: bool,
    has_last_outcome: bool,
    has_time_deleted: bool,
    has_title_source: bool,
}

/// 一行会话的原始字段；主会话与子代理会话共用同一套后续读取逻辑。
#[derive(Debug, Clone, Default)]
struct SessionRow {
    id: String,
    title: String,
    title_source: String,
    directory: String,
    created_ms: i64,
    updated_ms: i64,
    last_outcome: String,
    parent_id: Option<String>,
    is_subagent: bool,
}

/// 读取主会话：最近 3 天内更新、且不是 subagent_child；按最近更新时间倒序取上限。
fn read_main_sessions(
    conn: &Connection,
    now: DateTime<Utc>,
    schema: Schema,
) -> Result<Vec<SessionRow>, String> {
    let since_ms = now.timestamp_millis() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    let mut columns: Vec<&'static str> = vec![
        "id",
        "COALESCE(title,'')",
        "COALESCE(directory,'')",
        "time_created",
        "time_updated",
    ];
    let last_outcome_index = if schema.has_last_outcome {
        columns.push("COALESCE(last_outcome,'')");
        Some(columns.len() - 1)
    } else {
        None
    };
    let title_source_index = if schema.has_title_source {
        columns.push("COALESCE(title_source,'')");
        Some(columns.len() - 1)
    } else {
        None
    };
    let mut filters: Vec<&'static str> = Vec::new();
    if schema.has_time_deleted {
        filters.push("COALESCE(time_deleted,0)=0");
    }
    filters.push("time_updated >= ?1");
    if schema.has_task_type {
        filters.push("COALESCE(task_type,'interactive') != 'subagent_child'");
    }
    let sql = format!(
        "SELECT {} FROM session WHERE {} ORDER BY time_updated DESC LIMIT {}",
        columns.join(", "),
        filters.join(" AND "),
        MAX_SESSIONS
    );
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(rusqlite::params![since_ms], |row| {
            Ok(SessionRow {
                id: row.get(0)?,
                title: row.get(1)?,
                title_source: title_source_index
                    .map(|index| row.get::<_, String>(index).unwrap_or_default())
                    .unwrap_or_default(),
                directory: row.get(2)?,
                created_ms: row.get::<_, i64>(3).unwrap_or(0),
                updated_ms: row.get::<_, i64>(4).unwrap_or(0),
                last_outcome: last_outcome_index
                    .map(|index| row.get::<_, String>(index).unwrap_or_default())
                    .unwrap_or_default(),
                parent_id: None,
                is_subagent: false,
            })
        })
        .map_err(|error| error.to_string())?;
    let mut sessions = Vec::new();
    for row in rows.flatten() {
        if row.id.trim().is_empty() {
            continue;
        }
        sessions.push(row);
    }
    Ok(sessions)
}

/// 读取可监控的子代理会话：`task_type='subagent_child'` 且带 `parent_id`，
/// 并且“有运行态记录（session_runtime_presence）”或“最近 30 分钟内有更新”。
/// 这保证了子代理只在活跃/刚结束时可被看到，不会把历史子会话全部拉进来。
fn read_subagent_sessions(
    conn: &Connection,
    now: DateTime<Utc>,
    schema: Schema,
) -> Result<Vec<SessionRow>, String> {
    if !schema.has_task_type || !schema.has_parent_id {
        return Ok(Vec::new());
    }
    let recent_cutoff_ms = now.timestamp_millis() - SUBAGENT_RECENT_MINUTES * 60_000;
    let mut columns: Vec<&'static str> = vec![
        "id",
        "COALESCE(title,'')",
        "COALESCE(directory,'')",
        "time_created",
        "time_updated",
        "COALESCE(parent_id,'')",
    ];
    let last_outcome_index = if schema.has_last_outcome {
        columns.push("COALESCE(last_outcome,'')");
        Some(columns.len() - 1)
    } else {
        None
    };
    let title_source_index = if schema.has_title_source {
        columns.push("COALESCE(title_source,'')");
        Some(columns.len() - 1)
    } else {
        None
    };
    let mut filters: Vec<&'static str> = Vec::new();
    if schema.has_time_deleted {
        filters.push("COALESCE(time_deleted,0)=0");
    }
    filters.push("COALESCE(task_type,'interactive') = 'subagent_child'");
    filters.push("COALESCE(parent_id,'') != ''");
    let activity_filter = if schema.has_presence {
        "(time_updated >= ?1 OR EXISTS (SELECT 1 FROM session_runtime_presence p WHERE p.session_id = session.id))"
    } else {
        "time_updated >= ?1"
    };
    let sql = format!(
        "SELECT {} FROM session WHERE {} AND {} ORDER BY time_updated DESC",
        columns.join(", "),
        filters.join(" AND "),
        activity_filter
    );
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(rusqlite::params![recent_cutoff_ms], |row| {
            // 子会话查询的列顺序固定：0..=5 依次是 id/title/directory/created/updated/parent_id。
            let parent_id = row.get::<_, String>(5).unwrap_or_default();
            Ok(SessionRow {
                id: row.get(0)?,
                title: row.get(1)?,
                title_source: title_source_index
                    .map(|index| row.get::<_, String>(index).unwrap_or_default())
                    .unwrap_or_default(),
                directory: row.get(2)?,
                created_ms: row.get::<_, i64>(3).unwrap_or(0),
                updated_ms: row.get::<_, i64>(4).unwrap_or(0),
                last_outcome: last_outcome_index
                    .map(|index| row.get::<_, String>(index).unwrap_or_default())
                    .unwrap_or_default(),
                parent_id: Some(parent_id).filter(|value| !value.trim().is_empty()),
                is_subagent: true,
            })
        })
        .map_err(|error| error.to_string())?;
    let mut sessions = Vec::new();
    for row in rows.flatten() {
        if row.id.trim().is_empty() || row.parent_id.is_none() {
            continue;
        }
        sessions.push(row);
    }
    Ok(sessions)
}

/// ZCode stores the first 60 chars of the prompt in `session.title` for
/// `subagent_child` sessions. Read the original first text part so the widget
/// can show the task name (usually quoted with 「」) instead of a clipped prompt.
fn read_first_prompt_text(conn: &Connection, session_id: &str) -> Option<String> {
    conn.query_row(
        "SELECT COALESCE(substr(json_extract(data, '$.text'), 1, 400), '')
         FROM part
         WHERE session_id = ?1
           AND json_valid(data)
           AND json_extract(data, '$.type') = 'text'
           AND COALESCE(json_extract(data, '$.synthetic'), 0) = 0
         ORDER BY sequence ASC
         LIMIT 1",
        rusqlite::params![session_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .filter(|text| !text.trim().is_empty())
}

fn extract_subagent_title(prompt: &str) -> Option<String> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return None;
    }

    // Coordinator prompts put the actual task title in corner brackets:
    // "...独立完成「包 B｜前端：...」..." or "任务：「逻辑编辑器一期」...".
    for marker in ["独立完成", "任务", "Task", "Goal", "GOAL"] {
        for (index, _) in prompt.match_indices(marker) {
            if let Some(title) = bracket_title(&prompt[index..]) {
                return Some(title);
            }
        }
    }
    if let Some(title) = bracket_title(prompt) {
        return Some(title);
    }

    // English investigation prompts have no bracketed title; use the first
    // line and let truncation keep the widget row readable.
    let first_line = prompt.lines().find(|line| !line.trim().is_empty())?;
    let title = util::one_line(first_line);
    let title = title.trim_end_matches(['。', '.', '：', ':']).trim();
    if title.is_empty() {
        None
    } else {
        Some(util::truncate_chars(title, 72))
    }
}

fn bracket_title(text: &str) -> Option<String> {
    let start = text.find('「')?;
    let rest = &text[start + '「'.len_utf8()..];
    let mut depth = 0_usize;
    let mut end = None;
    for (index, character) in rest.char_indices() {
        match character {
            '「' => depth += 1,
            '」' if depth == 0 => {
                end = Some(index);
                break;
            }
            '」' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    let title = util::one_line(rest[..end?].trim());
    if title.is_empty() {
        None
    } else {
        Some(util::truncate_chars(&title, 72))
    }
}

fn fallback_subagent_title(title: &str, project: &str) -> String {
    let clean = title.trim().trim_end_matches(['.', '…']).trim();
    if clean.is_empty() {
        format!("ZCode · {project}")
    } else {
        util::truncate_chars(clean, 72)
    }
}

fn scan_db(db_path: &Path, now: DateTime<Utc>) -> AdapterResult {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| error.to_string())?;
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    let _ = conn.busy_timeout(std::time::Duration::from_millis(250));

    if !table_exists(&conn, "session")? {
        return Ok(AdapterOutput::new(IntegrationStatus::NeedsSetup)
            .note("ZCode 数据库存在但 schema 尚未就绪"));
    }

    let schema = Schema {
        has_presence: table_exists(&conn, "session_runtime_presence")?,
        has_model_usage: table_exists(&conn, "model_usage")?,
        has_turn_usage: table_exists(&conn, "turn_usage")?,
        has_tool_usage: table_exists(&conn, "tool_usage")?,
        has_todo: table_exists(&conn, "todo")?,
        has_task_type: table_has_column(&conn, "session", "task_type")?,
        has_parent_id: table_has_column(&conn, "session", "parent_id")?,
        has_last_outcome: table_has_column(&conn, "session", "last_outcome")?,
        has_time_deleted: table_has_column(&conn, "session", "time_deleted")?,
        has_title_source: table_has_column(&conn, "session", "title_source")?,
    };

    // 主会话优先：沿用原有“最近 3 天 + 数量上限”的查询。
    let mut session_rows = read_main_sessions(&conn, now, schema)?;
    // 额外把“仍在运行或最近活跃”的子代理会话并入结果；每个父会话最多 6 个。
    let mut children_per_parent: HashMap<String, usize> = HashMap::new();
    for child in read_subagent_sessions(&conn, now, schema)? {
        let parent_key = child.parent_id.clone().unwrap_or_default();
        let count = children_per_parent.entry(parent_key).or_insert(0);
        if *count >= MAX_SUBAGENT_CHILDREN_PER_PARENT {
            continue;
        }
        *count += 1;
        session_rows.push(child);
    }

    let Schema {
        has_presence,
        has_model_usage,
        has_turn_usage,
        has_tool_usage,
        has_todo,
        ..
    } = schema;

    let mut agents = Vec::new();
    for row in session_rows {
        let SessionRow {
            id: session_id,
            title,
            title_source,
            directory,
            created_ms,
            updated_ms,
            last_outcome,
            parent_id,
            is_subagent,
        } = row;
        if session_id.trim().is_empty() {
            continue;
        }
        let presence_pid: Option<i64> = if has_presence {
            conn.query_row(
                "SELECT process_id FROM session_runtime_presence WHERE session_id=?1 LIMIT 1",
                rusqlite::params![session_id],
                |row| row.get(0),
            )
            .optional()
            .unwrap_or(None)
        } else {
            None
        };
        let presence = presence_pid.map(|pid| pid > 0 && util::process_alive(pid as u32));
        let presence_alive = presence.unwrap_or(false);

        let model_row: Option<(String, String, String, i64, i64, i64, i64, i64, Option<i64>)> =
            if has_model_usage {
                conn.query_row(
                    "SELECT COALESCE(model_id,''), COALESCE(provider_id,''), COALESCE(status,''), COALESCE(input_tokens,0), COALESCE(output_tokens,0), COALESCE(cache_read_input_tokens,0), COALESCE(cache_creation_input_tokens,0), COALESCE(started_at,0), completed_at
                     FROM model_usage WHERE session_id=?1 ORDER BY started_at DESC LIMIT 1",
                    rusqlite::params![session_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                            row.get(7)?,
                            row.get(8)?,
                        ))
                    },
                )
                .optional()
                .unwrap_or(None)
            } else {
                None
            };

        let turn_row: Option<(
            String,
            i64,
            i64,
            i64,
            i64,
            i64,
            i64,
            i64,
            Option<i64>,
            Option<String>,
            Option<String>,
        )> = if has_turn_usage {
            conn.query_row(
                    "SELECT COALESCE(status,''), COALESCE(input_tokens,0), COALESCE(output_tokens,0), COALESCE(cache_read_input_tokens,0), COALESCE(cache_creation_input_tokens,0), COALESCE(started_at,0), COALESCE(completed_at,0), COALESCE(computed_total_tokens,0), completed_at, error_type, error_code
                     FROM turn_usage WHERE session_id=?1 ORDER BY started_at DESC LIMIT 1",
                    rusqlite::params![session_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                            row.get(7)?,
                            row.get(8)?,
                            row.get(9)?,
                            row.get(10)?,
                        ))
                    },
                )
                .optional()
                .unwrap_or(None)
        } else {
            None
        };

        let latest_tool: Option<(String, String, String, i64, Option<String>)> = if has_tool_usage {
            conn.query_row(
                "SELECT COALESCE(tool_name,''), COALESCE(status,''), COALESCE(approval_status,''), COALESCE(started_at,0), error_message
                 FROM tool_usage WHERE session_id=?1 ORDER BY started_at DESC LIMIT 1",
                rusqlite::params![session_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()
            .unwrap_or(None)
        } else {
            None
        };

        let tool_calls: i64 = if has_tool_usage {
            conn.query_row(
                "SELECT COUNT(*) FROM tool_usage WHERE session_id=?1",
                rusqlite::params![session_id],
                |row| row.get(0),
            )
            .unwrap_or(0)
        } else {
            0
        };

        let todos = if has_todo {
            let mut todo_stmt = conn
                .prepare("SELECT content, status, position FROM todo WHERE session_id=?1 ORDER BY position ASC")
                .map_err(|error| error.to_string())?;
            let mapped = todo_stmt
                .query_map(rusqlite::params![session_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2).unwrap_or(0),
                    ))
                })
                .map_err(|error| error.to_string())?;
            mapped
                .flatten()
                .enumerate()
                .filter_map(|(index, (content, status, _))| {
                    let content = content.trim().to_string();
                    if content.is_empty() {
                        return None;
                    }
                    let status = match status.as_str() {
                        "completed" => TodoStatus::Completed,
                        "in_progress" | "active" => TodoStatus::InProgress,
                        _ => TodoStatus::Pending,
                    };
                    Some(Todo {
                        id: format!("todo-{index}"),
                        text: util::truncate_chars(&content, 180),
                        status,
                    })
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };

        let latest_tool_name = latest_tool.as_ref().map(|tool| tool.0.clone());
        let tool_running = latest_tool
            .as_ref()
            .map(|tool| matches!(tool.1.as_str(), "running" | "pending" | "started"))
            .unwrap_or(false);
        let tool_approval = latest_tool
            .as_ref()
            .map(|tool| {
                matches!(
                    tool.2.as_str(),
                    "pending" | "asked" | "requested" | "waiting"
                )
            })
            .unwrap_or(false);
        let model_running = model_row
            .as_ref()
            .map(|model| {
                model.2.eq_ignore_ascii_case("running")
                    || model.2.eq_ignore_ascii_case("in_progress")
            })
            .unwrap_or(false);
        let turn_open = turn_row
            .as_ref()
            .map(|turn| turn.8.is_none() && presence_alive)
            .unwrap_or(false);
        let turn_error = turn_row
            .as_ref()
            .map(|turn| {
                turn.0.eq_ignore_ascii_case("error") || turn.0.eq_ignore_ascii_case("failed")
            })
            .unwrap_or(false);
        let outcome_error = last_outcome.eq_ignore_ascii_case("error");
        let error_text = turn_row
            .as_ref()
            .and_then(|turn| {
                let error_type = turn.9.clone().unwrap_or_default();
                let error_code = turn.10.clone().unwrap_or_default();
                if error_type.is_empty() && error_code.is_empty() {
                    None
                } else {
                    Some(format!("{error_type} {error_code}").trim().to_string())
                }
            })
            .or_else(|| {
                latest_tool
                    .as_ref()
                    .and_then(|tool| tool.4.clone())
                    .filter(|value| !value.trim().is_empty())
            });

        // ZCode does not write session_runtime_presence for subagent_child
        // sessions. An unfinished child that is still being updated is running;
        // infer it from the durable row so a live child stays visible after the
        // parent turn has already ended.
        let inferred_child_active = inferred_subagent_active(
            is_subagent,
            presence_alive,
            &last_outcome,
            updated_ms,
            now.timestamp_millis(),
        );
        let status = if tool_approval {
            AgentStatus::Approval
        } else if (tool_running || model_running) && (presence_alive || is_subagent) {
            AgentStatus::Working
        } else if turn_open {
            AgentStatus::Working
        } else if inferred_child_active {
            AgentStatus::Working
        } else if (turn_error || outcome_error) && presence_alive {
            AgentStatus::Error
        } else if presence_alive {
            AgentStatus::Idle
        } else {
            AgentStatus::Idle
        };

        let activity = if status == AgentStatus::Approval {
            format!(
                "等待审批：{}",
                latest_tool_name
                    .clone()
                    .unwrap_or_else(|| "工具调用".to_string())
            )
        } else if status == AgentStatus::Working {
            if tool_running {
                format!(
                    "正在执行 {}",
                    latest_tool_name
                        .clone()
                        .unwrap_or_else(|| "工具".to_string())
                )
            } else if inferred_child_active {
                "子智能体执行中".to_string()
            } else {
                "模型生成中".to_string()
            }
        } else if status == AgentStatus::Error {
            error_text
                .clone()
                .map(|error| format!("上一轮失败：{error}"))
                .unwrap_or_else(|| "上一轮执行失败".to_string())
        } else if presence_alive {
            "空闲，等待下一条指令".to_string()
        } else {
            "会话已结束".to_string()
        };

        let (model_id, provider_id, _, input_tokens, output_tokens, cache_read, cache_write, _, _) =
            model_row.clone().unwrap_or_default();
        let model = if model_id.is_empty() {
            "GLM".to_string()
        } else if provider_id.is_empty() {
            model_id
        } else {
            format!("{model_id} · {provider_id}")
        };
        let (turn_input, turn_output, turn_cache) = turn_row
            .as_ref()
            .map(|turn| (turn.1, turn.2, turn.3 + turn.4))
            .unwrap_or((input_tokens, output_tokens, cache_read + cache_write));
        let project_path = directory;
        let project = util::project_name(&project_path);
        let is_prompt_title =
            is_subagent && (title_source.trim().is_empty() || title_source == "first_input");
        let display_title = if title.trim().is_empty() {
            format!("ZCode · {project}")
        } else if is_prompt_title {
            read_first_prompt_text(&conn, &session_id)
                .and_then(|prompt| extract_subagent_title(&prompt))
                .unwrap_or_else(|| fallback_subagent_title(&title, &project))
        } else {
            util::truncate_chars(&title, 80)
        };
        let updated_at = if turn_row.as_ref().map(|turn| turn.6 > 0).unwrap_or(false) {
            util::iso_from_millis(turn_row.as_ref().map(|turn| turn.6).unwrap_or(updated_ms))
        } else if updated_ms > 0 {
            util::iso_from_millis(updated_ms)
        } else {
            util::iso_now()
        };

        let mut agent = Agent {
            id: util::agent_id(ProviderId::Zcode, &session_id),
            provider: ProviderId::Zcode,
            session_id: session_id.clone(),
            name: display_title,
            status,
            activity: util::truncate_chars(&activity, 140),
            project,
            project_path,
            model,
            started_at: util::iso_from_millis(created_ms),
            updated_at,
            tokens: TokenUsage::new(
                turn_input.max(0) as u64,
                turn_output.max(0) as u64,
                turn_cache.max(0) as u64,
            ),
            context: ContextUsage::default(),
            cost_usd: None,
            quota: Vec::new(),
            todos,
            progress_pct: 0,
            tool_calls: tool_calls.max(0) as u32,
            last_tool: latest_tool_name,
            last_result: None,
            pid: presence_pid.and_then(|pid| if pid > 0 { Some(pid as u32) } else { None }),
            source: if presence_alive || inferred_child_active {
                AgentSource::Live
            } else {
                AgentSource::History
            },
            capabilities: AgentCapabilities {
                stop: false,
                approve: false,
                open_folder: true,
                resume: false,
                message: false,
                focus: false,
            },
            muted: false,
            error: error_text.map(|value| util::truncate_chars(&value, 500)),
            transcript_path: Some(
                PathBuf::from("~/.zcode/cli/rollout")
                    .join(format!("model-io-{session_id}.jsonl"))
                    .to_string_lossy()
                    .to_string(),
            ),
            resume_command: Some(format!("zcode --resume {session_id}")),
            parent_id,
            is_subagent,
        };
        agent.progress_pct = Agent::progress_from_todos(&agent.todos);
        agent.normalize();
        agents.push(agent);
    }

    Ok(AdapterOutput {
        agents,
        status: IntegrationStatus::NeedsSetup,
        note: Some("只读 SQLite · 运行态来自 runtime presence + 子代理最近活动".to_string()),
    })
}

fn inferred_subagent_active(
    is_subagent: bool,
    presence_alive: bool,
    last_outcome: &str,
    updated_ms: i64,
    now_ms: i64,
) -> bool {
    if !is_subagent || presence_alive || !last_outcome.trim().is_empty() || updated_ms <= 0 {
        return false;
    }
    let age = now_ms.saturating_sub(updated_ms);
    // Keep an unfinished child visible across quiet stretches (long tool calls)
    // for the same 30-minute window used to select subagent sessions.
    (0..=30 * 60 * 1000).contains(&age)
}

fn read_log_quota(root: &Path) -> Option<Vec<QuotaWindow>> {
    let logs_dir = root.join("v2/logs");
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(logs_dir).ok()?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("log") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if newest
            .as_ref()
            .map(|(time, _)| modified > *time)
            .unwrap_or(true)
        {
            newest = Some((modified, path));
        }
    }
    let (_, path) = newest?;
    let metadata = std::fs::metadata(&path).ok()?;
    let size = metadata.len();
    let start = size.saturating_sub(4 * 1024 * 1024);
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = String::new();
    file.read_to_string(&mut buf).ok()?;
    for line in buf.lines().rev() {
        let Some(index) = line.find("billing/balance 请求完成 ") else {
            continue;
        };
        let json_text = &line[index + "billing/balance 请求完成 ".len()..];
        let Ok(value) = serde_json::from_str::<Value>(json_text) else {
            continue;
        };
        let quotas = parse_balance_log(&value);
        if !quotas.is_empty() {
            return Some(quotas);
        }
    }
    None
}

fn parse_balance_log(value: &Value) -> Vec<QuotaWindow> {
    let data = value
        .get("payload")
        .and_then(|payload| payload.get("data"))
        .or_else(|| value.get("data"));
    let Some(data) = data else {
        return Vec::new();
    };
    let balances = data
        .get("balances")
        .and_then(|value| value.as_array())
        .cloned()
        .unwrap_or_default();
    // Period labels come from entitlement metadata when available.
    let mut periods: HashMap<String, String> = HashMap::new();
    if let Some(plans) = data.get("plans").and_then(|value| value.as_array()) {
        for plan in plans {
            if let Some(entitlements) = plan.get("entitlements").and_then(|value| value.as_array())
            {
                for entitlement in entitlements {
                    let Some(id) = entitlement
                        .get("entitlement_id")
                        .and_then(|value| value.as_str())
                    else {
                        continue;
                    };
                    let period = entitlement
                        .get("period")
                        .and_then(|value| value.as_str())
                        .unwrap_or("one_time");
                    let label = match period {
                        "daily" => "日额度",
                        "weekly" => "周额度",
                        "monthly" => "月额度",
                        _ => "活动额度",
                    };
                    periods.insert(id.to_string(), label.to_string());
                }
            }
        }
    }
    let mut quotas = Vec::new();
    for balance in balances {
        let total = balance
            .get("total_units")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        let used = balance
            .get("used_units")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        let remaining = balance
            .get("remaining_units")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        if total <= 0.0 {
            continue;
        }
        let name = balance
            .get("show_name")
            .and_then(|value| value.as_str())
            .unwrap_or("ZCode");
        let entitlement_id = balance
            .get("entitlement_id")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let period = periods
            .get(entitlement_id)
            .map(|value| value.as_str())
            .unwrap_or("额度");
        let mut quota = QuotaWindow::new(
            &format!("zcode-plan-{entitlement_id}"),
            &format!("{name} · {period}"),
            ((used / total) * 100.0) as f32,
            QuotaKind::Credits,
        );
        quota.detail = Some(format!(
            "剩余 {} / {}",
            compact_units(remaining),
            compact_units(total)
        ));
        if let Some(expires) = balance.get("expires_at").and_then(|value| value.as_i64()) {
            if expires > 0 {
                quota.resets_at = Some(util::iso_from_seconds(expires));
            }
        }
        quotas.push(quota);
        if quotas.len() >= 3 {
            break;
        }
    }
    quotas
}

fn compact_units(value: f64) -> String {
    if value >= 100_000_000.0 {
        format!("{:.1}亿", value / 100_000_000.0)
    } else if value >= 10_000.0 {
        format!("{:.0}万", value / 10_000.0)
    } else {
        format!("{value:.0}")
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
            rusqlite::params![name],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    Ok(count > 0)
}

/// `PRAGMA table_info` 检查列是否存在：跨版本 schema 迁移时只降级，不拼出坏 SQL。
fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, String> {
    // 表名/列名均为代码内常量，不存在注入风险；PRAGMA 也不支持参数绑定。
    let sql = format!("PRAGMA table_info({table})");
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let name: String = row.get(1).map_err(|error| error.to_string())?;
        if name.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE session (
                id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT,
                slug TEXT, directory TEXT, path TEXT, title TEXT, version TEXT, share_url TEXT,
                summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,
                summary_diffs TEXT, revert TEXT, permission TEXT, time_created INTEGER,
                time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER,
                task_type TEXT DEFAULT 'interactive', title_source TEXT, title_message_id TEXT,
                time_title_updated INTEGER, trace_id TEXT, time_deleted INTEGER DEFAULT 0,
                last_outcome TEXT
            );
            CREATE TABLE session_runtime_presence (session_id TEXT, owner_id TEXT, process_id INTEGER);
            CREATE TABLE model_usage (
                id TEXT, logical_request_id TEXT, attempt_index INTEGER, session_id TEXT,
                turn_id TEXT, trace_id TEXT, span_id TEXT, assistant_message_id TEXT,
                parent_user_message_id TEXT, query_source TEXT, provider_id TEXT, model_id TEXT,
                variant TEXT, agent TEXT, mode TEXT, task_type TEXT, status TEXT,
                started_at INTEGER, first_token_at INTEGER, completed_at INTEGER,
                duration_ms INTEGER, time_to_first_token_ms INTEGER, finish_reason TEXT,
                tool_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER,
                cache_read_input_tokens INTEGER, provider_total_tokens INTEGER
            );
            CREATE TABLE turn_usage (
                session_id TEXT, turn_id TEXT, trace_id TEXT, user_message_id TEXT, status TEXT,
                started_at INTEGER, first_model_start_at INTEGER, first_token_at INTEGER,
                completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER,
                model_request_count INTEGER, model_retry_count INTEGER, tool_call_count INTEGER,
                tool_error_count INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER,
                cache_read_input_tokens INTEGER, computed_total_tokens INTEGER,
                retryable INTEGER, cancelled_by_user INTEGER, context_exceeded INTEGER,
                error_type TEXT, error_code TEXT
            );
            CREATE TABLE tool_usage (
                id TEXT, session_id TEXT, turn_id TEXT, trace_id TEXT, tool_call_id TEXT,
                tool_name TEXT, side_effect_scope TEXT, read_only INTEGER, destructive INTEGER,
                approval_status TEXT, status TEXT, started_at INTEGER, first_output_at INTEGER,
                completed_at INTEGER, duration_ms INTEGER, time_to_first_output_ms INTEGER,
                exit_code INTEGER, output_bytes INTEGER, stdout_bytes INTEGER, stderr_bytes INTEGER,
                truncated INTEGER, retry_count INTEGER, retryable INTEGER, cancelled_by_user INTEGER,
                error_type TEXT, error_code TEXT, error_message TEXT
            );
            CREATE TABLE todo (
                session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER,
                time_created INTEGER, time_updated INTEGER
            );
            CREATE TABLE part (
                id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER,
                time_created INTEGER, time_updated INTEGER, data TEXT
            );
            "#,
        )
        .unwrap();
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO session (id,title,directory,time_created,time_updated,task_type,last_outcome) VALUES ('sess_demo','风控回归','/tmp/risk-engine',?1,?2,'interactive','')",
            rusqlite::params![now - 60_000, now - 5_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_runtime_presence VALUES ('sess_demo','owner',?1)",
            rusqlite::params![std::process::id()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO model_usage (session_id,provider_id,model_id,status,started_at,completed_at,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens) VALUES ('sess_demo','zai','GLM-5.4','completed',?1,?2,1200,300,8000,100)",
            rusqlite::params![now - 10_000, now - 9_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_usage (session_id,status,started_at,completed_at,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens) VALUES ('sess_demo','completed',?1,?2,1200,300,8000,100)",
            rusqlite::params![now - 10_000, now - 9_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tool_usage (session_id,tool_name,status,approval_status,started_at) VALUES ('sess_demo','Bash','completed','none',?1)",
            rusqlite::params![now - 8_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todo (session_id,content,status,priority,position,time_created,time_updated) VALUES ('sess_demo','跑回归','completed','high',0,?1,?1)",
            rusqlite::params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todo (session_id,content,status,priority,position,time_created,time_updated) VALUES ('sess_demo','输出报告','pending','low',1,?1,?1)",
            rusqlite::params![now],
        )
        .unwrap();
    }

    /// 插入一条子代理会话（`task_type='subagent_child'` + `parent_id`）。
    fn insert_subagent_session(db: &Path, id: &str, parent_id: &str, title: &str, updated_ms: i64) {
        let conn = Connection::open(db).unwrap();
        conn.execute(
            "INSERT INTO session (id,parent_id,title,directory,time_created,time_updated,task_type,last_outcome) \
             VALUES (?1,?2,?3,'/tmp/risk-engine',?4,?5,'subagent_child','')",
            rusqlite::params![id, parent_id, title, updated_ms - 5_000, updated_ms],
        )
        .unwrap();
    }

    #[test]
    fn scans_live_and_recent_subagent_children() {
        let dir = std::env::temp_dir().join(format!("zcode-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("cli/db")).unwrap();
        let db = dir.join("cli/db/db.sqlite");
        fixture_db(&db);
        let now = Utc::now().timestamp_millis();

        // 活跃子代理：有 session_runtime_presence，且复用 model/turn/tool/todo 查询。
        insert_subagent_session(
            &db,
            "sess_child_live",
            "sess_demo",
            "子代理：补单测",
            now - 2_000,
        );
        // 最近活跃子代理：没有 presence，但 10 分钟内有更新。
        insert_subagent_session(
            &db,
            "sess_child_recent",
            "sess_demo",
            "子代理：整理报告",
            now - 10 * 60_000,
        );
        // 过期子代理：没有 presence 且 2 小时未更新，不应出现。
        insert_subagent_session(
            &db,
            "sess_child_stale",
            "sess_demo",
            "子代理：旧任务",
            now - 2 * 60 * 60_000,
        );

        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "INSERT INTO session_runtime_presence VALUES ('sess_child_live','owner',?1)",
            rusqlite::params![std::process::id()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO model_usage (session_id,provider_id,model_id,status,started_at,completed_at,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens) VALUES ('sess_child_live','zai','GLM-5.4','running',?1,NULL,100,20,30,0)",
            rusqlite::params![now - 3_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_usage (session_id,status,started_at,completed_at,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens) VALUES ('sess_child_live','running',?1,NULL,100,20,30,0)",
            rusqlite::params![now - 3_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tool_usage (session_id,tool_name,status,approval_status,started_at) VALUES ('sess_child_live','Grep','running','none',?1)",
            rusqlite::params![now - 2_500],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todo (session_id,content,status,priority,position,time_created,time_updated) VALUES ('sess_child_live','读取调用链','completed','high',0,?1,?1)",
            rusqlite::params![now],
        )
        .unwrap();
        let prompt = serde_json::json!({
            "type": "text",
            "text": "你是一名资深 Vue 3 + TypeScript 工程师，在 OMPS 仓库上独立完成「包 B｜前端：首页日常操作台」。只做前端里属于你的文件。"
        })
        .to_string();
        conn.execute(
            "INSERT INTO part (id,message_id,session_id,sequence,time_created,time_updated,data) VALUES ('part_live','msg_live','sess_child_live',0,?1,?1,?2)",
            rusqlite::params![now, prompt],
        )
        .unwrap();
        drop(conn);

        let output = scan_db(&db, Utc::now()).unwrap();
        assert_eq!(output.agents.len(), 3);

        let main = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "sess_demo")
            .expect("main session");
        assert_eq!(main.parent_id, None);
        assert!(!main.is_subagent);

        let live = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "sess_child_live")
            .expect("live child session");
        assert!(live.is_subagent);
        assert_eq!(live.parent_id.as_deref(), Some("sess_demo"));
        assert_eq!(live.source, AgentSource::Live);
        assert_eq!(live.pid, Some(std::process::id()));
        assert_eq!(live.status, AgentStatus::Working);
        assert_eq!(live.tokens.input, 100);
        assert_eq!(live.tokens.output, 20);
        assert_eq!(live.tokens.cached, 30);
        assert_eq!(live.tool_calls, 1);
        assert_eq!(live.last_tool.as_deref(), Some("Grep"));
        assert_eq!(live.todos.len(), 1);
        assert_eq!(live.progress_pct, 100);
        assert_eq!(live.name, "包 B｜前端：首页日常操作台");

        let recent = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "sess_child_recent")
            .expect("recent child session");
        assert!(recent.is_subagent);
        assert_eq!(recent.parent_id.as_deref(), Some("sess_demo"));
        assert_eq!(recent.status, AgentStatus::Working);
        assert_eq!(recent.source, AgentSource::Live);
        assert_eq!(recent.pid, None);
        assert!(!output
            .agents
            .iter()
            .any(|agent| agent.session_id == "sess_child_stale"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn extracts_subagent_task_title_from_prompt() {
        assert_eq!(
            extract_subagent_title(
                "你是一名资深工程师，在仓库上独立完成「包 B｜前端：首页日常操作台」。只做前端文件。"
            )
            .as_deref(),
            Some("包 B｜前端：首页日常操作台")
        );
        assert_eq!(
            extract_subagent_title(
                "你是一名资深工程师，在仓库上独立完成「包 C｜车间报工页：「今天」过滤、报故障、触屏适配」。"
            )
            .as_deref(),
            Some("包 C｜车间报工页：「今天」过滤、报故障、触屏适配")
        );
        assert_eq!(
            extract_subagent_title("任务：把「看板配置」与「大屏访问令牌」纳入备份体系。")
                .as_deref(),
            Some("看板配置")
        );
        assert!(extract_subagent_title(
            "Read-only investigation of the Vue 3 + TypeScript frontend."
        )
        .unwrap()
        .starts_with("Read-only investigation"));
        assert_eq!(extract_subagent_title("   "), None);
    }

    #[test]
    fn caps_subagent_children_per_parent() {
        let dir = std::env::temp_dir().join(format!("zcode-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("cli/db")).unwrap();
        let db = dir.join("cli/db/db.sqlite");
        fixture_db(&db);
        let now = Utc::now().timestamp_millis();
        for index in 0..8_i64 {
            insert_subagent_session(
                &db,
                &format!("sess_child_{index}"),
                "sess_demo",
                &format!("子代理 {index}"),
                now - index * 1_000,
            );
        }

        let output = scan_db(&db, Utc::now()).unwrap();
        assert_eq!(output.agents.len(), 1 + MAX_SUBAGENT_CHILDREN_PER_PARENT);
        let children: Vec<_> = output
            .agents
            .iter()
            .filter(|agent| agent.is_subagent)
            .collect();
        assert_eq!(children.len(), MAX_SUBAGENT_CHILDREN_PER_PARENT);
        assert!(children
            .iter()
            .all(|agent| agent.parent_id.as_deref() == Some("sess_demo")));
        // 保留最近更新的 6 个，更旧的两个被裁掉。
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "sess_child_0"));
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "sess_child_5"));
        assert!(!output
            .agents
            .iter()
            .any(|agent| agent.session_id == "sess_child_6"));
        assert!(!output
            .agents
            .iter()
            .any(|agent| agent.session_id == "sess_child_7"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn scans_fixture_database() {
        let dir = std::env::temp_dir().join(format!("zcode-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("cli/db")).unwrap();
        let db = dir.join("cli/db/db.sqlite");
        fixture_db(&db);
        let output = scan_db(&db, Utc::now()).unwrap();
        assert_eq!(output.agents.len(), 1);
        let agent = &output.agents[0];
        assert_eq!(agent.session_id, "sess_demo");
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.todos.len(), 2);
        assert_eq!(agent.progress_pct, 50);
        assert_eq!(agent.last_tool.as_deref(), Some("Bash"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_database_is_not_installed() {
        let mut adapter = ZCodeAdapter::new();
        let ctx = ScanContext {
            now: Utc::now(),
            home: std::path::PathBuf::from("/nonexistent-zcode-home"),
            app_home: std::path::PathBuf::from("/nonexistent-agentdeck-app"),
            settings: Settings::default(),
        };
        if std::env::var("ZCODE_HOME").is_err() {
            let output = adapter.scan(&ctx);
            assert_eq!(output.status, IntegrationStatus::NotInstalled);
        }
    }
    #[test]
    fn parses_zcode_plan_balance_log() {
        let value: Value = serde_json::from_str(
            r#"{
          "payload": {
            "data": {
              "plans": [{
                "plan_id": "zcode-v3-start-plan-0817",
                "entitlements": [{"entitlement_id": "ent-zcode-1", "period": "daily"}]
              }],
              "balances": [{
                "entitlement_id": "ent-zcode-1",
                "show_name": "GLM-5.4",
                "plan_id": "zcode-v3-start-plan-0817",
                "total_units": 3000000,
                "used_units": 750000,
                "remaining_units": 2250000,
                "expires_at": 1795967999
              }]
            }
          }
        }"#,
        )
        .unwrap();
        let quotas = parse_balance_log(&value);
        assert_eq!(quotas.len(), 1);
        assert_eq!(quotas[0].label, "GLM-5.4 · 日额度");
        assert_eq!(quotas[0].used_pct, 25.0);
        assert_eq!(quotas[0].kind, QuotaKind::Credits);
        assert_eq!(quotas[0].detail.as_deref(), Some("剩余 225万 / 300万"));
        assert!(quotas[0].resets_at.is_some());
    }
    #[test]
    fn infers_unfinished_recent_subagent_as_active() {
        let now = 1_800_000_000_000i64;
        assert!(inferred_subagent_active(true, false, "", now - 30_000, now));
        assert!(!inferred_subagent_active(
            true,
            false,
            "completed",
            now - 30_000,
            now
        ));
        assert!(!inferred_subagent_active(
            true,
            false,
            "",
            now - 31 * 60_000,
            now
        ));
        assert!(!inferred_subagent_active(
            false,
            false,
            "",
            now - 30_000,
            now
        ));
        assert!(!inferred_subagent_active(true, true, "", now - 30_000, now));
    }
}

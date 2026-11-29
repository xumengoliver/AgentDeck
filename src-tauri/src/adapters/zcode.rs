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
use std::path::{Path, PathBuf};

const MAX_SESSIONS: usize = 6;
const RECENT_DAYS: i64 = 3;

pub struct ZCodeAdapter;

impl ZCodeAdapter {
    pub fn new() -> Self {
        Self
    }

    fn root(ctx: &ScanContext) -> PathBuf {
        if let Ok(value) = std::env::var("ZCODE_HOME") {
            if !value.trim().is_empty() {
                return PathBuf::from(value);
            }
        }
        ctx.home.join(".zcode")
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
                output.note = Some(
                    "只读 SQLite · 运行态来自 session_runtime_presence；安装 hooks 后可支持审批"
                        .to_string(),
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

    let has_presence = table_exists(&conn, "session_runtime_presence")?;
    let has_model_usage = table_exists(&conn, "model_usage")?;
    let has_turn_usage = table_exists(&conn, "turn_usage")?;
    let has_tool_usage = table_exists(&conn, "tool_usage")?;
    let has_todo = table_exists(&conn, "todo")?;

    let since_ms = now.timestamp_millis() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    let mut stmt = conn
        .prepare(
            "SELECT id, COALESCE(title,''), COALESCE(directory,''), time_created, time_updated, COALESCE(task_type,'interactive'), COALESCE(last_outcome,'')
             FROM session
             WHERE COALESCE(time_deleted,0)=0 AND time_updated >= ?1 AND COALESCE(task_type,'interactive') != 'subagent_child'
             ORDER BY time_updated DESC LIMIT ?2",
        )
        .map_err(|error| error.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![since_ms, MAX_SESSIONS as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })
        .map_err(|error| error.to_string())?;

    let mut agents = Vec::new();
    for row in rows.flatten() {
        let (session_id, title, directory, created_ms, updated_ms, _task_type, last_outcome) = row;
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

        let status = if tool_approval {
            AgentStatus::Approval
        } else if presence_alive && (tool_running || model_running) {
            AgentStatus::Working
        } else if turn_open {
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
        let display_title = if title.trim().is_empty() {
            format!("ZCode · {project}")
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
            source: if presence_alive {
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
        };
        agent.progress_pct = Agent::progress_from_todos(&agent.todos);
        agent.normalize();
        agents.push(agent);
    }

    Ok(AdapterOutput {
        agents,
        status: IntegrationStatus::NeedsSetup,
        note: Some("只读 SQLite · 运行态来自 session_runtime_presence".to_string()),
    })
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
}

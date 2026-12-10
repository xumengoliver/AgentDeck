use crate::model::*;
use crate::state::{AppState, SharedState};
use crate::util;
use crate::zcode_pool::ZcodePoolBlock;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, OriginalUri, Path, State as AxumState};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::Emitter;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::time::timeout;

pub async fn serve(shared: SharedState) {
    let (port, router) = {
        let inner = shared.inner.lock().await;
        (inner.settings.port, build_router(shared.clone()))
    };

    match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(listener) => {
            {
                let mut inner = shared.inner.lock().await;
                inner.server_running = true;
                inner.server_port = port;
                inner.server_error = None;
            }
            shared.emit_snapshot().await;
            tracing::info!("AgentDeck local gateway listening on 127.0.0.1:{port}");
            if let Err(error) = axum::serve(listener, router).await {
                tracing::error!("local gateway stopped: {error}");
                let mut inner = shared.inner.lock().await;
                inner.server_running = false;
                inner.server_error = Some(format!("本地网关停止：{error}"));
            }
        }
        Err(error) => {
            tracing::error!("failed to bind 127.0.0.1:{port}: {error}");
            let mut inner = shared.inner.lock().await;
            inner.server_running = false;
            inner.server_error = Some(format!("端口 {port} 无法监听：{error}"));
        }
    }
    shared.emit_snapshot().await;
}

fn build_router(shared: SharedState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/v1/state", get(get_state))
        .route("/api/v1/events", post(ingest_event))
        .route(
            "/api/v1/approvals/{approval_id}/resolve",
            post(resolve_approval),
        )
        .route("/api/v1/ui/{target}", post(ui_target))
        .route("/api/v1/ui/dock/{side}", post(dock_widget))
        .route("/hooks/{provider}", post(provider_hook))
        .route("/statusline/claude", post(claude_statusline))
        .route("/zcode-pool/{*path}", any(zcode_pool_proxy))
        .route("/deepseek-pool/{*path}", any(deepseek_pool_proxy))
        .route(
            "/provider-pool/{provider}/{*path}",
            any(provider_pool_proxy),
        )
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(shared)
}

async fn health(AxumState(shared): AxumState<SharedState>) -> impl IntoResponse {
    let inner = shared.inner.lock().await;
    let pending = inner
        .approvals
        .iter()
        .filter(|approval| approval.status == ApprovalStatus::Pending)
        .count();
    Json(json!({
        "ok": true,
        "app": "AgentDeck",
        "version": APP_VERSION,
        "running": inner.server_running,
        "port": inner.server_port,
        "approvalsPending": pending,
        "agents": inner.agents.len(),
        "uptimeSec": shared.started.elapsed().as_secs(),
        "snapshotReads": shared.snapshot_reads.load(std::sync::atomic::Ordering::Relaxed),
    }))
}

async fn get_state(AxumState(shared): AxumState<SharedState>) -> impl IntoResponse {
    Json(shared.snapshot().await)
}

async fn ingest_event(
    AxumState(shared): AxumState<SharedState>,
    Json(event): Json<IngestEvent>,
) -> Response {
    if event.session_id.as_deref().unwrap_or("").trim().is_empty()
        && event.title.as_deref().unwrap_or("").trim().is_empty()
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "sessionId or title is required"})),
        )
            .into_response();
    }
    let (id, provider) = {
        let mut inner = shared.inner.lock().await;
        inner.ingest_generic(event)
    };
    shared.emit_snapshot().await;
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "ok": true,
            "id": id,
            "provider": provider,
        })),
    )
        .into_response()
}

/// Outcome of an HTTP approval resolve, kept axum-free so the read-only guard
/// and the decision parsing can be unit tested against a plain `AppState`.
#[derive(Debug)]
enum HttpResolve {
    InvalidDecision,
    ReadOnly,
    NotFound,
    Resolved(Approval),
}

/// Apply `POST /api/v1/approvals/{id}/resolve` to the state.
///
/// The read-only check goes through the same `state::guard_write` as the Tauri
/// IPC command and native notification actions (LOGIC-02); the state-level
/// `resolve_approval_guarded` enforces it again so this endpoint cannot become
/// a bypass even if a future edit drops the first check.
fn resolve_approval_http(state: &mut AppState, approval_id: &str, body: &Value) -> HttpResolve {
    if crate::state::guard_write(state.settings.read_only).is_some() {
        // Refuse the write before parsing the body: a read-only gateway must
        // not even reveal whether the approval exists.
        return HttpResolve::ReadOnly;
    }
    let decision = match body
        .get("decision")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
    {
        "approved" | "approve" | "allow" => ApprovalDecisionKind::Approved,
        "denied" | "deny" | "reject" => ApprovalDecisionKind::Denied,
        _ => return HttpResolve::InvalidDecision,
    };
    match state.resolve_approval_guarded(approval_id, decision) {
        crate::state::ApprovalWrite::Resolved(approval) => HttpResolve::Resolved(approval),
        crate::state::ApprovalWrite::NotFound => HttpResolve::NotFound,
        crate::state::ApprovalWrite::ReadOnly => HttpResolve::ReadOnly,
    }
}

fn http_resolve_response(outcome: HttpResolve, raw_decision: &str) -> Response {
    match outcome {
        HttpResolve::ReadOnly => (
            StatusCode::FORBIDDEN,
            Json(json!({"ok": false, "error": crate::state::READ_ONLY_MESSAGE})),
        )
            .into_response(),
        HttpResolve::InvalidDecision => (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "decision must be approved or denied"})),
        )
            .into_response(),
        HttpResolve::NotFound => (
            StatusCode::NOT_FOUND,
            Json(json!({"ok": false, "error": "approval not found"})),
        )
            .into_response(),
        HttpResolve::Resolved(approval) => Json(json!({
            "ok": true,
            "id": approval.id,
            "status": approval.status,
            "decision": raw_decision,
        }))
        .into_response(),
    }
}

async fn resolve_approval(
    AxumState(shared): AxumState<SharedState>,
    Path(approval_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let raw_decision = body
        .get("decision")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let outcome = {
        let mut inner = shared.inner.lock().await;
        resolve_approval_http(&mut inner, &approval_id, &body)
    };
    if matches!(outcome, HttpResolve::Resolved(_)) {
        shared.emit_snapshot().await;
    }
    http_resolve_response(outcome, &raw_decision)
}

async fn ui_target(
    AxumState(shared): AxumState<SharedState>,
    Path(target): Path<String>,
) -> Response {
    match target.as_str() {
        "dashboard" | "main" => {
            crate::windows::open_dashboard(&shared.app);
            Json(json!({"ok": true, "target": "dashboard"})).into_response()
        }
        "widget" => {
            crate::windows::open_widget(&shared.app);
            Json(json!({"ok": true, "target": "widget"})).into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "target must be dashboard or widget"})),
        )
            .into_response(),
    }
}

async fn dock_widget(
    AxumState(shared): AxumState<SharedState>,
    Path(side): Path<String>,
) -> Response {
    if !matches!(side.as_str(), "left" | "right" | "top") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "side must be left, right or top"})),
        )
            .into_response();
    }
    let _ = shared
        .app
        .emit_to(crate::windows::WIDGET_LABEL, "deck://dock", side.clone());
    Json(json!({"ok": true, "side": side})).into_response()
}

/// Anthropic-compatible proxy exposed to ZCode as a custom provider.
/// Incoming auth is a local pool token; the real Coding Plan key is injected
/// only on the upstream request and never returned to the caller.
async fn zcode_pool_proxy(
    AxumState(shared): AxumState<SharedState>,
    Path(path): Path<String>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (enabled, proxy_key, account_count) = {
        let inner = shared.inner.lock().await;
        (
            inner.zcode_pool.config.enabled,
            inner.zcode_pool.config.proxy_key.clone(),
            inner.zcode_pool.config.accounts.len(),
        )
    };
    if !enabled {
        return proxy_error(StatusCode::SERVICE_UNAVAILABLE, "ZCode 账号池未启用");
    }
    let provided_key = headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .or_else(|| {
            headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.strip_prefix("Bearer ").unwrap_or(value))
        })
        .unwrap_or_default();
    if !proxy_key.is_empty() && provided_key != proxy_key {
        return proxy_error(StatusCode::UNAUTHORIZED, "账号池代理 Key 不正确");
    }

    let suffix = path.trim_start_matches('/');
    let mut last_error: Option<(StatusCode, Bytes)> = None;
    for _ in 0..account_count.max(1) {
        let picked = {
            let mut inner = shared.inner.lock().await;
            inner.zcode_pool.pick(chrono::Utc::now().timestamp_millis())
        };
        let Some(account) = picked else {
            break;
        };
        let mut url = format!(
            "{}/{}",
            account.host.anthropic_base_url().trim_end_matches('/'),
            suffix
        );
        if let Some(query) = uri.query() {
            url.push('?');
            url.push_str(query);
        }

        let mut upstream_headers = HeaderMap::new();
        for (name, value) in headers.iter() {
            let name_str = name.as_str().to_ascii_lowercase();
            if matches!(
                name_str.as_str(),
                "host"
                    | "authorization"
                    | "x-api-key"
                    | "content-length"
                    | "connection"
                    | "accept-encoding"
                    | "transfer-encoding"
                    | "te"
                    | "trailer"
                    | "upgrade"
                    | "proxy-authorization"
                    | "proxy-connection"
            ) {
                continue;
            }
            upstream_headers.insert(name.clone(), value.clone());
        }
        let auth = match HeaderValue::from_str(&format!("Bearer {}", account.api_key.trim())) {
            Ok(value) => value,
            Err(_) => {
                let mut inner = shared.inner.lock().await;
                inner.zcode_pool.mark_failure(
                    &account.id,
                    StatusCode::UNAUTHORIZED,
                    "API Key 不是有效的 HTTP Header",
                );
                continue;
            }
        };
        upstream_headers.insert(header::AUTHORIZATION, auth);

        let response = shared
            .http
            .request(method.clone(), url)
            .headers(upstream_headers)
            .body(body.clone())
            .send()
            .await;

        match response {
            Ok(response) if response.status().is_success() => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner.zcode_pool.mark_success(&account.id);
                }
                return stream_upstream(response);
            }
            Ok(response) => {
                let status = StatusCode::from_u16(response.status().as_u16())
                    .unwrap_or(StatusCode::BAD_GATEWAY);
                let response_headers = response.headers().clone();
                let text = response.bytes().await.unwrap_or_default();
                if matches!(
                    status,
                    StatusCode::BAD_REQUEST
                        | StatusCode::NOT_FOUND
                        | StatusCode::UNPROCESSABLE_ENTITY
                ) {
                    return raw_response(status, response_headers, text);
                }
                {
                    let mut inner = shared.inner.lock().await;
                    inner.zcode_pool.mark_failure(
                        &account.id,
                        status,
                        &util::truncate_chars(&String::from_utf8_lossy(&text), 160),
                    );
                }
                last_error = Some((status, text));
            }
            Err(error) => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner.zcode_pool.mark_failure(
                        &account.id,
                        StatusCode::BAD_GATEWAY,
                        &error.to_string(),
                    );
                }
                last_error = Some((
                    StatusCode::BAD_GATEWAY,
                    Bytes::from(format!("upstream request failed: {error}")),
                ));
            }
        }
    }

    // A short cooldown lapses on its own: relay the upstream answer, or a
    // retryable 503, and let the client's own retry ride it out. Anything
    // else no retry can fix, so say why instead of spinning the client.
    let block = {
        let inner = shared.inner.lock().await;
        inner
            .zcode_pool
            .block(chrono::Utc::now().timestamp_millis())
    };
    if let ZcodePoolBlock::Blocked(message) = block {
        return blocked_response(&message);
    }
    if let Some((status, body)) = last_error {
        return raw_response(status, HeaderMap::new(), body);
    }
    let detail = {
        let inner = shared.inner.lock().await;
        inner.zcode_pool.last_error()
    };
    let message = match detail {
        Some(detail) => format!("账号池没有可用账号；最近错误：{detail}"),
        None => "账号池没有可用账号；请检查额度、订阅到期时间或冷却状态".to_string(),
    };
    proxy_error(StatusCode::SERVICE_UNAVAILABLE, &message)
}

/// OpenAI-compatible proxy for DeepSeek API-key accounts. The client talks to
/// AgentDeck with the local proxy key; the selected account key is injected
/// only on the upstream request.
async fn deepseek_pool_proxy(
    AxumState(shared): AxumState<SharedState>,
    Path(path): Path<String>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (enabled, proxy_key, account_count) = {
        let inner = shared.inner.lock().await;
        (
            inner.deepseek_pool.config.enabled,
            inner.deepseek_pool.config.proxy_key.clone(),
            inner.deepseek_pool.config.accounts.len(),
        )
    };
    if !enabled {
        return proxy_error(StatusCode::SERVICE_UNAVAILABLE, "DeepSeek 账号池未启用");
    }
    let provided_key = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.strip_prefix("Bearer ").unwrap_or(value))
        .or_else(|| {
            headers
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
        })
        .unwrap_or_default();
    if !proxy_key.is_empty() && provided_key != proxy_key {
        return proxy_error(StatusCode::UNAUTHORIZED, "DeepSeek 代理 Key 不正确");
    }

    let suffix = path.trim_start_matches('/');
    let mut last_error: Option<(StatusCode, Bytes)> = None;
    for _ in 0..account_count.max(1) {
        let Some(account) = ({
            let mut inner = shared.inner.lock().await;
            inner
                .deepseek_pool
                .pick(chrono::Utc::now().timestamp_millis())
        }) else {
            break;
        };
        let mut url = format!("{}/{}", account.base_url.trim_end_matches('/'), suffix);
        if let Some(query) = uri.query() {
            url.push('?');
            url.push_str(query);
        }

        let mut upstream_headers = HeaderMap::new();
        for (name, value) in headers.iter() {
            let name_str = name.as_str().to_ascii_lowercase();
            if matches!(
                name_str.as_str(),
                "host"
                    | "authorization"
                    | "x-api-key"
                    | "content-length"
                    | "connection"
                    | "accept-encoding"
                    | "transfer-encoding"
                    | "te"
                    | "trailer"
                    | "upgrade"
                    | "proxy-authorization"
                    | "proxy-connection"
            ) {
                continue;
            }
            upstream_headers.insert(name.clone(), value.clone());
        }
        let auth = match HeaderValue::from_str(&format!("Bearer {}", account.api_key.trim())) {
            Ok(value) => value,
            Err(_) => {
                let mut inner = shared.inner.lock().await;
                inner
                    .deepseek_pool
                    .mark_failure(&account.id, StatusCode::UNAUTHORIZED);
                continue;
            }
        };
        upstream_headers.insert(header::AUTHORIZATION, auth);

        let response = shared
            .http
            .request(method.clone(), url)
            .headers(upstream_headers)
            .body(body.clone())
            .send()
            .await;

        match response {
            Ok(response) if response.status().is_success() => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner.deepseek_pool.mark_success(&account.id);
                }
                return stream_upstream(response);
            }
            Ok(response) => {
                let status = StatusCode::from_u16(response.status().as_u16())
                    .unwrap_or(StatusCode::BAD_GATEWAY);
                let response_headers = response.headers().clone();
                let text = response.bytes().await.unwrap_or_default();
                if matches!(
                    status,
                    StatusCode::BAD_REQUEST
                        | StatusCode::NOT_FOUND
                        | StatusCode::UNPROCESSABLE_ENTITY
                ) {
                    return raw_response(status, response_headers, text);
                }
                {
                    let mut inner = shared.inner.lock().await;
                    inner.deepseek_pool.mark_failure(&account.id, status);
                }
                last_error = Some((status, text));
            }
            Err(error) => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner
                        .deepseek_pool
                        .mark_failure(&account.id, StatusCode::BAD_GATEWAY);
                }
                last_error = Some((
                    StatusCode::BAD_GATEWAY,
                    Bytes::from(format!("DeepSeek upstream request failed: {error}")),
                ));
            }
        }
    }

    if let Some((status, body)) = last_error {
        return raw_response(status, HeaderMap::new(), body);
    }
    proxy_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "DeepSeek 账号池没有可用账号；请检查余额、Key 与冷却状态",
    )
}

/// Generic OpenAI/Anthropic API-key pools for Kimi, MiniMax, OpenAI and Claude.
async fn provider_pool_proxy(
    AxumState(shared): AxumState<SharedState>,
    Path((provider, path)): Path<(String, String)>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !crate::provider_pool::PROVIDERS.contains(&provider.as_str()) {
        return proxy_error(StatusCode::NOT_FOUND, "未知的账号池 Provider");
    }
    let (enabled, proxy_key, account_count) = {
        let inner = shared.inner.lock().await;
        let entry = inner.provider_pools.config.providers.get(&provider);
        (
            entry.map(|item| item.enabled).unwrap_or(false),
            entry.map(|item| item.proxy_key.clone()).unwrap_or_default(),
            entry.map(|item| item.accounts.len()).unwrap_or(0),
        )
    };
    if !enabled {
        return proxy_error(StatusCode::SERVICE_UNAVAILABLE, "账号池未启用");
    }
    let provided_key = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.strip_prefix("Bearer ").unwrap_or(value))
        .or_else(|| {
            headers
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
        })
        .unwrap_or_default();
    if !proxy_key.is_empty() && provided_key != proxy_key {
        return proxy_error(StatusCode::UNAUTHORIZED, "账号池代理 Key 不正确");
    }
    let suffix = path.trim_start_matches('/');
    let mut last_error: Option<(StatusCode, Bytes)> = None;
    for _ in 0..account_count.max(1) {
        let Some(account) = ({
            let mut inner = shared.inner.lock().await;
            inner
                .provider_pools
                .pick(&provider, chrono::Utc::now().timestamp_millis())
        }) else {
            break;
        };
        let mut url = format!("{}/{}", account.base_url.trim_end_matches('/'), suffix);
        if let Some(query) = uri.query() {
            url.push('?');
            url.push_str(query);
        }
        let mut upstream_headers = HeaderMap::new();
        for (name, value) in headers.iter() {
            let name_str = name.as_str().to_ascii_lowercase();
            if matches!(
                name_str.as_str(),
                "host"
                    | "authorization"
                    | "x-api-key"
                    | "content-length"
                    | "connection"
                    | "accept-encoding"
                    | "transfer-encoding"
                    | "te"
                    | "trailer"
                    | "upgrade"
                    | "proxy-authorization"
                    | "proxy-connection"
            ) {
                continue;
            }
            upstream_headers.insert(name.clone(), value.clone());
        }
        if provider == "claude" {
            let auth = match HeaderValue::from_str(account.api_key.trim()) {
                Ok(value) => value,
                Err(_) => {
                    let mut inner = shared.inner.lock().await;
                    inner
                        .provider_pools
                        .mark_failure(&account.id, StatusCode::UNAUTHORIZED);
                    continue;
                }
            };
            upstream_headers.insert("x-api-key", auth);
            if !upstream_headers.contains_key("anthropic-version") {
                upstream_headers
                    .insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
            }
        } else {
            let auth = match HeaderValue::from_str(&format!("Bearer {}", account.api_key.trim())) {
                Ok(value) => value,
                Err(_) => {
                    let mut inner = shared.inner.lock().await;
                    inner
                        .provider_pools
                        .mark_failure(&account.id, StatusCode::UNAUTHORIZED);
                    continue;
                }
            };
            upstream_headers.insert(header::AUTHORIZATION, auth);
        }

        let response = shared
            .http
            .request(method.clone(), url)
            .headers(upstream_headers)
            .body(body.clone())
            .send()
            .await;
        match response {
            Ok(response) if response.status().is_success() => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner.provider_pools.mark_success(&account.id);
                }
                return stream_upstream(response);
            }
            Ok(response) => {
                let status = StatusCode::from_u16(response.status().as_u16())
                    .unwrap_or(StatusCode::BAD_GATEWAY);
                let response_headers = response.headers().clone();
                let text = response.bytes().await.unwrap_or_default();
                if matches!(
                    status,
                    StatusCode::BAD_REQUEST
                        | StatusCode::NOT_FOUND
                        | StatusCode::UNPROCESSABLE_ENTITY
                ) {
                    return raw_response(status, response_headers, text);
                }
                {
                    let mut inner = shared.inner.lock().await;
                    inner.provider_pools.mark_failure(&account.id, status);
                }
                last_error = Some((status, text));
            }
            Err(error) => {
                {
                    let mut inner = shared.inner.lock().await;
                    inner
                        .provider_pools
                        .mark_failure(&account.id, StatusCode::BAD_GATEWAY);
                }
                last_error = Some((
                    StatusCode::BAD_GATEWAY,
                    Bytes::from(format!("upstream request failed: {error}")),
                ));
            }
        }
    }
    if let Some((status, body)) = last_error {
        return raw_response(status, HeaderMap::new(), body);
    }
    proxy_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "账号池没有可用账号；请检查 Key 与冷却状态",
    )
}

fn proxy_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"ok": false, "error": message}))).into_response()
}

/// A shortfall no retry can fix. ZCode retries 408/409/429/5xx, so the answer
/// is a 400 carrying the explanation in Anthropic error shape, which the
/// client shows verbatim instead of a generic "server error".
fn blocked_response(message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "type": "error",
            "error": {"type": "invalid_request_error", "message": message}
        })),
    )
        .into_response()
}

fn raw_response(status: StatusCode, headers: HeaderMap, body: Bytes) -> Response {
    let mut builder = Response::builder().status(status);
    for (name, value) in headers.iter() {
        if matches!(
            name.as_str().to_ascii_lowercase().as_str(),
            "content-length" | "transfer-encoding" | "connection"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| proxy_error(StatusCode::BAD_GATEWAY, "无法构造上游响应"))
}

fn stream_upstream(response: reqwest::Response) -> Response {
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::OK);
    let headers = response.headers().clone();
    let stream = response.bytes_stream();
    let mut builder = Response::builder().status(status);
    for (name, value) in headers.iter() {
        if matches!(
            name.as_str().to_ascii_lowercase().as_str(),
            "content-length" | "transfer-encoding" | "connection"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| proxy_error(StatusCode::BAD_GATEWAY, "无法构造流式响应"))
}

async fn provider_hook(
    AxumState(shared): AxumState<SharedState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"ok": false, "error": format!("invalid JSON: {error}")})),
            )
                .into_response();
        }
    };
    let provider_id = match provider.as_str() {
        "claude" => ProviderId::Claude,
        "codex" => ProviderId::Codex,
        "dsh" => ProviderId::Dsh,
        "opencode" => ProviderId::Opencode,
        "gemini" => ProviderId::Gemini,
        "zcode" => ProviderId::Zcode,
        "cursor" => ProviderId::Cursor,
        _ => ProviderId::Generic,
    };
    if provider_id == ProviderId::Claude || provider == "generic" {
        if provider_id == ProviderId::Claude {
            return handle_claude_hook(shared, payload, headers).await;
        }
    }
    handle_generic_hook(shared, provider_id, payload).await
}

async fn handle_generic_hook(
    shared: SharedState,
    provider: ProviderId,
    payload: Value,
) -> Response {
    let session_id = json_str(
        &payload,
        &["session_id", "sessionId", "thread-id", "thread_id"],
    )
    .unwrap_or_else(|| "main".to_string());
    let event_name = json_str(
        &payload,
        &["hook_event_name", "event", "type", "notification_type"],
    );
    let title = event_name
        .clone()
        .or_else(|| json_str(&payload, &["title", "message"]))
        .unwrap_or_else(|| "收到 Hook 事件".to_string());
    let detail = json_str(
        &payload,
        &[
            "last-assistant-message",
            "last_assistant_message",
            "message",
            "detail",
        ],
    );
    let status = if title.to_lowercase().contains("complete") {
        Some(AgentStatus::Idle)
    } else if title.to_lowercase().contains("start") {
        Some(AgentStatus::Working)
    } else {
        None
    };
    let (agent_id, _) = {
        let mut inner = shared.inner.lock().await;
        inner.update_overlay(provider, &session_id, |overlay| {
            overlay.activity = Some(title.clone());
            if let Some(status) = status {
                overlay.status = Some(status);
            }
            if let Some(detail) = detail.clone() {
                overlay.last_result = Some(detail);
            }
        });
        let id = util::agent_id(provider, &session_id);
        inner.add_event(
            &id,
            provider,
            EventKind::System,
            title.clone(),
            detail.clone(),
            EventLevel::Info,
        );
        (id, ())
    };
    shared.emit_snapshot().await;
    (
        StatusCode::ACCEPTED,
        Json(json!({"ok": true, "agentId": agent_id})),
    )
        .into_response()
}

async fn handle_claude_hook(shared: SharedState, payload: Value, _headers: HeaderMap) -> Response {
    let session_id = json_str(&payload, &["session_id", "sessionId"]).unwrap_or_default();
    if session_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "session_id missing"})),
        )
            .into_response();
    }
    let event_name = json_str(&payload, &["hook_event_name", "event"]).unwrap_or_default();
    let cwd = json_str(&payload, &["cwd"]).unwrap_or_default();
    let transcript = json_str(&payload, &["transcript_path", "transcriptPath"]);
    let tool_name = json_str(&payload, &["tool_name", "toolName"]).unwrap_or_default();
    let tool_input = payload
        .get("tool_input")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let prompt_id = json_str(&payload, &["prompt_id"]).unwrap_or_default();
    let mut gate: Option<oneshot::Receiver<ApprovalDecisionKind>> = None;
    let mut approval_id: Option<String> = None;
    let mut approval_to_notify: Option<Approval> = None;

    {
        let mut inner = shared.inner.lock().await;
        inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
            overlay
                .extra
                .insert("transcript_path".to_string(), json!(transcript));
            overlay
                .extra
                .insert("prompt_id".to_string(), json!(prompt_id));
            if !cwd.is_empty() {
                overlay.extra.insert("cwd".to_string(), json!(cwd));
            }
            if let Some(model) = json_str(&payload, &["model"]) {
                overlay.model = Some(model);
            }
            if let Some(title) = json_str(&payload, &["session_title", "session_name"]) {
                overlay.name = Some(title);
            }
        });

        match event_name.as_str() {
            "SessionStart" => {
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Idle);
                    overlay.activity = Some("会话已启动，等待指令".to_string());
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Status,
                    "Claude 会话已启动",
                    Some(cwd.clone()),
                    EventLevel::Info,
                );
            }
            "UserPromptSubmit" => {
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Working);
                    overlay.activity = Some("正在处理新的用户请求".to_string());
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Message,
                    "收到新的用户请求",
                    None,
                    EventLevel::Info,
                );
            }
            "PreToolUse" | "PermissionRequest" => {
                let command = tool_command(&tool_name, &tool_input);
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Working);
                    overlay.last_tool = Some(tool_name.clone());
                    overlay.activity = Some(if command.is_empty() {
                        format!("调用工具 {tool_name}")
                    } else {
                        format!("调用 {tool_name} · {}", util::truncate_chars(&command, 60))
                    });
                });
                if command.is_empty() {
                    inner.add_event(
                        &util::agent_id(ProviderId::Claude, &session_id),
                        ProviderId::Claude,
                        EventKind::Tool,
                        format!("工具调用 · {tool_name}"),
                        None,
                        EventLevel::Info,
                    );
                } else {
                    inner.add_event(
                        &util::agent_id(ProviderId::Claude, &session_id),
                        ProviderId::Claude,
                        EventKind::Tool,
                        format!("工具调用 · {tool_name}"),
                        Some(command.clone()),
                        EventLevel::Info,
                    );
                }

                let gate_enabled = inner.settings.approval_mode == ApprovalMode::Ask;
                if gate_enabled && should_gate(&tool_name) {
                    let reason = tool_input
                        .get("description")
                        .and_then(|value| value.as_str())
                        .map(|value| value.to_string());
                    let (approval, receiver) = inner.create_approval(
                        ProviderId::Claude,
                        &session_id,
                        tool_name.clone(),
                        command,
                        reason,
                        cwd.clone(),
                    );
                    approval_id = Some(approval.id.clone());
                    approval_to_notify = Some(approval.clone());
                    gate = Some(receiver);
                    inner.add_event(
                        &approval.agent_id,
                        ProviderId::Claude,
                        EventKind::Approval,
                        "等待人工审批",
                        Some(approval.command.clone()),
                        EventLevel::Warn,
                    );
                }
            }
            "PostToolUse" | "PostToolUseFailure" => {
                let failed = event_name == "PostToolUseFailure";
                let error = if failed {
                    json_str(&payload, &["error"]).map(|value| util::truncate_chars(&value, 400))
                } else {
                    None
                };
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.last_tool = Some(tool_name.clone());
                    overlay.activity = Some(if failed {
                        format!("工具 {tool_name} 执行失败")
                    } else {
                        format!("完成工具 {tool_name}，继续处理")
                    });
                    if let Some(error) = error.clone() {
                        overlay.error = Some(error);
                    }
                });
                if let Some(error) = error {
                    inner.add_event(
                        &util::agent_id(ProviderId::Claude, &session_id),
                        ProviderId::Claude,
                        EventKind::Error,
                        format!("工具执行失败 · {tool_name}"),
                        Some(error),
                        EventLevel::Error,
                    );
                }
            }
            "Notification" => {
                let message = json_str(&payload, &["message"]).unwrap_or_default();
                if !message.is_empty() {
                    inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                        overlay.activity = Some(util::truncate_chars(&message, 120));
                    });
                    inner.add_event(
                        &util::agent_id(ProviderId::Claude, &session_id),
                        ProviderId::Claude,
                        EventKind::Status,
                        "Claude 通知",
                        Some(message),
                        EventLevel::Info,
                    );
                }
            }
            "Stop" => {
                let last_message = json_str(&payload, &["last_assistant_message"]);
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Idle);
                    overlay.activity = Some("任务完成，等待下一条指令".to_string());
                    if let Some(message) = last_message.clone() {
                        overlay.last_result = Some(util::truncate_chars(&message, 1200));
                    }
                    overlay.error = None;
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Result,
                    "Claude 完成任务",
                    last_message,
                    EventLevel::Success,
                );
            }
            "StopFailure" => {
                let error = json_str(&payload, &["error", "error_details"]).unwrap_or_default();
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Error);
                    overlay.activity = Some(util::truncate_chars(&error, 120));
                    overlay.error = Some(util::truncate_chars(&error, 400));
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Error,
                    "Claude 执行失败",
                    Some(error),
                    EventLevel::Error,
                );
            }
            "SessionEnd" => {
                let reason = json_str(&payload, &["reason"]).unwrap_or_default();
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.status = Some(AgentStatus::Offline);
                    overlay.activity = Some("会话已结束".to_string());
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Status,
                    "Claude 会话已结束",
                    Some(reason),
                    EventLevel::Info,
                );
            }
            "SubagentStop" => {
                let last_message = json_str(&payload, &["last_assistant_message"]);
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Result,
                    "子代理任务完成",
                    last_message,
                    EventLevel::Success,
                );
            }
            "PreCompact" => {
                inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
                    overlay.activity = Some("正在压缩上下文".to_string());
                });
                inner.add_event(
                    &util::agent_id(ProviderId::Claude, &session_id),
                    ProviderId::Claude,
                    EventKind::Status,
                    "正在压缩上下文",
                    None,
                    EventLevel::Info,
                );
            }
            _ => {}
        }
    }
    shared.emit_snapshot().await;

    if let Some(approval) = approval_to_notify {
        shared.notify_approval(&approval).await;
    }

    if let Some(receiver) = gate {
        let decision = timeout(std::time::Duration::from_secs(55), receiver).await;
        match decision {
            Ok(Ok(decision)) => approval_response(&event_name, decision),
            _ => {
                if let Some(approval_id) = approval_id {
                    let mut inner = shared.inner.lock().await;
                    if let Some(approval) = inner
                        .approvals
                        .iter_mut()
                        .find(|approval| approval.id == approval_id)
                    {
                        if approval.status == ApprovalStatus::Pending {
                            approval.status = ApprovalStatus::Expired;
                        }
                    }
                    inner.waiters.remove(&approval_id);
                }
                shared.emit_snapshot().await;
                StatusCode::NO_CONTENT.into_response()
            }
        }
    } else {
        StatusCode::NO_CONTENT.into_response()
    }
}

fn approval_response(event_name: &str, decision: ApprovalDecisionKind) -> Response {
    let allow = decision == ApprovalDecisionKind::Approved;
    let behavior = if allow { "allow" } else { "deny" };
    let reason = if allow {
        "AgentDeck 已批准"
    } else {
        "AgentDeck 已拒绝该操作"
    };
    if event_name == "PermissionRequest" {
        Json(json!({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {
                    "behavior": behavior,
                    "message": reason
                }
            }
        }))
        .into_response()
    } else {
        Json(json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": behavior,
                "permissionDecisionReason": reason
            }
        }))
        .into_response()
    }
}

fn should_gate(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "Bash" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "WebFetch"
    )
}

fn tool_command(tool_name: &str, input: &Value) -> String {
    if let Some(command) = input.get("command").and_then(|value| value.as_str()) {
        return command.to_string();
    }
    if let Some(path) = input.get("file_path").and_then(|value| value.as_str()) {
        let extra = input
            .get("old_string")
            .and_then(|value| value.as_str())
            .map(|old| format!("（替换 {old} 字节）"))
            .unwrap_or_default();
        return format!("{path}{extra}");
    }
    if let Some(path) = input.get("path").and_then(|value| value.as_str()) {
        return path.to_string();
    }
    if let Some(url) = input.get("url").and_then(|value| value.as_str()) {
        return url.to_string();
    }
    if tool_name.is_empty() {
        return String::new();
    }
    util::truncate_chars(&serde_json::to_string(input).unwrap_or_default(), 240)
}

async fn claude_statusline(AxumState(shared): AxumState<SharedState>, body: Bytes) -> Response {
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"ok": false, "error": format!("invalid JSON: {error}")})),
            )
                .into_response();
        }
    };
    let session_id = json_str(&payload, &["session_id"]).unwrap_or_default();
    if session_id.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response();
    }

    let cache_dir = shared
        .inner
        .lock()
        .await
        .app_home
        .join("statusline")
        .join("claude");
    let _ = util::ensure_dir(&cache_dir);
    let cache_path = cache_dir.join(format!("{session_id}.json"));

    let model = json_str(&payload, &["model", "display_name"]).or_else(|| {
        payload
            .get("model")
            .and_then(|value| value.get("display_name"))
            .and_then(|value| value.as_str())
            .map(ToString::to_string)
    });
    let session_name = json_str(&payload, &["session_name"]);
    let cost = payload
        .get("cost")
        .and_then(|cost| cost.get("total_cost_usd"))
        .and_then(|value| value.as_f64());
    let context = parse_statusline_context(&payload);
    let quota = parse_statusline_quota(&payload);
    let mut write_error: Option<String> = None;

    {
        let mut inner = shared.inner.lock().await;
        inner.update_overlay(ProviderId::Claude, &session_id, |overlay| {
            if let Some(model) = model.clone() {
                overlay.model = Some(model);
            }
            if let Some(name) = session_name.clone() {
                overlay.name = Some(name);
            }
            if let Some(cost) = cost {
                overlay.cost_usd = Some(cost);
            }
            if let Some(context) = context.clone() {
                overlay.context = Some(context);
            }
            if !quota.is_empty() {
                overlay.quota = quota.clone();
            }
        });
        if let Err(error) = util::write_json(&cache_path, &payload) {
            write_error = Some(error.to_string());
        }
    }
    shared.emit_snapshot().await;
    if let Some(error) = write_error {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"ok": false, "error": error})),
        )
            .into_response();
    }
    Json(json!({"ok": true})).into_response()
}

fn parse_statusline_context(payload: &Value) -> Option<ContextUsage> {
    let context = payload.get("context_window")?;
    let window = context
        .get("context_window_size")
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    if window == 0 {
        return None;
    }
    let used = context
        .get("current_usage")
        .and_then(|usage| {
            let input = usage.get("input_tokens")?.as_u64().unwrap_or(0);
            let cache_create = usage
                .get("cache_creation_input_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(0);
            let cache_read = usage
                .get("cache_read_input_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(0);
            let output = usage
                .get("output_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(0);
            Some(input + cache_create + cache_read + output)
        })
        .or_else(|| {
            context
                .get("total_input_tokens")
                .and_then(|value| value.as_u64())
        })
        .unwrap_or(0);
    if used == 0 {
        let pct = context
            .get("used_percentage")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        if pct <= 0.0 {
            return None;
        }
        let mut usage = ContextUsage {
            used_pct: pct as f32,
            used_tokens: ((pct / 100.0) * window as f64) as u64,
            window,
        };
        usage.sanitize();
        return Some(usage);
    }
    Some(ContextUsage::from_tokens(used, window))
}

fn parse_statusline_quota(payload: &Value) -> Vec<QuotaWindow> {
    let Some(limits) = payload.get("rate_limits") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let windows = [
        ("five_hour", "5h", "5 小时窗口", QuotaKind::Session),
        ("seven_day", "7d", "本周额度", QuotaKind::Weekly),
        ("spend_limit", "spend", "周期用量", QuotaKind::Credits),
    ];
    for (key, id, label, kind) in windows {
        let Some(window) = limits.get(key) else {
            continue;
        };
        let used = window
            .get("used_percentage")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        let mut quota = QuotaWindow::new(id, label, used as f32, kind);
        if let Some(resets) = window.get("resets_at").and_then(|value| value.as_i64()) {
            quota.resets_at = Some(util::iso_from_seconds(resets));
        }
        out.push(quota);
    }
    out
}

fn json_str(payload: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = payload.get(*key) {
            if let Some(text) = value.as_str() {
                if !text.trim().is_empty() {
                    return Some(text.to_string());
                }
            }
        }
    }
    None
}

#[allow(dead_code)]
fn transcript_path_from(payload: &Value) -> Option<PathBuf> {
    json_str(payload, &["transcript_path"]).map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn blocked_answer_is_a_non_retryable_400_carrying_the_explanation() {
        let response = blocked_response("账号池没有可用账号：a 返回 1113");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(headers.get("content-type").unwrap(), "application/json");
        assert_eq!(body["type"], "error");
        assert_eq!(body["error"]["type"], "invalid_request_error");
        assert_eq!(body["error"]["message"], "账号池没有可用账号：a 返回 1113");
    }

    async fn read_response_json(response: Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body");
        serde_json::from_slice(&bytes).expect("json body")
    }

    fn test_state() -> (AppState, std::path::PathBuf) {
        let temp =
            std::env::temp_dir().join(format!("agentdeck-ingest-test-{}", uuid::Uuid::now_v7()));
        (AppState::new(crate::util::home_dir(), temp.clone()), temp)
    }

    fn pending_approval(state: &mut AppState) -> Approval {
        let (approval, _receiver) = state.create_approval(
            ProviderId::Claude,
            "http-session",
            "Bash".to_string(),
            "rm -rf /".to_string(),
            None,
            String::new(),
        );
        approval
    }

    #[tokio::test]
    async fn http_resolve_is_rejected_while_read_only() {
        let (mut state, temp) = test_state();
        let approval = pending_approval(&mut state);
        state.settings.read_only = true;

        let outcome =
            resolve_approval_http(&mut state, &approval.id, &json!({"decision": "approved"}));
        assert!(matches!(outcome, HttpResolve::ReadOnly));
        assert_eq!(state.approvals[0].status, ApprovalStatus::Pending);

        // The handler maps that outcome to 403 with the same wording as the
        // Tauri IPC command, so the two paths cannot drift.
        let response = http_resolve_response(HttpResolve::ReadOnly, "approved");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = read_response_json(response).await;
        assert_eq!(body["ok"], false);
        assert_eq!(body["error"], crate::state::READ_ONLY_MESSAGE);

        let _ = std::fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn http_resolve_applies_a_decision_when_read_only_is_off() {
        let (mut state, temp) = test_state();
        let approval = pending_approval(&mut state);

        let outcome = resolve_approval_http(&mut state, &approval.id, &json!({"decision": "deny"}));
        let resolved = match outcome {
            HttpResolve::Resolved(resolved) => resolved,
            other => panic!("expected a resolved approval, got {other:?}"),
        };
        assert_eq!(resolved.status, ApprovalStatus::Denied);
        assert_eq!(state.approvals[0].status, ApprovalStatus::Denied);

        let response = http_resolve_response(HttpResolve::Resolved(resolved), "deny");
        assert_eq!(response.status(), StatusCode::OK);
        let body = read_response_json(response).await;
        assert_eq!(body["ok"], true);
        assert_eq!(body["status"], "denied");
        let _ = std::fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn http_resolve_reports_bad_decisions_and_unknown_ids() {
        let (mut state, temp) = test_state();
        let approval = pending_approval(&mut state);

        assert!(matches!(
            resolve_approval_http(&mut state, &approval.id, &json!({"decision": "maybe"})),
            HttpResolve::InvalidDecision
        ));
        assert!(matches!(
            resolve_approval_http(&mut state, "missing-id", &json!({"decision": "approved"})),
            HttpResolve::NotFound
        ));
        assert_eq!(state.approvals[0].status, ApprovalStatus::Pending);
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn statusline_context_percentage_is_clamped() {
        let payload = json!({
            "context_window": {
                "context_window_size": 100,
                "used_percentage": 250.0
            }
        });
        let usage = parse_statusline_context(&payload).expect("context reported");
        assert_eq!(usage.used_pct, 100.0);
        assert!(usage.used_pct <= 100.0);
    }
}

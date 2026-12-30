//! 新邮件推送：Telegram Bot 与 Bark。
//!
//! 验证码由持久化任务按渠道调用；每次请求带超时，失败交给任务重试。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use worker::{Env, Fetch, Fetcher, Method, Request, RequestInit, Url, console_error, console_log};

use crate::config::{BarkMode, Settings};
use crate::util::truncate_utf8;

/// Cloudflare Service Binding 名称（对应 `wrangler.toml` 的 `[[services]]`）。
pub const BARK_SERVICE_BINDING: &str = "BARK";
/// Service Binding 内部请求 URL：主机名仅作占位，实际由 `BARK` 绑定直达目标 Worker。
const BARK_BINDING_PUSH_URL: &str = "https://bark-worker/push";
/// Bark 通知分组名。
const BARK_GROUP: &str = "MailFlare";
/// 验证码推送时效性等级（iOS Time Sensitive）。
const BARK_OTP_LEVEL: &str = "timeSensitive";
/// 验证码在 Bark 中的保存有效期（秒）：到期后由 Bark 自动清理历史与通知中心。
const BARK_OTP_TTL_SECS: u32 = 600;

/// 单次推送的网络超时。
const PUSH_TIMEOUT: Duration = Duration::from_secs(8);
/// Telegram 单条消息上限 4096 字符，这里留出转义/链接的余量。
const TG_TEXT_LIMIT: usize = 3500;

/// 读取名为 `BARK` 的 Service Binding；未配置时返回 `None`。
pub fn bark_service(env: &Env) -> Option<Fetcher> {
    env.service(BARK_SERVICE_BINDING).ok()
}

/// 推送摘要。不复用 `EmailDetail`：正文可能几百 KB，通知只要一小段预览。
#[derive(Debug, Clone)]
pub struct PushEmail {
    pub sender: String,
    pub subject: String,
    /// 提取到的验证码。推送只为验证码服务，没有它就不会走到这里。
    pub code: crate::otp::Code,
}

/// 推送所需的上下文。
pub struct PushContext<'a> {
    pub settings: &'a Settings,
    pub email: &'a PushEmail,
    pub bark_service: Option<&'a Fetcher>,
}

#[derive(Debug)]
pub enum ChannelResult {
    /// 未启用
    Skipped,
    Ok,
    Failed(String),
}

/// 从 HTML 错误页里抠出<title>和 Cloudflare 错误码。
///
/// 拦截页前几百个字符全是 IE 条件注释和 CSS，直接截断只会得到一堆噪音。
/// 真正有用的是标题（`Attention Required! | Cloudflare`）和错误码
/// （1010 = 浏览器签名被拒），这两个一出来就能定位问题。
fn html_error_summary(html: &str) -> Option<String> {
    let pick = |start: &str, end: &str| -> Option<String> {
        let from = html.find(start)? + start.len();
        let to = html[from..].find(end)? + from;
        Some(html[from..to].trim().to_string())
    };

    // 错误码在 <span class="cf-error-code">error code: 1010</span> 里。
    // 起点要越过 class 属性的引号尖括号，直接定位到内容开始处。
    let code = pick("cf-error-code", "</span>")
        .map(|rest| rest.trim_start_matches(['"', '>', ' ']).to_string())
        .filter(|s| !s.is_empty());
    let title = pick("<title>", "</title>");

    let mut parts = Vec::new();
    if let Some(t) = title.filter(|t| !t.is_empty()) {
        parts.push(t);
    }
    if let Some(c) = code {
        parts.push(format!("错误码 {c}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("；"))
    }
}

/// 压平换行，避免日志串行。
fn flatten(e: impl std::fmt::Display) -> String {
    e.to_string().replace('\n', " ")
}

struct HttpResponse {
    status: u16,
    hint: String,
    body: String,
}

impl HttpResponse {
    fn detail(&self) -> String {
        format!("{}{}", self.hint, self.body)
    }
}

async fn read_response(mut resp: worker::Response) -> HttpResponse {
    let status = resp.status_code();
    // 失败时把「谁拦的」也带出来：403 可能来自渠道本身，也可能来自
    // 中间的 Cloudflare 风控。`cf-mitigated` / `server` 能直接区分。
    let mut hint = String::new();
    let h = resp.headers();
    for key in ["cf-mitigated", "server", "cf-ray"] {
        if let Ok(Some(v)) = h.get(key) {
            hint.push_str(&format!(" [{key}={v}]"));
        }
    }
    // 读掉 body：一方面归还连接池，另一方面保留服务端返回的 JSON 或错误原因。
    let body = resp.text().await.unwrap_or_default();
    HttpResponse { status, hint, body }
}

async fn race_timeout<F>(
    send: F,
    timeout: Duration,
    on_timeout: impl FnOnce(),
) -> Result<HttpResponse, String>
where
    F: std::future::Future<Output = Result<HttpResponse, String>>,
{
    let timeout_fut = async {
        worker::Delay::from(timeout).await;
        Err::<HttpResponse, String>("请求超时".to_string())
    };
    let send = Box::pin(send);
    let timeout_fut = Box::pin(timeout_fut);

    match futures_util::future::select(send, timeout_fut).await {
        futures_util::future::Either::Left((result, _timeout)) => result,
        futures_util::future::Either::Right((result, pending_send)) => {
            drop(pending_send);
            on_timeout();
            result
        }
    }
}

/// `fetch` 没有超时参数，用 `AbortController` + `Delay` 竞速。
async fn fetch_with_timeout(
    url: Url,
    init: RequestInit,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let controller = worker::AbortController::default();
    let signal = controller.signal();
    let request = Fetch::Request(Request::new_with_init(url.as_str(), &init).map_err(flatten)?);
    race_timeout(
        async move {
            let resp = request.send_with_signal(&signal).await.map_err(flatten)?;
            Ok(read_response(resp).await)
        },
        timeout,
        || controller.abort(),
    )
    .await
}

/// 通过 Cloudflare Service Binding 发起内部请求，同样带超时竞速。
async fn fetch_service_with_timeout(
    fetcher: &Fetcher,
    url: &str,
    init: RequestInit,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let request = Request::new_with_init(url, &init).map_err(flatten)?;
    race_timeout(
        async move {
            let resp = fetcher.fetch_request(request).await.map_err(flatten)?;
            Ok(read_response(resp).await)
        },
        timeout,
        || {},
    )
    .await
}

/// 保留字符不加反斜杠会被 Telegram 以 400 拒收。
fn escape_markdown_v2(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for c in input.chars() {
        if matches!(
            c,
            '_' | '*'
                | '['
                | ']'
                | '('
                | ')'
                | '~'
                | '`'
                | '>'
                | '#'
                | '+'
                | '-'
                | '='
                | '|'
                | '{'
                | '}'
                | '.'
                | '!'
        ) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// 从 `"张三 <a@b.com>"` 里取显示名。
fn short_sender(sender: &str) -> &str {
    match sender.find('<') {
        Some(idx) => sender[..idx].trim(),
        None => sender.trim(),
    }
}

/// 构造 Telegram 消息文本（已转义）。
///
/// 推送只为验证码服务，所以正文只保留「谁发的、什么主题」这类定位信息，
/// 不搬运邮件正文——验证码本身才是用户要的东西。
fn telegram_text(ctx: &PushContext<'_>) -> String {
    let d = ctx.email;
    let mut text = String::with_capacity(320);

    text.push_str(&format!(
        "🔑 *{}：`{}`*\n\n",
        d.code.label,
        escape_markdown_v2(&d.code.value)
    ));

    let name = short_sender(&d.sender);
    text.push_str(&format!("*来自*：{}\n", escape_markdown_v2(name)));
    text.push_str(&format!("*主题*：{}\n", escape_markdown_v2(&d.subject)));

    // 硬性截断，保证不超过 Telegram 的 4096 上限。
    truncate_utf8(text, TG_TEXT_LIMIT)
}

#[derive(Serialize)]
struct TelegramPayload<'a> {
    chat_id: &'a str,
    text: String,
    /// `None` 表示纯文本（不带任何 Markdown 解析）。
    #[serde(skip_serializing_if = "Option::is_none")]
    parse_mode: Option<&'static str>,
    disable_web_page_preview: bool,
}

/// 发送一条 Telegram 文本消息。
///
/// 抽出这一层是为了让「新邮件通知」和「收信失败告警」共用同一套
/// URL 构造、序列化、超时与错误处理，避免两份容易走样的副本。
/// 发送一条 Telegram 消息，失败时自动降级为纯文本重试。
///
/// ## 为什么需要降级
/// MarkdownV2 对转义极其苛刻：只要漏掉一个保留字符（邮件标题里出现
/// 一个未配对的 `*`、发件人名里的 `_`、URL 里的 `)`……），Telegram 就直接
/// 返回 `400 Bad Request: can't parse entities`，**整条通知丢失**。
/// 手工转义很难覆盖所有情况，所以这里做两层保险：
/// 1. 正文与链接分别按官方规则转义（见 `escape_markdown_v2*`）。
/// 2. 仍然失败（400）时，去掉 `parse_mode` 用**纯文本**重发一次——
///    宁可丢掉粗体，也不能丢掉通知本身。
async fn send_telegram_text(settings: &Settings, text: String) -> ChannelResult {
    if settings.telegram_bot_token.is_empty() || settings.telegram_chat_id.is_empty() {
        return ChannelResult::Failed("Telegram token 或 chat_id 未配置".into());
    }

    // 第一次：MarkdownV2（带格式）
    match post_telegram(settings, &text, Some("MarkdownV2")).await {
        Ok(200..=299) => ChannelResult::Ok,
        // 400 基本都来自解析失败 —— 换纯文本再试。
        Ok(400) => {
            console_log!("[mailflare] Telegram MarkdownV2 解析失败，降级为纯文本重试");
            // 纯文本模式下要抹掉转义用的反斜杠，否则用户会看到 `\\*` 这种东西。
            let plain = strip_markdown_escapes(&text);
            match post_telegram(settings, &plain, None).await {
                Ok(200..=299) => ChannelResult::Ok,
                Ok(code) => {
                    ChannelResult::Failed(format!("Telegram 返回 HTTP {code}（纯文本降级也失败）"))
                }
                Err(e) => ChannelResult::Failed(e),
            }
        }
        Ok(code) => ChannelResult::Failed(format!("Telegram 返回 HTTP {code}")),
        Err(e) => ChannelResult::Failed(e),
    }
}

/// 实际发出 `sendMessage` 请求。
///
/// 用 **POST + JSON body**（不是 query string）：标题里的 `/`、`?`、`#`、
/// `&`、`%` 等字符放进 URL 都需要额外编码，稍有不慎就会被 Telegram 或
/// 中间层截断；JSON body 完全没有这个问题。
async fn post_telegram(
    settings: &Settings,
    text: &str,
    parse_mode: Option<&'static str>,
) -> Result<u16, String> {
    let payload = TelegramPayload {
        chat_id: &settings.telegram_chat_id,
        text: text.to_string(),
        parse_mode,
        disable_web_page_preview: true,
    };

    // token 只含 [0-9A-Za-z:_-]，无需 URL 编码。
    let url = Url::parse(&format!(
        "https://api.telegram.org/bot{}/sendMessage",
        settings.telegram_bot_token
    ))
    .map_err(|_| "Telegram bot token 含非法字符".to_string())?;

    let body =
        serde_json::to_string(&payload).map_err(|e| format!("Telegram 请求体序列化失败: {e}"))?;

    let headers = worker::Headers::new();
    if headers.set("content-type", "application/json").is_err() {
        return Err("构造请求头失败".into());
    }
    // 补普通客户端该有的头，避免被中间层当成脚本。
    let _ = headers.set("user-agent", "MailFlare/1.0");
    let _ = headers.set("accept", "application/json");

    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(worker::wasm_bindgen::JsValue::from_str(&body)));

    fetch_with_timeout(url, init, PUSH_TIMEOUT)
        .await
        .map(|resp| resp.status)
}

/// 去掉 MarkdownV2 转义用的反斜杠（降级为纯文本时使用）。
fn strip_markdown_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            // 转义符后面的字符原样输出；末尾孤立的反斜杠直接丢弃。
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[derive(Debug, Default, Clone, Copy)]
struct BarkOptions<'a> {
    copy: Option<&'a str>,
    group: Option<&'a str>,
    level: Option<&'a str>,
    ttl: Option<u32>,
}

/// Bark v2 推送请求体。
///
/// 单设备使用 `device_key` 兼容所有 Bark 服务端；多设备使用 `device_keys`
/// 交给 `bark-worker` 或 Bark v2 批量并发推送。
#[derive(Serialize)]
struct BarkPayload<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    device_key: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_keys: Option<Vec<&'a str>>,
    title: String,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    copy: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    group: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl: Option<u32>,
}

fn build_bark_payload<'a>(
    keys: &[&'a str],
    title: String,
    body: String,
    options: BarkOptions<'a>,
) -> BarkPayload<'a> {
    let (device_key, device_keys) = if keys.len() == 1 {
        (Some(keys[0]), None)
    } else {
        (None, Some(keys.to_vec()))
    };
    BarkPayload {
        device_key,
        device_keys,
        title,
        body,
        copy: options.copy,
        group: options.group,
        level: options.level,
        ttl: options.ttl,
    }
}

#[derive(Deserialize)]
struct BarkEnvelope {
    #[serde(default)]
    code: Option<u16>,
    #[serde(default)]
    message: String,
    #[serde(default)]
    data: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct BarkBatchItem {
    code: u16,
    #[serde(default)]
    message: String,
}

/// 检查 HTTP 2xx 响应体中的业务错误与批量推送单设备失败。
///
/// `bark-worker` 批量推送（`device_keys`）在所有密钥通过白名单后统一返回 HTTP 200，
/// 单个设备的失败记录在 `data` 数组中，必须解析后判断，不能直接当成功。
fn check_bark_ok_body(body: &str) -> Result<(), String> {
    let Ok(envelope) = serde_json::from_str::<BarkEnvelope>(body) else {
        return Ok(());
    };
    if let Some(code) = envelope.code
        && !(200..=299).contains(&code)
    {
        let msg = envelope.message.trim();
        return Err(if msg.is_empty() {
            format!("Bark 返回错误码 {code}")
        } else {
            format!("Bark 返回错误码 {code}：{msg}")
        });
    }
    if let Some(serde_json::Value::Array(items)) = envelope.data
        && !items.is_empty()
        && let Ok(results) = items
            .into_iter()
            .map(serde_json::from_value::<BarkBatchItem>)
            .collect::<Result<Vec<_>, _>>()
    {
        let total = results.len();
        let failures: Vec<_> = results
            .into_iter()
            .filter(|item| !(200..=299).contains(&item.code))
            .collect();
        if !failures.is_empty() {
            let first = &failures[0];
            let msg = first.message.trim();
            let reason = if msg.is_empty() {
                format!("HTTP {}", first.code)
            } else {
                format!("{} {msg}", first.code)
            };
            let label = if failures.len() == total {
                "Bark 批量推送失败"
            } else {
                "Bark 批量推送部分失败"
            };
            return Err(format!("{label}（{}/{total}）：{reason}", failures.len()));
        }
    }
    Ok(())
}

fn format_bark_error(prefix: &str, resp: &HttpResponse) -> String {
    if let Ok(envelope) = serde_json::from_str::<BarkEnvelope>(&resp.body) {
        let msg = envelope.message.trim();
        if !msg.is_empty() {
            return format!("{prefix} HTTP {}：{msg}", resp.status);
        }
    }
    let detail = resp.detail();
    let short = html_error_summary(&detail)
        .unwrap_or_else(|| detail.trim().chars().take(160).collect());
    if short.is_empty() {
        format!("{prefix} HTTP {}", resp.status)
    } else {
        format!("{prefix} HTTP {}：{short}", resp.status)
    }
}

fn bark_json_request_init(body: &str) -> Result<RequestInit, String> {
    let headers = worker::Headers::new();
    headers
        .set("content-type", "application/json")
        .map_err(|_| "构造请求头失败".to_string())?;
    // 给一个干净、稳定的 UA。刻意不伪装成 `Mozilla/5.0`：
    // Worker 的出口 IP 与真实浏览器对不上，伪装反而可能被 Cloudflare 的
    // 浏览器签名校验（错误码 1010）拦掉。
    let _ = headers.set("user-agent", "MailFlare/1.0");
    let _ = headers.set("accept", "application/json, */*");
    let _ = headers.set("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");

    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(worker::wasm_bindgen::JsValue::from_str(body)));
    Ok(init)
}

/// 发送一条 Bark 消息。按模式走 Service Binding 或公网 HTTP，供验证码、测试与告警复用。
async fn send_bark_text(
    settings: &Settings,
    bark_service: Option<&Fetcher>,
    title: String,
    body: String,
    options: BarkOptions<'_>,
) -> ChannelResult {
    let keys = settings.bark_device_keys();
    if keys.is_empty() {
        return ChannelResult::Failed("Bark device key 未配置".into());
    }

    // 留一份原文：HTTP 模式下 POST 被中间层拦截时要拿它走 GET 重试。
    let (title_orig, body_orig) = (title.clone(), body.clone());
    let payload = build_bark_payload(&keys, title, body, options);
    let Ok(json_body) = serde_json::to_string(&payload) else {
        return ChannelResult::Failed("Bark 请求体序列化失败".into());
    };

    match settings.bark_mode {
        BarkMode::Binding => {
            let Some(fetcher) = bark_service else {
                return ChannelResult::Failed("Bark Service Binding（BARK）未绑定".into());
            };
            let init = match bark_json_request_init(&json_body) {
                Ok(init) => init,
                Err(e) => return ChannelResult::Failed(e),
            };
            match fetch_service_with_timeout(fetcher, BARK_BINDING_PUSH_URL, init, PUSH_TIMEOUT)
                .await
            {
                Ok(resp) if (200..=299).contains(&resp.status) => {
                    match check_bark_ok_body(&resp.body) {
                        Ok(()) => ChannelResult::Ok,
                        Err(e) => ChannelResult::Failed(e),
                    }
                }
                Ok(resp) => ChannelResult::Failed(format_bark_error("Bark 绑定调用返回", &resp)),
                Err(e) => ChannelResult::Failed(format!("Bark 绑定调用失败：{e}")),
            }
        }
        BarkMode::Http => {
            if !settings.bark_server_valid() {
                return ChannelResult::Failed("Bark 服务地址非法".into());
            }
            // 统一走 POST {server}/push：对长文本、多设备与特殊字符最安全。
            let Ok(url) = Url::parse(&format!("{}/push", settings.bark_server)) else {
                return ChannelResult::Failed("Bark 服务地址非法".into());
            };
            let init = match bark_json_request_init(&json_body) {
                Ok(init) => init,
                Err(e) => return ChannelResult::Failed(e),
            };
            match fetch_with_timeout(url, init, PUSH_TIMEOUT).await {
                Ok(resp) if (200..=299).contains(&resp.status) => {
                    match check_bark_ok_body(&resp.body) {
                        Ok(()) => ChannelResult::Ok,
                        Err(e) => ChannelResult::Failed(e),
                    }
                }
                // HTML 403 通常来自反向代理；GET 走另一条路由，只重试一次。
                Ok(resp) if resp.status == 403 && bark_should_retry_get(&resp.detail()) => {
                    console_log!("[mailflare] Bark POST 返回 HTML 403，降级为 GET 重试");
                    let retry =
                        send_bark_get(settings, &keys, &title_orig, &body_orig, options).await;
                    match retry {
                        ChannelResult::Failed(reason) => {
                            ChannelResult::Failed(format!("Bark POST 返回 HTTP 403；{reason}"))
                        }
                        other => other,
                    }
                }
                Ok(resp) => ChannelResult::Failed(format_bark_error("Bark 返回", &resp)),
                Err(e) => ChannelResult::Failed(e),
            }
        }
    }
}

fn bark_should_retry_get(detail: &str) -> bool {
    let detail = detail.to_ascii_lowercase();
    detail.contains("<!doctype")
        || detail.contains("<html")
        || detail.contains("[cf-mitigated=challenge]")
}

fn bark_get_url(
    server: &str,
    device_key: &str,
    title: &str,
    body: &str,
    options: BarkOptions<'_>,
) -> Result<Url, url::ParseError> {
    // 仅保留 RFC 3986 的 unreserved 字符，同时保留正文中的换行。
    // 文件名编码会放过 #，URL 路径构造器则会丢掉换行，均不适用于此处。
    let encode = |value: &str| {
        let mut encoded = String::with_capacity(value.len());
        for byte in value.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
                encoded.push(byte as char);
            } else {
                encoded.push_str(&format!("%{byte:02X}"));
            }
        }
        encoded
    };
    let mut url = Url::parse(&format!(
        "{}/{}/{}/{}",
        server,
        encode(device_key),
        encode(title),
        encode(body),
    ))?;
    if options.copy.is_some()
        || options.group.is_some()
        || options.level.is_some()
        || options.ttl.is_some()
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(copy) = options.copy {
            pairs.append_pair("copy", copy);
        }
        if let Some(group) = options.group {
            pairs.append_pair("group", group);
        }
        if let Some(level) = options.level {
            pairs.append_pair("level", level);
        }
        if let Some(ttl) = options.ttl {
            pairs.append_pair("ttl", &ttl.to_string());
        }
    }
    Ok(url)
}

/// Bark 的 GET 形式：`{server}/{device_key}/{title}/{body}`。
///
/// 作为 HTTP 模式下 POST 被中间层拦截时的备用通道。
async fn send_bark_get(
    settings: &Settings,
    keys: &[&str],
    title: &str,
    body: &str,
    options: BarkOptions<'_>,
) -> ChannelResult {
    for key in keys {
        let Ok(url) = bark_get_url(&settings.bark_server, key, title, body, options) else {
            return ChannelResult::Failed("Bark 服务地址非法".into());
        };

        let headers = worker::Headers::new();
        let _ = headers.set("user-agent", "MailFlare/1.0");
        let mut init = RequestInit::new();
        init.with_method(Method::Get).with_headers(headers);

        match fetch_with_timeout(url, init, PUSH_TIMEOUT).await {
            Ok(resp) if (200..=299).contains(&resp.status) => {
                if let Err(e) = check_bark_ok_body(&resp.body) {
                    return ChannelResult::Failed(format!("{e}（GET 重试）"));
                }
            }
            Ok(resp) => {
                return ChannelResult::Failed(format_bark_error(
                    "Bark（GET 重试）返回",
                    &resp,
                ));
            }
            Err(e) => return ChannelResult::Failed(format!("{e}（GET 重试）")),
        }
    }
    ChannelResult::Ok
}

/// 验证码的 Telegram 通知。
async fn push_telegram(ctx: &PushContext<'_>) -> ChannelResult {
    if !ctx.settings.telegram_enabled {
        return ChannelResult::Skipped;
    }
    send_telegram_text(ctx.settings, telegram_text(ctx)).await
}

/// 验证码的 Bark 通知。
async fn push_bark(ctx: &PushContext<'_>) -> ChannelResult {
    let s = ctx.settings;
    if !s.bark_enabled {
        return ChannelResult::Skipped;
    }

    let code = &ctx.email.code;
    send_bark_text(
        s,
        ctx.bark_service,
        format!("🔑 {} {}", code.label, code.value),
        format!("{}\n{}", short_sender(&ctx.email.sender), ctx.email.subject),
        BarkOptions {
            copy: Some(&code.value),
            group: Some(BARK_GROUP),
            level: Some(BARK_OTP_LEVEL),
            ttl: Some(BARK_OTP_TTL_SECS),
        },
    )
    .await
}

/// 测试推送用的文本。
///
/// 刻意复用真实格式（`🔑 验证码：xxx`），发出去看到的样子就是真邮件推送的样子；
/// 验证码用固定值，一眼能认出这是测试消息。
fn test_telegram_text() -> String {
    format!(
        "🔑 *{}：`{}`*\n\n*来自*：{}\n*主题*：{}",
        "验证码",
        "123456",
        escape_markdown_v2("MailFlare 测试"),
        escape_markdown_v2("这是一条测试推送，收到即表示配置正确")
    )
}

/// 测试推送：给每个已启用的渠道发一条固定消息，并回报各自结果。
///
/// 直接发送固定验证码，不进入收信通知队列；逐个返回结果，供设置页定位失败渠道。
pub async fn test_push(
    settings: &Settings,
    bark_service: Option<&Fetcher>,
) -> (ChannelResult, ChannelResult) {
    let telegram = if settings.telegram_enabled {
        send_telegram_text(settings, test_telegram_text()).await
    } else {
        ChannelResult::Skipped
    };
    let bark = if settings.bark_enabled {
        send_bark_text(
            settings,
            bark_service,
            "🔑 验证码 123456".to_string(),
            "MailFlare 测试推送\n收到即表示配置正确".to_string(),
            BarkOptions {
                copy: Some("123456"),
                group: Some(BARK_GROUP),
                level: Some(BARK_OTP_LEVEL),
                ttl: Some(BARK_OTP_TTL_SECS),
            },
        )
        .await
    } else {
        ChannelResult::Skipped
    };
    (telegram, bark)
}

/// 最近一次推送结果的持久化形态。
///
/// 存进 D1 后，设置页可以展示最近一次成功记录；失败原因只写 Worker 日志。
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PushLog {
    /// 秒级时间戳。
    pub at: i64,
    /// 触发的邮件主题，方便对上是哪一封。
    pub subject: String,
    pub code: String,
    /// 至少一个渠道成功，且所有已启用的渠道均成功。
    pub ok: bool,
}

/// 把一次推送的结果写进 D1（失败只记日志，不影响收信）。
pub async fn record_push_log(db: &worker::D1Database, log: &PushLog) {
    let Ok(json) = serde_json::to_string(log) else {
        return;
    };
    if let Err(e) = crate::config::put_raw(db, crate::config::keys::LAST_PUSH, &json).await {
        console_error!("[mailflare] 写入推送状态失败: {e:?}");
    }
}

/// 读取最近一次推送结果。
pub async fn load_push_log(db: &worker::D1Database) -> Option<PushLog> {
    let raw = crate::config::get_raw(db, crate::config::keys::LAST_PUSH)
        .await
        .ok()??;
    serde_json::from_str(&raw).ok()
}

pub async fn send_channel(ctx: &PushContext<'_>, channel: &str) -> ChannelResult {
    match channel {
        "telegram" => push_telegram(ctx).await,
        "bark" => push_bark(ctx).await,
        _ => ChannelResult::Skipped,
    }
}

// ===========================================================================
// 故障告警
// ===========================================================================

/// 收信失败的原因分类。
///
/// 分类的意义：告警消息里要让人一眼看出「是配置问题、容量问题还是后端故障」，
/// 而不是丢一段难读的 Debug 输出。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InboundFailure {
    /// 邮件体积超过「单封邮件上限」
    TooLarge,
    /// D1 或 R2 等后端写入异常
    StorageError,
}

impl InboundFailure {
    fn label(self) -> &'static str {
        match self {
            Self::TooLarge => "邮件过大",
            Self::StorageError => "存储异常",
        }
    }
}

/// 收信失败时推送一条告警，避免「静默丢信」。
pub async fn alert_inbound_failure(
    db: &worker::D1Database,
    bark_service: Option<&Fetcher>,
    failure: InboundFailure,
    detail: &str,
    envelope_from: &str,
    envelope_to: &str,
    raw_size: f64,
) {
    let settings = match crate::config::load_settings(db).await {
        Ok(s) => s,
        Err(e) => {
            console_error!("[mailflare] 告警失败：无法读取推送配置 {e:?}");
            return;
        }
    };
    if !settings.telegram_enabled && !settings.bark_enabled {
        return;
    }

    // 截断过长的错误信息，避免超出消息体上限。
    let detail = truncate_utf8(detail.to_string(), 400);
    let size_mb = raw_size / 1024.0 / 1024.0;

    let tg_text = format!(
        "*⚠️ MailFlare 收信告警*\n\n*类型*：{}\n*发件人*：{}\n*收件人*：{}\n*大小*：{:.2} MB\n\n*详情*：{}",
        escape_markdown_v2(failure.label()),
        escape_markdown_v2(envelope_from),
        escape_markdown_v2(envelope_to),
        size_mb,
        escape_markdown_v2(&detail),
    );
    let bark_body = format!(
        "{}\n发件人：{}\n大小：{:.2} MB\n{}",
        failure.label(),
        envelope_from,
        size_mb,
        detail
    );

    let (tg, bark) = futures_util::join!(
        async {
            if settings.telegram_enabled {
                send_telegram_text(&settings, truncate_utf8(tg_text, TG_TEXT_LIMIT)).await
            } else {
                ChannelResult::Skipped
            }
        },
        async {
            if settings.bark_enabled {
                send_bark_text(
                    &settings,
                    bark_service,
                    "⚠️ MailFlare 收信告警".to_string(),
                    bark_body,
                    BarkOptions {
                        copy: None,
                        group: Some(BARK_GROUP),
                        level: None,
                        ttl: None,
                    },
                )
                .await
            } else {
                ChannelResult::Skipped
            }
        }
    );

    for (name, result) in [("telegram", &tg), ("bark", &bark)] {
        match result {
            ChannelResult::Failed(msg) => {
                console_error!("[mailflare] {name} 告警推送失败：{msg}")
            }
            ChannelResult::Ok => console_log!("[mailflare] {name} 告警已发送：{}", failure.label()),
            ChannelResult::Skipped => {}
        }
    }
}

#[cfg(test)]
mod html_err {
    use super::html_error_summary;

    #[test]
    fn extracts_title_and_code() {
        // Cloudflare 1010 拦截页的典型结构。
        let html = r#"<!DOCTYPE html>
        <!--[if lt IE 7]> <html class="no-js ie6 oldie"> <![endif]-->
        <head><title>Access denied | api.day.app used Cloudflare to restrict access</title></head>
        <body><h1>Access denied</h1>
        <span class="cf-error-code">error code: 1010</span></body></html>"#;
        let got = html_error_summary(html).unwrap();
        println!("=> {got}");
        assert!(got.contains("Access denied"), "{got}");
        assert!(got.contains("1010"), "{got}");
    }

    #[test]
    fn returns_none_for_plain_text() {
        assert!(html_error_summary("{\"code\":400}").is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::otp::Code;
    use futures_util::FutureExt;

    #[test]
    fn disabled_channels_skip_test_push_without_network() {
        let (telegram, bark) = test_push(&Settings::default(), None)
            .now_or_never()
            .unwrap();
        assert!(matches!(telegram, ChannelResult::Skipped));
        assert!(matches!(bark, ChannelResult::Skipped));
    }

    #[test]
    fn bark_only_test_push_reports_missing_key() {
        let settings = Settings {
            bark_enabled: true,
            ..Default::default()
        };
        let (telegram, bark) = test_push(&settings, None).now_or_never().unwrap();
        assert!(matches!(telegram, ChannelResult::Skipped));
        assert!(matches!(bark, ChannelResult::Failed(message) if message.contains("device key")));
    }

    #[test]
    fn bark_binding_mode_fails_closed_when_binding_is_missing() {
        let settings = Settings {
            bark_enabled: true,
            bark_mode: BarkMode::Binding,
            bark_device_key: "phone-key".into(),
            ..Default::default()
        };
        let (telegram, bark) = test_push(&settings, None).now_or_never().unwrap();
        assert!(matches!(telegram, ChannelResult::Skipped));
        assert!(matches!(bark, ChannelResult::Failed(message) if message.contains("Service Binding")));
    }

    #[test]
    fn disabled_bark_skips_verification_push() {
        let settings = Settings::default();
        let mail = email();
        let result = push_bark(&ctx(&settings, &mail)).now_or_never().unwrap();
        assert!(matches!(result, ChannelResult::Skipped));
    }

    #[test]
    fn bark_payload_switches_between_single_and_batch_keys_with_otp_options() {
        let single = build_bark_payload(
            &["phone-key"],
            "🔑 验证码 482913".into(),
            "GitHub\nYour verification code".into(),
            BarkOptions {
                copy: Some("482913"),
                group: Some(BARK_GROUP),
                level: Some(BARK_OTP_LEVEL),
                ttl: Some(BARK_OTP_TTL_SECS),
            },
        );
        let single_json = serde_json::to_value(single).unwrap();
        assert_eq!(single_json["device_key"], "phone-key");
        assert!(single_json.get("device_keys").is_none());
        assert_eq!(single_json["copy"], "482913");
        assert_eq!(single_json["group"], "MailFlare");
        assert_eq!(single_json["level"], "timeSensitive");
        assert_eq!(single_json["ttl"], 600);

        let batch = build_bark_payload(
            &["phone-key", "watch-key"],
            "🔑 验证码 482913".into(),
            "GitHub\nYour verification code".into(),
            BarkOptions {
                copy: Some("482913"),
                group: Some(BARK_GROUP),
                level: Some(BARK_OTP_LEVEL),
                ttl: Some(BARK_OTP_TTL_SECS),
            },
        );
        let batch_json = serde_json::to_value(batch).unwrap();
        assert!(batch_json.get("device_key").is_none());
        assert_eq!(batch_json["device_keys"], serde_json::json!(["phone-key", "watch-key"]));
        assert_eq!(batch_json["copy"], "482913");
        assert_eq!(batch_json["group"], "MailFlare");
        assert_eq!(batch_json["level"], "timeSensitive");
        assert_eq!(batch_json["ttl"], 600);
    }

    #[test]
    fn bark_batch_response_detects_partial_and_total_failures() {
        assert!(check_bark_ok_body(r#"{"code":200,"message":"success"}"#).is_ok());
        assert!(
            check_bark_ok_body(
                r#"{"code":200,"message":"success","data":[{"code":200,"message":"success","device_key":"k1"},{"code":200,"message":"success","device_key":"k2"}]}"#
            )
            .is_ok()
        );
        let partial = check_bark_ok_body(
            r#"{"code":200,"message":"success","data":[{"code":200,"message":"success","device_key":"k1"},{"code":400,"message":"BadDeviceToken","device_key":"k2"}]}"#,
        )
        .unwrap_err();
        assert!(partial.contains("部分失败（1/2）"), "{partial}");
        assert!(partial.contains("BadDeviceToken"), "{partial}");

        let all_failed = check_bark_ok_body(
            r#"{"code":200,"message":"success","data":[{"code":400,"message":"not registered","device_key":"k1"}]}"#,
        )
        .unwrap_err();
        assert!(all_failed.contains("批量推送失败（1/1）"), "{all_failed}");
    }

    #[test]
    fn bark_get_encodes_path_components_and_preserves_server_prefix() {
        let url = bark_get_url(
            "https://example.com/bark",
            "key/with?reserved#chars",
            "验证码 /?#&%",
            "a\nb",
            BarkOptions::default(),
        )
        .unwrap();
        assert_eq!(url.host_str(), Some("example.com"));
        assert!(url.query().is_none());
        assert!(url.fragment().is_none());
        assert_eq!(
            url.path(),
            "/bark/key%2Fwith%3Freserved%23chars/%E9%AA%8C%E8%AF%81%E7%A0%81%20%2F%3F%23%26%25/a%0Ab"
        );

        let with_opts = bark_get_url(
            "https://example.com/bark",
            "phone-key",
            "🔑 验证码 482913",
            "GitHub\nLogin",
            BarkOptions {
                copy: Some("482913"),
                group: Some(BARK_GROUP),
                level: Some(BARK_OTP_LEVEL),
                ttl: Some(BARK_OTP_TTL_SECS),
            },
        )
        .unwrap();
        let pairs: Vec<_> = with_opts.query_pairs().into_owned().collect();
        assert_eq!(
            pairs,
            vec![
                ("copy".into(), "482913".into()),
                ("group".into(), "MailFlare".into()),
                ("level".into(), "timeSensitive".into()),
                ("ttl".into(), "600".into()),
            ]
        );
    }

    #[test]
    fn bark_retries_html_blocks_but_not_api_errors() {
        assert!(bark_should_retry_get(
            "<!DOCTYPE html><title>Access denied</title>"
        ));
        assert!(bark_should_retry_get(
            "<!doctype html><html>Forbidden</html>"
        ));
        assert!(bark_should_retry_get("<HTML>Forbidden</HTML>"));
        assert!(bark_should_retry_get(" [cf-mitigated=challenge]"));
        assert!(!bark_should_retry_get(
            r#"{"code":403,"message":"invalid key"}"#
        ));
    }

    fn email() -> PushEmail {
        PushEmail {
            sender: "GitHub <noreply@github.com>".into(),
            subject: "Your verification code".into(),
            code: Code {
                value: "482913".into(),
                label: "验证码",
            },
        }
    }

    fn ctx<'a>(settings: &'a Settings, email: &'a PushEmail) -> PushContext<'a> {
        PushContext {
            settings,
            email,
            bark_service: None,
        }
    }

    #[test]
    fn telegram_puts_code_first() {
        let settings = Settings::default();
        let mail = email();
        let text = telegram_text(&ctx(&settings, &mail));
        let code_at = text.find("482913").expect("应包含验证码");
        let from_at = text.find("来自").expect("应包含来源");
        assert!(code_at < from_at, "验证码应置顶: {text}");
    }

    #[test]
    fn telegram_carries_no_body_preview() {
        // 验证码通知只做定位，不搬运正文。
        let settings = Settings::default();
        let text = telegram_text(&ctx(&settings, &email()));
        assert!(!text.contains("新邮件"), "不应再有普通邮件标题");
    }

    #[test]
    fn code_is_markdown_escaped() {
        let settings = Settings::default();
        // 下划线属于 MarkdownV2 保留字符，必须被转义，否则 Telegram 会拒收。
        let mut mail = email();
        mail.code = Code {
            value: "AB_12".into(),
            label: "验证码",
        };
        let text = telegram_text(&ctx(&settings, &mail));
        assert!(text.contains("AB\\_12"), "实际: {text}");
    }
}

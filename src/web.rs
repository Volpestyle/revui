use crate::mrs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Request, Response, Server};

const RUNS: [&str; 10] = ["json", "list", "state", "publish", "prompt", "fetch", "threads", "agent", "tree", "open"];
const DEFAULT_PORT: u16 = 4319;
const PORT_SPAN: u16 = 20;
const SHELL_HTML: &str = include_str!("web_shell.html");
const SSE_PING: Duration = Duration::from_secs(15);

#[derive(Debug, PartialEq, Eq)]
pub struct WebArgs {
    pub target: Option<String>,
    pub open: bool,
    pub daemon: bool,
}

pub fn parse_args(args: &[String]) -> Result<WebArgs, String> {
    let mut target = None;
    let mut open = false;
    let mut daemon = false;
    for arg in args {
        match arg.as_str() {
            "--open" => open = true,
            "--daemon" => daemon = true,
            flag if flag.starts_with("--") => return Err(format!("unknown flag: {flag}\nusage: revui web [--open] [<dir | mr url>]")),
            _ if target.is_some() => return Err("usage: revui web [--open] [<dir | mr url>]".into()),
            _ => target = Some(arg.clone()),
        }
    }
    if open && daemon {
        return Err("cannot combine --open and --daemon".into());
    }
    Ok(WebArgs { target, open, daemon })
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
struct TabState {
    #[serde(default)]
    tabs: Vec<String>,
    #[serde(default)]
    active: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
struct TabMeta {
    dir: String,
    slug: Option<String>,
    route: String,
    label: String,
    repo: String,
    reference: String,
    title: String,
    author: String,
    when: String,
    working: String,
    items: usize,
    blockers: usize,
    fixes: usize,
    marked: usize,
    drafts: usize,
    done: Option<String>,
    url: String,
}

struct TabHub {
    state: TabState,
    version: u64,
    clients: usize,
    allowed: Vec<PathBuf>,
}

struct Context {
    dist: PathBuf,
    fonts: Option<PathBuf>,
    data_dir: PathBuf,
    hosts: [String; 2],
    boot: String,
    cli_token: Option<String>,
    hub: Arc<(Mutex<TabHub>, Condvar)>,
}

struct ClientGuard {
    hub: Arc<(Mutex<TabHub>, Condvar)>,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        if let Ok(mut hub) = self.hub.0.lock() {
            hub.clients = hub.clients.saturating_sub(1);
        }
    }
}

fn kind(path: &Path) -> &'static str {
    match path.extension().and_then(|kind| kind.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "json" => "application/json",
        "ttf" => "font/ttf",
        _ => "text/plain; charset=utf-8",
    }
}

fn reply(request: Request, status: u16, kind: &str, body: Vec<u8>) {
    let header = Header::from_bytes("content-type", kind).expect("a content type");
    let sniff = Header::from_bytes("x-content-type-options", "nosniff").expect("a header");
    let _ = request.respond(Response::from_data(body).with_status_code(status).with_header(header).with_header(sniff));
}

fn reply_cached(request: Request, status: u16, kind: &str, body: Vec<u8>) {
    let header = Header::from_bytes("content-type", kind).expect("a content type");
    let sniff = Header::from_bytes("x-content-type-options", "nosniff").expect("a header");
    let cache = Header::from_bytes("cache-control", "public, max-age=86400").expect("a header");
    let _ = request.respond(Response::from_data(body).with_status_code(status).with_header(header).with_header(sniff).with_header(cache));
}

fn param(url: &str, name: &str) -> Option<String> {
    let value = url.split_once('?')?.1.split('&').find_map(|pair| pair.strip_prefix(&format!("{name}=")))?;
    Some(decode(value))
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let (mut out, mut at) = (Vec::new(), 0);
    while at < bytes.len() {
        match (bytes[at], bytes.get(at + 1..at + 3).and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok())) {
            (b'%', Some(byte)) => (out.push(byte), at += 3).1,
            (byte, _) => (out.push(byte), at += 1).1,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn inside(root: &Path, path: &str) -> Option<PathBuf> {
    let (root, full) = (root.canonicalize().ok()?, root.join(path).canonicalize().ok()?);
    (full.starts_with(&root) && full.is_file()).then_some(full)
}

fn resolve_slug_in(data_dir: &Path, slug: &str) -> Option<PathBuf> {
    if slug.is_empty() || slug == "." || slug == ".." || slug.contains(['/', '\\', '\0']) {
        return None;
    }
    let kept = data_dir.canonicalize().ok()?;
    let found = kept.join(slug).canonicalize().ok()?;
    (found.starts_with(&kept) && found != kept && found.is_dir()).then_some(found)
}

fn resolve_bundle_in(data_dir: &Path, allowed: &[PathBuf], asked: Option<String>) -> Option<PathBuf> {
    let asked = PathBuf::from(asked?).canonicalize().ok()?;
    if !asked.is_dir() {
        return None;
    }
    let kept = data_dir.canonicalize().ok();
    let permitted = allowed.contains(&asked) || kept.is_some_and(|kept| asked.starts_with(&kept) && asked != kept);
    permitted.then_some(asked)
}

fn slug_for_in(data_dir: &Path, dir: &Path) -> Option<String> {
    let dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    let kept = data_dir.canonicalize().ok()?;
    (dir.parent() == Some(kept.as_path())).then(|| dir.file_name().and_then(|name| name.to_str()).map(String::from)).flatten()
}

fn route_for_in(data_dir: &Path, dir: &Path) -> String {
    if let Some(slug) = slug_for_in(data_dir, dir) {
        return format!("/r/{}", crate::url_encode(&slug));
    }
    let dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    format!("/?dir={}", crate::url_encode(&dir.to_string_lossy()))
}

fn since(then: SystemTime) -> String {
    match then.elapsed().map_or(0, |passed| passed.as_secs()) {
        seconds if seconds < 90 => "just now".to_string(),
        seconds if seconds < 3_600 => format!("{}m ago", seconds / 60),
        seconds if seconds < 86_400 => format!("{}h ago", seconds / 3_600),
        seconds => format!("{}d ago", seconds / 86_400),
    }
}

fn item_kind(item: &serde_json::Value) -> &str {
    let kind = item["kind"].as_str().unwrap_or("");
    let severity = item["severity"].as_str().unwrap_or("");
    if kind == "finding" && !severity.is_empty() { severity } else { kind }
}

fn bundle_summary(data_dir: &Path, dir: &Path) -> (bool, Option<SystemTime>, TabMeta) {
    let canon = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    let read_json = |name: &str| std::fs::read_to_string(canon.join(name)).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let review = read_json("review.json").unwrap_or_default();
    let state = read_json("state.json").unwrap_or_default();
    let source = &review["sources"][0];
    let text = |value: &serde_json::Value| value.as_str().unwrap_or("").trim().to_string();
    let full_repo = text(&source["repo"]);
    let repo = full_repo.rsplit('/').next().unwrap_or("").to_string();
    let reference = text(&source["reference"]);
    let title = text(&review["title"]);
    let author = text(&source["author"]);
    let url = text(&source["url"]);
    let working = text(&review["working"]);
    let guide = review["sections"].as_array().is_some_and(|sections| !sections.is_empty());
    let items_arr = review["items"].as_array();
    let items = items_arr.map_or(0, Vec::len);
    let blockers = items_arr.into_iter().flatten().filter(|item| item_kind(item) == "blocker").count();
    let fixes = items_arr.into_iter().flatten().filter(|item| item_kind(item) == "fix").count();
    let marked = state["verdicts"].as_object().map_or(0, |verdicts| verdicts.len());
    let drafts = state["notes"].as_array().into_iter().flatten().filter(|note| note["posted"] != true).count();
    let done = state["finished"]["how"].as_str().map(String::from);
    let touched = ["review.json", "state.json", "session.json"].iter().filter_map(|name| std::fs::metadata(canon.join(name)).and_then(|m| m.modified()).ok()).max();
    let when = touched.map(since).unwrap_or_default();
    let label = match (repo.is_empty(), reference.is_empty()) {
        (false, false) => format!("{repo} {reference}"),
        (true, false) => reference.clone(),
        _ if !title.is_empty() => title.chars().take(28).collect(),
        _ => canon.file_name().and_then(|n| n.to_str()).unwrap_or("review").to_string(),
    };
    let meta = TabMeta {
        dir: canon.to_string_lossy().into_owned(),
        slug: slug_for_in(data_dir, &canon),
        route: route_for_in(data_dir, &canon),
        label,
        repo,
        reference,
        title,
        author,
        when,
        working,
        items,
        blockers,
        fixes,
        marked,
        drafts,
        done,
        url,
    };
    (guide, touched, meta)
}

fn bundles_in(data_dir: &Path) -> Vec<TabMeta> {
    let mut rows: Vec<(bool, SystemTime, TabMeta)> = std::fs::read_dir(data_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_dir() || !path.join("review.json").is_file() {
                return None;
            }
            let (guide, touched, meta) = bundle_summary(data_dir, &path);
            Some((guide, touched.unwrap_or(UNIX_EPOCH), meta))
        })
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse((row.0, row.1)));
    let mut kept: Vec<(SystemTime, TabMeta)> = Vec::new();
    for (_, touched, meta) in rows {
        match kept.iter_mut().find(|(_, other)| !meta.url.is_empty() && other.url == meta.url) {
            Some((other_touched, _)) => *other_touched = (*other_touched).max(touched),
            None => kept.push((touched, meta)),
        }
    }
    kept.sort_by_key(|row| std::cmp::Reverse(row.0));
    kept.into_iter().map(|(_, meta)| meta).collect()
}

fn tabs_file(data_dir: &Path) -> PathBuf {
    data_dir.join("tabs.json")
}

fn token_file(data_dir: &Path) -> PathBuf {
    data_dir.join(".web-token")
}

fn random_hex() -> String {
    let mut buf = [0u8; 16];
    let ok = std::fs::File::open("/dev/urandom").and_then(|mut file| file.read_exact(&mut buf)).is_ok();
    if !ok {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let pid = std::process::id() as u128;
        let mixed = nanos ^ (pid << 64) ^ 0x9e37_79b9_7f4a_7c15;
        buf = mixed.to_le_bytes();
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn write_token(data_dir: &Path, token: &str) {
    let _ = std::fs::create_dir_all(data_dir);
    let path = token_file(data_dir);
    if std::fs::write(&path, token).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
}

fn read_token(data_dir: &Path) -> Option<String> {
    std::fs::read_to_string(token_file(data_dir)).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn token_matches(expected: Option<&str>, got: Option<&str>) -> bool {
    match (expected, got) {
        (Some(a), Some(b)) if a.len() == b.len() && !a.is_empty() => a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0,
        _ => false,
    }
}

fn load_tabs(data_dir: &Path, allowed: &[PathBuf]) -> TabState {
    let raw = std::fs::read_to_string(tabs_file(data_dir)).ok().and_then(|s| serde_json::from_str::<TabState>(&s).ok()).unwrap_or_default();
    let mut tabs = Vec::new();
    for entry in raw.tabs {
        if let Some(resolved) = resolve_bundle_in(data_dir, allowed, Some(entry)) {
            let s = resolved.to_string_lossy().into_owned();
            if !tabs.contains(&s) {
                tabs.push(s);
            }
        }
    }
    let active = raw.active.and_then(|a| resolve_bundle_in(data_dir, allowed, Some(a))).map(|p| p.to_string_lossy().into_owned()).filter(|a| tabs.contains(a));
    TabState { tabs, active }
}

fn save_tabs(data_dir: &Path, state: &TabState) {
    if !data_dir.is_dir() && std::fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_string_pretty(state) else { return };
    let tmp = data_dir.join(format!(".tabs.json.tmp.{}", std::process::id()));
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, tabs_file(data_dir));
    }
}

fn prune_tabs(hub: &mut TabHub, data_dir: &Path) -> bool {
    let before = hub.state.clone();
    hub.state.tabs.retain(|dir| resolve_bundle_in(data_dir, &hub.allowed, Some(dir.clone())).is_some());
    if let Some(active) = &hub.state.active
        && !hub.state.tabs.contains(active)
    {
        hub.state.active = hub.state.tabs.last().cloned();
    }
    if hub.state != before {
        hub.version += 1;
        save_tabs(data_dir, &hub.state);
        true
    } else {
        false
    }
}

fn open_tab_in(hub: &mut TabHub, data_dir: &Path, dir: PathBuf, activate: bool) -> String {
    let s = dir.to_string_lossy().into_owned();
    let mut changed = false;
    if !hub.state.tabs.contains(&s) {
        hub.state.tabs.push(s.clone());
        changed = true;
    }
    if activate && hub.state.active.as_deref() != Some(s.as_str()) {
        hub.state.active = Some(s.clone());
        changed = true;
    }
    if changed {
        hub.version += 1;
        save_tabs(data_dir, &hub.state);
    }
    s
}

fn activate_tab_in(hub: &mut TabHub, data_dir: &Path, dir: Option<PathBuf>) {
    match dir {
        Some(path) => {
            open_tab_in(hub, data_dir, path, true);
        }
        None => {
            if hub.state.active.is_some() {
                hub.state.active = None;
                hub.version += 1;
                save_tabs(data_dir, &hub.state);
            }
        }
    }
}

fn close_tab_in(hub: &mut TabHub, data_dir: &Path, target: &str) {
    let canon = PathBuf::from(target).canonicalize().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| target.to_string());
    let Some(pos) = hub.state.tabs.iter().position(|t| t == target || t == &canon) else { return };
    let removed = hub.state.tabs.remove(pos);
    if hub.state.active.as_deref() == Some(removed.as_str()) {
        hub.state.active = hub.state.tabs.get(pos).or_else(|| pos.checked_sub(1).and_then(|i| hub.state.tabs.get(i))).cloned();
    }
    hub.version += 1;
    save_tabs(data_dir, &hub.state);
}

fn tabs_snapshot(ctx: &Context) -> serde_json::Value {
    let (tabs, active, version, clients) = {
        let mut hub = ctx.hub.0.lock().expect("hub lock");
        if prune_tabs(&mut hub, &ctx.data_dir) {
            ctx.hub.1.notify_all();
        }
        (hub.state.tabs.clone(), hub.state.active.clone(), hub.version, hub.clients)
    };
    let metas: Vec<TabMeta> = tabs.iter().map(|dir| bundle_summary(&ctx.data_dir, Path::new(dir)).2).collect();
    serde_json::json!({
        "tabs": metas,
        "active": active,
        "version": version,
        "boot": ctx.boot,
        "clients": clients,
    })
}

fn run(args: &[String], input: Option<&str>) -> serde_json::Value {
    let ran = (|| {
        let mut child = Command::new(std::env::current_exe().ok()?).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
        if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input) {
            let _ = stdin.write_all(input.as_bytes());
        }
        child.wait_with_output().ok()
    })();
    match ran {
        Some(out) => {
            let said = String::from_utf8_lossy(&out.stderr);
            let problem = said.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("").trim().to_string();
            serde_json::json!({ "ok": out.status.success(), "out": String::from_utf8_lossy(&out.stdout), "problem": problem })
        }
        None => serde_json::json!({ "ok": false, "out": "", "problem": "revui could not run" }),
    }
}

fn handle_sse(request: Request, ctx: &Context) {
    let mut writer = request.into_writer();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n";
    if writer.write_all(head.as_bytes()).is_err() || writer.flush().is_err() {
        return;
    }
    let mut last_version = {
        let mut hub = ctx.hub.0.lock().expect("hub lock");
        hub.clients += 1;
        hub.version
    };
    let _guard = ClientGuard { hub: Arc::clone(&ctx.hub) };
    let initial = tabs_snapshot(ctx);
    if write!(writer, "event: tabs\ndata: {initial}\n\n").is_err() || writer.flush().is_err() {
        return;
    }
    loop {
        let next_version = {
            let lock = ctx.hub.0.lock().expect("hub lock");
            let (guard, _) = ctx.hub.1.wait_timeout_while(lock, SSE_PING, |hub| hub.version == last_version).expect("cvar wait");
            guard.version
        };
        if next_version != last_version {
            last_version = next_version;
            let payload = tabs_snapshot(ctx);
            if write!(writer, "event: tabs\ndata: {payload}\n\n").is_err() || writer.flush().is_err() {
                break;
            }
        } else if writer.write_all(b": ping\n\n").is_err() || writer.flush().is_err() {
            break;
        }
    }
}

fn handle(mut request: Request, ctx: &Context) {
    let header = |name: &str| request.headers().iter().find(|header| header.field.as_str().as_str().eq_ignore_ascii_case(name)).map(|header| header.value.as_str().to_string());
    let host = header("host").unwrap_or_default();
    let get = *request.method() == Method::Get;
    let trusted = ctx.hosts.contains(&host) && (get || (header("origin").as_deref() == Some(&format!("http://{host}")) && header("content-type").is_some_and(|kind| kind.starts_with("application/json"))));
    let whole = request.url().to_string();
    let path = decode(whole.split('?').next().unwrap_or("/"));
    if !trusted {
        reply(request, 403, "text/plain", b"forbidden".to_vec());
        return;
    }
    let allowed = || ctx.hub.0.lock().expect("hub lock").allowed.clone();
    match (get, path.as_str()) {
        (true, "/api/ping") => reply(request, 200, "text/plain; charset=utf-8", b"revui".to_vec()),
        (true, "/api/dir") => {
            if let Some(slug) = param(&whole, "slug") {
                match resolve_slug_in(&ctx.data_dir, &slug) {
                    Some(found) => reply(request, 200, "text/plain; charset=utf-8", found.to_string_lossy().into_owned().into_bytes()),
                    None => reply(request, 404, "text/plain", b"not found".to_vec()),
                }
            } else if let Some(asked) = param(&whole, "dir") {
                match resolve_bundle_in(&ctx.data_dir, &allowed(), Some(asked)) {
                    Some(found) => reply(request, 200, "text/plain; charset=utf-8", found.to_string_lossy().into_owned().into_bytes()),
                    None => reply(request, 404, "text/plain", b"not found".to_vec()),
                }
            } else {
                let default = allowed().first().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
                reply(request, 200, "text/plain; charset=utf-8", default.into_bytes());
            }
        }
        (true, "/api/route") => match resolve_bundle_in(&ctx.data_dir, &allowed(), param(&whole, "dir")) {
            Some(found) => reply(request, 200, "text/plain; charset=utf-8", route_for_in(&ctx.data_dir, &found).into_bytes()),
            None => reply(request, 404, "text/plain", b"not found".to_vec()),
        },
        (true, "/api/stamp") => {
            let newest = resolve_bundle_in(&ctx.data_dir, &allowed(), param(&whole, "dir"))
                .and_then(|bundle| ["review.json", "state.json", "threads.json"].iter().filter_map(|name| std::fs::metadata(bundle.join(name)).and_then(|file| file.modified()).ok()).max());
            reply(request, 200, "text/plain", format!("{newest:?}").into_bytes());
        }
        (true, "/api/tabs") => {
            let payload = tabs_snapshot(ctx);
            reply(request, 200, "application/json", payload.to_string().into_bytes());
        }
        (true, "/api/tabs/events") => handle_sse(request, ctx),
        (true, "/api/bundles") => {
            let payload = serde_json::to_vec(&bundles_in(&ctx.data_dir)).unwrap_or_else(|_| b"[]".to_vec());
            reply(request, 200, "application/json", payload);
        }
        (false, "/api/tabs/open") => {
            let is_cli = token_matches(ctx.cli_token.as_deref(), header("x-revui-token").as_deref());
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let asked: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
            let activate = asked["activate"].as_bool().unwrap_or(true);
            let resolved = if let Some(slug) = asked["slug"].as_str() {
                resolve_slug_in(&ctx.data_dir, slug)
            } else if let Some(dir) = asked["dir"].as_str() {
                let mut found = resolve_bundle_in(&ctx.data_dir, &allowed(), Some(dir.to_string()));
                if found.is_none()
                    && is_cli
                    && let Ok(canon) = PathBuf::from(dir).canonicalize()
                    && canon.is_dir()
                {
                    let mut hub = ctx.hub.0.lock().expect("hub lock");
                    if !hub.allowed.contains(&canon) {
                        hub.allowed.push(canon.clone());
                    }
                    found = Some(canon);
                }
                found
            } else {
                None
            };
            let Some(dir) = resolved else {
                reply(request, 404, "text/plain", b"not found".to_vec());
                return;
            };
            let route = route_for_in(&ctx.data_dir, &dir);
            {
                let mut hub = ctx.hub.0.lock().expect("hub lock");
                open_tab_in(&mut hub, &ctx.data_dir, dir, activate);
                ctx.hub.1.notify_all();
            }
            let mut payload = tabs_snapshot(ctx);
            payload["route"] = serde_json::Value::String(route);
            reply(request, 200, "application/json", payload.to_string().into_bytes());
        }
        (false, "/api/tabs/activate") => {
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let asked: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
            let target = match asked.get("dir") {
                Some(serde_json::Value::String(dir)) => match resolve_bundle_in(&ctx.data_dir, &allowed(), Some(dir.clone())) {
                    Some(found) => Some(found),
                    None => {
                        reply(request, 404, "text/plain", b"not found".to_vec());
                        return;
                    }
                },
                Some(serde_json::Value::Null) | None => None,
                _ => {
                    reply(request, 400, "text/plain", b"bad request".to_vec());
                    return;
                }
            };
            {
                let mut hub = ctx.hub.0.lock().expect("hub lock");
                activate_tab_in(&mut hub, &ctx.data_dir, target);
                ctx.hub.1.notify_all();
            }
            let payload = tabs_snapshot(ctx);
            reply(request, 200, "application/json", payload.to_string().into_bytes());
        }
        (false, "/api/tabs/close") => {
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let asked: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
            if let Some(dir) = asked["dir"].as_str() {
                let mut hub = ctx.hub.0.lock().expect("hub lock");
                close_tab_in(&mut hub, &ctx.data_dir, dir);
                ctx.hub.1.notify_all();
            }
            let payload = tabs_snapshot(ctx);
            reply(request, 200, "application/json", payload.to_string().into_bytes());
        }
        (false, "/api/run") => {
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let asked: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
            let args: Vec<String> = asked["args"].as_array().into_iter().flatten().filter_map(|arg| arg.as_str().map(String::from)).collect();
            let answer = match args.first().is_some_and(|first| RUNS.contains(&first.as_str())) {
                true => run(&args, asked["input"].as_str()),
                false => serde_json::json!({ "ok": false, "out": "", "problem": "not something the page may run" }),
            };
            reply(request, 200, "application/json", answer.to_string().into_bytes());
        }
        (true, file) if file.starts_with("/bundle/") => match resolve_bundle_in(&ctx.data_dir, &allowed(), param(&whole, "dir")).and_then(|bundle| inside(&bundle, &file["/bundle/".len()..])) {
            Some(found) => reply(request, 200, kind(&found), std::fs::read(&found).unwrap_or_default()),
            None => reply(request, 404, "text/plain", b"not found".to_vec()),
        },
        (true, file) if file.starts_with("/_shell/fonts/") => match ctx.fonts.as_deref().and_then(|dir| inside(dir, &file["/_shell/fonts/".len()..])) {
            Some(found) => reply_cached(request, 200, kind(&found), std::fs::read(&found).unwrap_or_default()),
            None => reply(request, 404, "text/plain", b"not found".to_vec()),
        },
        (true, file) => {
            let index = ctx.dist.join("index.html").canonicalize().ok();
            let static_asset = inside(&ctx.dist, file.trim_start_matches('/')).filter(|found| Some(found) != index.as_ref());
            if let Some(found) = static_asset {
                reply(request, 200, kind(&found), std::fs::read(&found).unwrap_or_default());
            } else if param(&whole, "embed").as_deref() == Some("1") {
                reply(request, 200, "text/html; charset=utf-8", std::fs::read(ctx.dist.join("index.html")).unwrap_or_default());
            } else {
                reply(request, 200, "text/html; charset=utf-8", SHELL_HTML.as_bytes().to_vec());
            }
        }
        _ => reply(request, 404, "text/plain", b"not found".to_vec()),
    }
}

fn dist_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("gpu/dist");
    if !dist.join("index.html").exists() {
        return Err(format!("revui web serves the interface built at {}, and it is not there. From a checkout of revui: cd gpu && trunk build --release", dist.display()).into());
    }
    Ok(dist)
}

fn fonts_dir(dist: &Path) -> Option<PathBuf> {
    let candidate = dist.parent().map(|parent| parent.join("fonts")).unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("gpu/fonts"));
    candidate.is_dir().then_some(candidate)
}

fn configured_port() -> u16 {
    std::env::var("PORT").ok().and_then(|port| port.parse().ok()).unwrap_or(DEFAULT_PORT)
}

fn resolve_target(named: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let dir = if named.starts_with("http://") || named.starts_with("https://") { mrs::fetch(named)? } else { PathBuf::from(named) };
    let dir = dir.canonicalize().map_err(|e| format!("{}: {e}", dir.display()))?;
    if !dir.is_dir() {
        return Err(format!("{}: not a directory", dir.display()).into());
    }
    Ok(dir)
}

fn http_request(port: u16, method: &str, path: &str, body: Option<&str>, token: Option<&str>) -> Option<(u16, String)> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(payload) = body {
        req.push_str(&format!("Origin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n", payload.len()));
    }
    if let Some(tok) = token {
        req.push_str(&format!("X-Revui-Token: {tok}\r\n"));
    }
    req.push_str("\r\n");
    if let Some(payload) = body {
        req.push_str(payload);
    }
    stream.write_all(req.as_bytes()).ok()?;
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    let (head, resp_body) = response.split_once("\r\n\r\n")?;
    let status: u16 = head.lines().next()?.split_whitespace().nth(1)?.parse().ok()?;
    Some((status, resp_body.to_string()))
}

fn ping(port: u16) -> bool {
    matches!(http_request(port, "GET", "/api/ping", None, None), Some((200, body)) if body.trim() == "revui")
}

fn notify_open(port: u16, data_dir: &Path, dir: &Path) -> Option<(usize, String)> {
    let token = read_token(data_dir);
    let body = serde_json::json!({ "dir": dir.to_string_lossy(), "activate": true }).to_string();
    let (status, resp) = http_request(port, "POST", "/api/tabs/open", Some(&body), token.as_deref())?;
    if status != 200 {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(&resp).ok()?;
    let clients = val["clients"].as_u64().unwrap_or(0) as usize;
    let route = val["route"].as_str().map(String::from).unwrap_or_else(|| route_for_in(data_dir, dir));
    Some((clients, route))
}

fn query_active_tab(port: u16) -> Option<(usize, String)> {
    let (status, resp) = http_request(port, "GET", "/api/tabs", None, None)?;
    if status != 200 {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(&resp).ok()?;
    let clients = val["clients"].as_u64().unwrap_or(0) as usize;
    let active = val["active"].as_str();
    let route = active
        .and_then(|dir| val["tabs"].as_array()?.iter().find(|t| t["dir"].as_str() == Some(dir)))
        .and_then(|tab| tab["route"].as_str())
        .unwrap_or("/")
        .to_string();
    Some((clients, route))
}

fn ensure_daemon(extra_dir: Option<&Path>) -> Result<u16, Box<dyn std::error::Error>> {
    let first = configured_port();
    for port in first..first.saturating_add(PORT_SPAN) {
        if ping(port) {
            return Ok(port);
        }
    }
    let port = (first..first.saturating_add(PORT_SPAN)).find(|&port| TcpListener::bind(("127.0.0.1", port)).is_ok()).ok_or("no free port to serve on")?;
    let exe = std::env::current_exe()?;
    let mut cmd = Command::new(exe);
    cmd.args(["web", "--daemon"]);
    if let Some(dir) = extra_dir {
        cmd.arg(dir);
    }
    cmd.env("PORT", port.to_string()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if ping(port) {
            return Ok(port);
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    Err(format!("revui web daemon did not respond on 127.0.0.1:{port}").into())
}

fn herdr_pane(json: &str, terminal_id: &str) -> Option<String> {
    let data: serde_json::Value = serde_json::from_str(json).ok()?;
    for space in data["spaces"].as_array()? {
        for tab in space["tabs"].as_array().into_iter().flatten() {
            for term in tab["terminals"].as_array().into_iter().flatten() {
                if term["terminal"].as_str() == Some(terminal_id)
                    && let Some(pane) = term["pane"].as_str().filter(|pane| !pane.is_empty())
                {
                    return Some(pane.to_string());
                }
            }
        }
    }
    None
}

fn herdr_tab_has_origin(json: &str, terminal_id: &str, port: u16) -> bool {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(json) else { return false };
    let prefixes = [format!("http://127.0.0.1:{port}"), format!("http://localhost:{port}")];
    let matches_origin = |url: &str| {
        prefixes.iter().any(|prefix| url == prefix || url.starts_with(&format!("{prefix}/")) || url.starts_with(&format!("{prefix}?")))
    };
    for space in data["spaces"].as_array().into_iter().flatten() {
        for tab in space["tabs"].as_array().into_iter().flatten() {
            let has_term = tab["terminals"].as_array().into_iter().flatten().any(|term| term["terminal"].as_str() == Some(terminal_id));
            if has_term {
                return tab["browsers"].as_array().into_iter().flatten().any(|browser| browser["url"].as_str().is_some_and(matches_origin));
            }
        }
    }
    false
}

fn herdr_ls() -> Option<String> {
    let in_herdr = std::env::var("HERDR_BROWSER").ok().filter(|v| !v.is_empty()).is_some();
    let term_id = std::env::var("HC_TERMINAL_ID").ok().filter(|v| !v.is_empty());
    if !in_herdr && term_id.is_none() {
        return None;
    }
    let on_path = Command::new("sh").args(["-c", "command -v herdr-browser >/dev/null"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
    if !on_path {
        return None;
    }
    let out = Command::new("herdr-browser").arg("ls").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

fn should_open_browser(port: u16, clients: usize) -> bool {
    if std::env::var("REVUI_NO_OPEN").ok().filter(|v| !v.is_empty()).is_some() {
        return false;
    }
    if clients == 0 {
        return true;
    }
    if let Some(term_id) = std::env::var("HC_TERMINAL_ID").ok().filter(|v| !v.is_empty())
        && let Some(ls) = herdr_ls()
    {
        return !herdr_tab_has_origin(&ls, &term_id, port);
    }
    false
}

fn open_in_herdr(url: &str) -> bool {
    let in_herdr = std::env::var("HERDR_BROWSER").ok().filter(|v| !v.is_empty()).is_some();
    let term_id = std::env::var("HC_TERMINAL_ID").ok().filter(|v| !v.is_empty());
    if !in_herdr && term_id.is_none() {
        return false;
    }
    let on_path = Command::new("sh").args(["-c", "command -v herdr-browser >/dev/null"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
    if !on_path {
        return false;
    }
    let pane = term_id.and_then(|id| {
        let out = Command::new("herdr-browser").arg("ls").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned()).and_then(|json| herdr_pane(&json, &id))
    });
    let mut cmd = Command::new("herdr-browser");
    cmd.args(["do", "browser.open", "--profile", "agent", "--url", url, "--place", "right"]);
    if let Some(pane) = pane {
        cmd.args(["--pane", &pane]);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().is_ok()
}

fn open_url(url: &str) {
    if std::env::var("REVUI_NO_OPEN").ok().filter(|v| !v.is_empty()).is_some() {
        return;
    }
    if open_in_herdr(url) {
        return;
    }
    let opener = std::env::var("BROWSER").ok().filter(|opener| !opener.is_empty()).unwrap_or_else(|| if cfg!(target_os = "macos") { "open".into() } else { "xdg-open".into() });
    let _ = Command::new("sh").args(["-c", &format!("{opener} \"$1\""), "sh", url]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

pub fn cli(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let parsed = parse_args(args)?;
    let dist = dist_dir()?;
    let data_dir = mrs::data_dir();
    let dir = parsed.target.as_deref().map(resolve_target).transpose()?;
    if parsed.open {
        let external = dir.as_deref().filter(|dir| resolve_bundle_in(&data_dir, &[], Some(dir.to_string_lossy().into_owned())).is_none());
        let port = ensure_daemon(external)?;
        let (clients, route) = match dir.as_deref() {
            Some(target) => notify_open(port, &data_dir, target).unwrap_or_else(|| (0, route_for_in(&data_dir, target))),
            None => query_active_tab(port).unwrap_or_else(|| (0, "/".to_string())),
        };
        let url = format!("http://127.0.0.1:{port}{route}");
        println!("{url}");
        if should_open_browser(port, clients) {
            open_url(&url);
        }
        return Ok(());
    }
    serve_loop(dist, data_dir, dir, parsed.daemon)
}

fn serve_loop(dist: PathBuf, data_dir: PathBuf, served: Option<PathBuf>, daemon: bool) -> Result<(), Box<dyn std::error::Error>> {
    let first = configured_port();
    let (server, port) = if daemon {
        (Server::http(("127.0.0.1", first)).map_err(|e| format!("could not bind 127.0.0.1:{first}: {e}"))?, first)
    } else {
        (first..first.saturating_add(PORT_SPAN)).find_map(|port| Some((Server::http(("127.0.0.1", port)).ok()?, port))).ok_or("no free port to serve on")?
    };
    let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    let mut allowed = Vec::new();
    if let Some(dir) = &served {
        allowed.push(dir.canonicalize().unwrap_or_else(|_| dir.clone()));
    }
    let state = load_tabs(&data_dir, &allowed);
    let mut hub = TabHub { state, version: 1, clients: 0, allowed };
    if let Some(dir) = &served {
        let canon = dir.canonicalize().unwrap_or_else(|_| dir.clone());
        open_tab_in(&mut hub, &data_dir, canon, true);
    }
    let token = random_hex();
    write_token(&data_dir, &token);
    if !daemon {
        let route = served.as_deref().map_or_else(|| "/".to_string(), |dir| route_for_in(&data_dir, dir));
        let url = format!("http://127.0.0.1:{port}{route}");
        match &served {
            Some(dir) => println!("revui: {url}  ({})", dir.display()),
            None => println!("revui: {url}"),
        }
        open_url(&url);
    }
    let fonts = fonts_dir(&dist);
    let ctx = Arc::new(Context { dist, fonts, data_dir, hosts, boot: random_hex(), cli_token: Some(token), hub: Arc::new((Mutex::new(hub), Condvar::new())) });
    for request in server.incoming_requests() {
        let ctx = Arc::clone(&ctx);
        std::thread::spawn(move || handle(request, &ctx));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("revui-web-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_bundle(dir: &Path, repo: &str, reference: &str, title: &str, blockers: usize) {
        std::fs::create_dir_all(dir).unwrap();
        let items: Vec<serde_json::Value> = (0..blockers)
            .map(|i| serde_json::json!({ "id": format!("B{}", i + 1), "kind": "finding", "severity": "blocker", "title": "blocker" }))
            .chain([serde_json::json!({ "id": "F1", "kind": "finding", "severity": "fix", "title": "fix" })])
            .collect();
        let review = serde_json::json!({
            "title": title,
            "sources": [{ "repo": repo, "reference": reference, "author": "@dev", "url": format!("https://gitlab.com/{repo}/-/merge_requests/{}", reference.trim_start_matches('!')) }],
            "sections": [{ "title": "Core", "tier": "core", "why": "why" }],
            "items": items,
        });
        std::fs::write(dir.join("review.json"), review.to_string()).unwrap();
    }

    fn make_ctx(dist: PathBuf, data_dir: PathBuf, port: u16, token: Option<String>) -> Arc<Context> {
        let hub = TabHub { state: load_tabs(&data_dir, &[]), version: 1, clients: 0, allowed: Vec::new() };
        Arc::new(Context {
            dist,
            fonts: None,
            data_dir,
            hosts: [format!("127.0.0.1:{port}"), format!("localhost:{port}")],
            boot: "test-boot".into(),
            cli_token: token,
            hub: Arc::new((Mutex::new(hub), Condvar::new())),
        })
    }

    #[test]
    fn nothing_outside_the_bundle_is_served() {
        let root = temp_root("inside");
        std::fs::create_dir_all(root.join("bundle/assets")).unwrap();
        std::fs::write(root.join("bundle/assets/map.png"), b"x").unwrap();
        std::fs::write(root.join("secret"), b"x").unwrap();
        let bundle = root.join("bundle");
        assert!(inside(&bundle, "assets/map.png").is_some());
        assert!(inside(&bundle, "../secret").is_none(), "a path that climbs out is refused");
        assert!(inside(&bundle, &decode("..%2fsecret")).is_none(), "and so is its encoded form");
        assert!(inside(&bundle, "assets").is_none(), "a folder is not a file");
        assert_eq!(param("/bundle/a.png?dir=%2Ftmp%2Fx&v=1", "dir").as_deref(), Some("/tmp/x"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn slug_and_bundle_resolution_enforce_boundaries() {
        let root = temp_root("slug");
        let data_dir = root.join("data");
        let kept = data_dir.join("repo-42-deadbeef");
        let external = root.join("external");
        let other = root.join("other");
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(data_dir.join("panes.json"), b"{}").unwrap();

        let kept_canon = kept.canonicalize().unwrap();
        let external_canon = external.canonicalize().unwrap();

        assert_eq!(resolve_slug_in(&data_dir, "repo-42-deadbeef"), Some(kept_canon.clone()));
        assert!(resolve_slug_in(&data_dir, "").is_none());
        assert!(resolve_slug_in(&data_dir, ".").is_none());
        assert!(resolve_slug_in(&data_dir, "..").is_none());
        assert!(resolve_slug_in(&data_dir, "../external").is_none());
        assert!(resolve_slug_in(&data_dir, "a/b").is_none());
        assert!(resolve_slug_in(&data_dir, "panes.json").is_none());
        assert!(resolve_slug_in(&data_dir, "missing").is_none());

        assert_eq!(resolve_bundle_in(&data_dir, &[], Some(kept.to_string_lossy().into_owned())), Some(kept_canon.clone()));
        assert!(resolve_bundle_in(&data_dir, &[], Some(data_dir.to_string_lossy().into_owned())).is_none());
        assert!(resolve_bundle_in(&data_dir, &[], Some(other.to_string_lossy().into_owned())).is_none());
        assert_eq!(resolve_bundle_in(&data_dir, std::slice::from_ref(&external_canon), Some(external.to_string_lossy().into_owned())), Some(external_canon.clone()));
        assert!(resolve_bundle_in(&data_dir, std::slice::from_ref(&external_canon), Some(other.to_string_lossy().into_owned())).is_none());

        assert_eq!(route_for_in(&data_dir, &kept), "/r/repo-42-deadbeef");
        assert!(route_for_in(&data_dir, &external).starts_with("/?dir="));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn parses_web_cli_args() {
        let s = |xs: &[&str]| xs.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_args(&s(&[])).unwrap(), WebArgs { target: None, open: false, daemon: false });
        assert_eq!(parse_args(&s(&["/tmp/b"])).unwrap(), WebArgs { target: Some("/tmp/b".into()), open: false, daemon: false });
        assert_eq!(parse_args(&s(&["--open", "/tmp/b"])).unwrap(), WebArgs { target: Some("/tmp/b".into()), open: true, daemon: false });
        assert_eq!(parse_args(&s(&["/tmp/b", "--open"])).unwrap(), WebArgs { target: Some("/tmp/b".into()), open: true, daemon: false });
        assert_eq!(parse_args(&s(&["--open"])).unwrap(), WebArgs { target: None, open: true, daemon: false });
        assert_eq!(parse_args(&s(&["--daemon"])).unwrap(), WebArgs { target: None, open: false, daemon: true });
        assert!(parse_args(&s(&["--open", "--daemon"])).is_err());
        assert!(parse_args(&s(&["--bogus"])).is_err());
        assert!(parse_args(&s(&["a", "b"])).is_err());
    }

    #[test]
    fn parses_herdr_pane_and_tab_origin_from_ls_json() {
        let sample = r#"{"spaces":[{"tabs":[{"terminals":[{"terminal":"t17n","pane":"p23824f"}],"browsers":[{"pane":"pb1","url":"http://127.0.0.1:4319/r/slug-one"}]},{"terminals":[{"terminal":"t99","pane":"p99"}],"browsers":[{"pane":"pb2","url":"https://gitlab.com/mr"}]}]}]}"#;
        assert_eq!(herdr_pane(sample, "t17n").as_deref(), Some("p23824f"));
        assert_eq!(herdr_pane(sample, "missing"), None);
        assert_eq!(herdr_pane("not json", "t17n"), None);
        assert!(herdr_tab_has_origin(sample, "t17n", 4319));
        assert!(!herdr_tab_has_origin(sample, "t17n", 4320));
        assert!(!herdr_tab_has_origin(sample, "t99", 4319));
        assert!(!herdr_tab_has_origin(sample, "missing", 4319));
    }

    #[test]
    fn ping_dir_and_shell_embed_endpoints_answer_over_http() {
        let root = temp_root("http");
        let dist = root.join("dist");
        let data_dir = root.join("data");
        let b1 = data_dir.join("slug-one");
        let b2 = data_dir.join("slug-two");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::create_dir_all(&b1).unwrap();
        std::fs::create_dir_all(&b2).unwrap();
        std::fs::write(dist.join("index.html"), b"<html>revui</html>").unwrap();

        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let ctx = make_ctx(dist, data_dir.clone(), port, None);
        let handle_ctx = Arc::clone(&ctx);
        let thread = std::thread::spawn(move || {
            for request in server.incoming_requests().take(6) {
                handle(request, &handle_ctx);
            }
        });

        let get = |path: &str| http_request(port, "GET", path, None, None).unwrap();

        assert!(ping(port));
        assert_eq!(get("/api/dir?slug=slug-one"), (200, b1.canonicalize().unwrap().to_string_lossy().into_owned()));
        assert_eq!(get("/api/dir?slug=slug-two"), (200, b2.canonicalize().unwrap().to_string_lossy().into_owned()));
        assert_eq!(get("/api/dir?slug=..%2Fdist").0, 404);
        let (shell_status, shell_body) = get("/r/slug-one");
        assert_eq!(shell_status, 200);
        assert!(shell_body.contains("id=\"tabs\""));
        assert_eq!(get("/r/slug-one?embed=1"), (200, "<html>revui</html>".to_string()));
        thread.join().unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn tabs_api_persists_switches_closes_and_streams_sse() {
        let root = temp_root("tabs");
        let dist = root.join("dist");
        let data_dir = root.join("data");
        let b1 = data_dir.join("pmc-109");
        let b2 = data_dir.join("studio-1188");
        let external = root.join("ext-bundle");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), b"<html>revui</html>").unwrap();
        write_bundle(&b1, "vibes/pmc-platform", "!109", "Record events", 1);
        write_bundle(&b2, "vibes/studio", "!1188", "Block disposable emails", 0);
        write_bundle(&external, "vibes/demo", "!7", "External demo", 0);

        let b1_canon = b1.canonicalize().unwrap().to_string_lossy().into_owned();
        let b2_canon = b2.canonicalize().unwrap().to_string_lossy().into_owned();
        let ext_canon = external.canonicalize().unwrap().to_string_lossy().into_owned();

        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let token = "secret-cli-token".to_string();
        let ctx = make_ctx(dist, data_dir.clone(), port, Some(token.clone()));
        let handle_ctx = Arc::clone(&ctx);
        let _server_thread = std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let c = Arc::clone(&handle_ctx);
                std::thread::spawn(move || handle(request, &c));
            }
        });

        let sse_stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sse_stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut sse_write = sse_stream.try_clone().unwrap();
        write!(sse_write, "GET /api/tabs/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
        let mut reader = BufReader::new(sse_stream);
        let mut line = String::new();
        loop {
            line.clear();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
        }
        let read_event = |reader: &mut BufReader<TcpStream>| -> serde_json::Value {
            let mut data = String::new();
            let mut l = String::new();
            loop {
                l.clear();
                reader.read_line(&mut l).unwrap();
                if let Some(rest) = l.strip_prefix("data: ") {
                    data = rest.trim().to_string();
                } else if l == "\n" && !data.is_empty() {
                    return serde_json::from_str(&data).unwrap();
                }
            }
        };

        let init = read_event(&mut reader);
        assert_eq!(init["tabs"].as_array().unwrap().len(), 0);
        assert_eq!(init["clients"], 1);

        let (status, body) = http_request(port, "POST", "/api/tabs/open", Some(&serde_json::json!({ "slug": "pmc-109" }).to_string()), None).unwrap();
        assert_eq!(status, 200);
        let opened1: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(opened1["active"], b1_canon);
        assert_eq!(opened1["tabs"][0]["label"], "pmc-platform !109");
        assert_eq!(opened1["tabs"][0]["blockers"], 1);
        assert_eq!(opened1["clients"], 1);

        let ev1 = read_event(&mut reader);
        assert_eq!(ev1["active"], b1_canon);
        assert_eq!(ev1["tabs"].as_array().unwrap().len(), 1);

        let (status, _) = http_request(port, "POST", "/api/tabs/open", Some(&serde_json::json!({ "dir": b2_canon }).to_string()), None).unwrap();
        assert_eq!(status, 200);
        let ev2 = read_event(&mut reader);
        assert_eq!(ev2["active"], b2_canon);
        assert_eq!(ev2["tabs"].as_array().unwrap().len(), 2);

        let (status, _) = http_request(port, "POST", "/api/tabs/open", Some(&serde_json::json!({ "dir": ext_canon }).to_string()), None).unwrap();
        assert_eq!(status, 404);
        let (status, body) = http_request(port, "POST", "/api/tabs/open", Some(&serde_json::json!({ "dir": ext_canon }).to_string()), Some(&token)).unwrap();
        assert_eq!(status, 200);
        let opened_ext: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(opened_ext["active"], ext_canon);
        let _ = read_event(&mut reader);

        let (status, body) = http_request(port, "POST", "/api/tabs/close", Some(&serde_json::json!({ "dir": ext_canon }).to_string()), None).unwrap();
        assert_eq!(status, 200);
        let after_close: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(after_close["active"], b2_canon);
        assert_eq!(after_close["tabs"].as_array().unwrap().len(), 2);
        let _ = read_event(&mut reader);

        let persisted = load_tabs(&data_dir, &[]);
        assert_eq!(persisted.tabs, vec![b1_canon.clone(), b2_canon.clone()]);
        assert_eq!(persisted.active.as_deref(), Some(b2_canon.as_str()));

        let (status, bundles_body) = http_request(port, "GET", "/api/bundles", None, None).unwrap();
        assert_eq!(status, 200);
        let bundles: Vec<serde_json::Value> = serde_json::from_str(&bundles_body).unwrap();
        assert_eq!(bundles.len(), 2);

        drop(reader);
        drop(sse_write);
        let _ = std::fs::remove_dir_all(root);
    }
}

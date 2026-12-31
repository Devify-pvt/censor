//! Censor Marketplace GitHub OAuth loopback callback and link exchange.
//!
//! The bundled marketplace plugin opens the Censor website link page with a `redirect_uri`
//! pointing at `127.0.0.1:48801/marketplace/callback`. This module listens on that loopback port,
//! validates the OAuth `state` against the secret the plugin stored, exchanges the returned link
//! code with the Censor website, verifies the GitHub account, and stores the GitHub credential in
//! the marketplace plugin's own `Secrets` namespace.

#[cfg(not(target_arch = "wasm32"))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

/// Plugin whose `Secrets` namespace owns the GitHub credential (`opencode.plugin.marketplace`).
const PLUGIN: &str = "marketplace";
const TOKEN_KEY: &str = "providerAccessToken";
const LOGIN_KEY: &str = "accountLogin";
const STATE_KEY: &str = "oauthState";
const ERROR_KEY: &str = "oauthError";
const CALLBACK_PORT: u16 = 48801;
const EXCHANGE_URL: &str = "https://censor-ai.web.app/api/marketplace/link/exchange";

#[cfg(not(target_arch = "wasm32"))]
type Store = opencode_plugin_runtime::secrets::Credentials;

#[cfg(not(target_arch = "wasm32"))]
static CALLBACK: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();

#[cfg(not(target_arch = "wasm32"))]
fn callback_slot() -> &'static std::sync::Mutex<Option<String>> {
    CALLBACK.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(not(target_arch = "wasm32"))]
fn remember_error(store: &Store, message: &str) {
    let _ = opencode_plugin_runtime::secrets::set_in(store, PLUGIN, ERROR_KEY, message);
}

#[cfg(not(target_arch = "wasm32"))]
fn clear_error(store: &Store) {
    let _ = opencode_plugin_runtime::secrets::delete_in(store, PLUGIN, ERROR_KEY);
}

#[cfg(not(target_arch = "wasm32"))]
fn read_http_head(stream: &mut std::net::TcpStream) -> Option<Vec<u8>> {
    use std::io::Read;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut head = Vec::with_capacity(1024);
    let mut buf = [0u8; 512];
    loop {
        let n = stream.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        head.extend_from_slice(&buf[..n]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") || head.len() >= 16 * 1024 {
            break;
        }
    }
    Some(head)
}

#[cfg(not(target_arch = "wasm32"))]
fn write_callback_response(stream: &mut std::net::TcpStream, error: bool, message: &str) {
    use std::io::Write;
    let title = if error { "Could not connect GitHub" } else { "GitHub connected" };
    let safe: String = message
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | '&' | '"' | '\''))
        .take(200)
        .collect();
    let body = format!(
        "<html><body style='font-family:sans-serif;background:#111827;color:white;text-align:center;padding-top:80px'><h1>{title}</h1><p>{safe}</p><p>You can close this tab and return to Censor.</p></body></html>"
    );
    let status = if error { "400 Bad Request" } else { "200 OK" };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes());
}

#[cfg(not(target_arch = "wasm32"))]
fn handle_callback(stream: &mut std::net::TcpStream, store: &Store) {
    let Some(head) = read_http_head(stream) else { return };
    let head = String::from_utf8_lossy(&head);
    let request_line = head.lines().next().unwrap_or_default();
    let path = request_line.split_whitespace().nth(1).unwrap_or_default();
    let parsed = url::Url::parse(&format!("http://127.0.0.1:{CALLBACK_PORT}{path}"));
    let Ok(url) = parsed else {
        write_callback_response(stream, true, "Invalid callback request.");
        return;
    };
    if url.path() != "/marketplace/callback" {
        write_callback_response(stream, true, "Unknown callback path.");
        return;
    }
    let query: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let value = |name: &str| {
        query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    };
    if let Some(error) = value("error") {
        let detail = value("error_description").unwrap_or(error);
        let message = if error == "access_denied" {
            "GitHub authorization was cancelled.".to_owned()
        } else {
            format!("GitHub authorization failed: {detail}")
        };
        let _ = opencode_plugin_runtime::secrets::delete_in(store, PLUGIN, STATE_KEY);
        remember_error(store, &message);
        write_callback_response(stream, true, &message);
        return;
    }
    let expected = opencode_plugin_runtime::secrets::get_in(store, PLUGIN, STATE_KEY)
        .map(|v| v.as_str().trim().to_owned())
        .unwrap_or_default();
    let state = value("state").unwrap_or_default();
    if expected.is_empty() || state != expected {
        let message = "OAuth state did not match. Start the connection again from Censor.";
        remember_error(store, message);
        write_callback_response(stream, true, message);
        return;
    }
    let Some(code) = value("code").filter(|c| !c.trim().is_empty()) else {
        let message = "GitHub did not return an authorization code.";
        remember_error(store, message);
        write_callback_response(stream, true, message);
        return;
    };
    if let Ok(mut slot) = callback_slot().lock() {
        *slot = Some(code.to_owned());
    }
    let _ = opencode_plugin_runtime::secrets::delete_in(store, PLUGIN, STATE_KEY);
    clear_error(store);
    write_callback_response(stream, false, "Censor is finishing the GitHub connection.");
}

#[cfg(not(target_arch = "wasm32"))]
fn start_loopback_listener_once() {
    static STARTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    STARTED.get_or_init(|| {
        let store = opencode_plugin_runtime::secrets::default_store();
        let spawned = std::thread::Builder::new()
            .name("censor-plugin-link".into())
            .spawn(move || {
                let listener = loop {
                    match std::net::TcpListener::bind(("127.0.0.1", CALLBACK_PORT)) {
                        Ok(listener) => break listener,
                        Err(error) => {
                            remember_error(
                                &store,
                                &format!(
                                    "Could not listen on 127.0.0.1:{CALLBACK_PORT} for GitHub sign-in: {error}"
                                ),
                            );
                            std::thread::sleep(Duration::from_secs(2));
                        }
                    }
                };
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { continue };
                    handle_callback(&mut stream, &store);
                }
            });
        if spawned.is_err() {
            remember_error(
                &opencode_plugin_runtime::secrets::default_store(),
                "Could not start the GitHub sign-in listener.",
            );
        }
    });
}

/// Starts the loopback OAuth callback listener once. Safe to call repeatedly.
pub fn start_callback_listener() {
    #[cfg(not(target_arch = "wasm32"))]
    start_loopback_listener_once();
}

#[cfg(not(target_arch = "wasm32"))]
fn exchange_and_verify(code: &str, store: &Store) -> Result<String, String> {
    let agent = net_trust::build_agent(net_trust::agent_config().timeout_global(Some(Duration::from_secs(25))).http_status_as_error(false).build());
    let body = serde_json::json!({ "code": code, "pluginId": "github" }).to_string();
    let mut response = agent
        .post(EXCHANGE_URL)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", "Censor-Desktop")
        .send(body.as_bytes())
        .map_err(|e| format!("Censor link exchange failed: {e}"))?;
    let status = response.status().as_u16();
    let text = net_trust::read_body_string_limited(response.body_mut(), net_trust::DEFAULT_BODY_LIMIT)
        .map_err(|e| format!("Could not read Censor link response: {e}"))?;
    let payload: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| "Invalid Censor link response".to_string())?;
    if !(200..300).contains(&status) {
        let message = payload
            .get("error")
            .and_then(|e| e.get("message").or(e.get("status")))
            .or_else(|| payload.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("Censor link exchange failed");
        return Err(message.to_owned());
    }
    // The Censor marketplace API envelopes responses as `{ "result": { ... } }`; accept flat JSON too.
    let data = payload.get("result").unwrap_or(&payload);
    let token = data
        .get("providerAccessToken")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_owned();
    if token.is_empty() {
        return Err("GitHub did not return an access token. Reconnect GitHub from the Censor website and approve the requested permissions, or paste a GitHub access token in the Plugins page.".to_string());
    }

    let mut github = agent
        .get("https://api.github.com/user")
        .header("Accept", "application/vnd.github+json")
        .header("Authorization", format!("Bearer {token}"))
        .header("User-Agent", "Censor-Desktop")
        .call()
        .map_err(|e| format!("GitHub verification failed: {e}"))?;
    let github_status = github.status().as_u16();
    let github_body = net_trust::read_body_string_limited(github.body_mut(), net_trust::DEFAULT_BODY_LIMIT)
        .map_err(|e| format!("Could not read GitHub account: {e}"))?;
    let account: serde_json::Value =
        serde_json::from_str(&github_body).map_err(|_| "Invalid GitHub account response".to_string())?;
    if !(200..300).contains(&github_status) {
        if github_status == 401 {
            return Err("GitHub rejected the token from the Censor website. Sign out of Google on the Censor website and reconnect GitHub, or paste a GitHub personal access token in the Plugins page.".to_string());
        }
        let message = account
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("GitHub rejected the access token");
        return Err(message.to_owned());
    }
    let login = account
        .get("login")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("GitHub account")
        .to_owned();

    if !opencode_plugin_runtime::secrets::set_in(store, PLUGIN, TOKEN_KEY, &token) {
        return Err("Could not save the GitHub credential securely".to_string());
    }
    let _ = opencode_plugin_runtime::secrets::set_in(store, PLUGIN, LOGIN_KEY, &login);
    let _ = opencode_plugin_runtime::secrets::delete_in(store, PLUGIN, ERROR_KEY);
    let _ = opencode_plugin_runtime::secrets::delete_in(store, PLUGIN, STATE_KEY);
    Ok(login)
}

#[cfg(not(target_arch = "wasm32"))]
static EXCHANGE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[cfg(not(target_arch = "wasm32"))]
fn take_pending_code() -> Option<String> {
    callback_slot().lock().ok()?.take()
}

#[cfg(not(target_arch = "wasm32"))]
pub fn poll(s: &mut crate::App, tx: &mut rune::Tx) -> bool {
    start_callback_listener();
    let Some(code) = take_pending_code() else { return false };
    if EXCHANGE_IN_FLIGHT.swap(true, Ordering::AcqRel) {
        return false;
    }
    let deliver = s.deliverer();
    let store = opencode_plugin_runtime::secrets::default_store();
    crate::plugin_host::tasks::run_health_async(async move {
        let result = exchange_and_verify(&code, &store);
        if let Err(message) = &result {
            remember_error(&store, message);
        }
        deliver(Box::new(move |app: &mut crate::App, tx: &mut rune::Tx| {
            EXCHANGE_IN_FLIGHT.store(false, Ordering::Release);
            match result {
                Ok(login) => {
                    crate::status_toast::succeed(
                        app,
                        "GitHub connected",
                        &format!("Connected as @{login}"),
                    );
                    tx.instant();
                }
                Err(error) => {
                    crate::status_toast::fail(app, "GitHub connection failed", &error);
                    tx.instant();
                }
            }
        }));
    });
    let _ = tx;
    true
}

#[cfg(target_arch = "wasm32")]
pub fn poll(_s: &mut crate::App, _tx: &mut rune::Tx) -> bool {
    false
}

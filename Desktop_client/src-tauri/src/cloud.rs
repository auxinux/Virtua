//! Requests to a Virtua server or a VDM.
//!
//! They used to go through the generic HTTP plugin, which builds a new client
//! for every call: each poll paid DNS, TCP and TLS again (three round trips
//! and a full handshake, every three seconds), and any page script could
//! reach any host with it. Here one client keeps its connections alive, and a
//! request can only go to the server its token belongs to:
//! - the address is the connection's, the page only gives an `/api/…` path;
//! - redirects are never followed: a 307 would replay the password or the
//!   token wherever the answer points. The caller sees the status and the
//!   `Location` and decides.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::Notify;

const MAX_BODY: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRequest {
    /// Address of the server, with its scheme (and a base path, if any).
    endpoint: String,
    /// `/api/…`, query string included.
    path: String,
    method: String,
    bearer: Option<String>,
    /// JSON text.
    body: Option<String>,
    timeout_ms: Option<u64>,
    /// Lets `cloud_cancel` stop this request.
    id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudResponse {
    status: u16,
    content_type: Option<String>,
    location: Option<String>,
    retry_after: Option<String>,
    body: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudError {
    /// `connect` (nothing was sent), `network`, `timeout` (the server may have
    /// handled the request), `cancelled` or `invalid`.
    kind: &'static str,
    message: String,
}

fn invalid(message: impl Into<String>) -> CloudError {
    CloudError { kind: "invalid", message: message.into() }
}

fn client() -> Result<reqwest::Client, CloudError> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let built = reqwest::Client::builder()
        .user_agent(concat!("VirtuaDesktop/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Duration::from_secs(30))
        .build()
        .map_err(|e| invalid(e.to_string()))?;
    Ok(CLIENT.get_or_init(|| built).clone())
}

/// `endpoint` + `path`, refusing anything that would change the host.
fn target(endpoint: &str, path: &str) -> Result<reqwest::Url, CloudError> {
    let base = reqwest::Url::parse(endpoint).map_err(|_| invalid(format!("Adresse invalide : {endpoint}")))?;
    if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() || !base.username().is_empty() || base.password().is_some() {
        return Err(invalid(format!("Adresse invalide : {endpoint}")));
    }
    let plain = path.split(['?', '#']).next().unwrap_or("");
    if !plain.starts_with("/api/") || path.contains('\\') || plain.split('/').any(|part| part == "..") {
        return Err(invalid(format!("Chemin d'API refusé : {path}")));
    }
    let url = reqwest::Url::parse(&format!("{}{}", endpoint.trim_end_matches('/'), path)).map_err(|e| invalid(e.to_string()))?;
    if url.origin() != base.origin() {
        return Err(invalid(format!("Chemin d'API refusé : {path}")));
    }
    Ok(url)
}

fn describe(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(inner) = source {
        text.push_str(" / ");
        text.push_str(&inner.to_string());
        source = inner.source();
    }
    text
}

fn network(error: reqwest::Error) -> CloudError {
    let kind = if error.is_connect() { "connect" } else if error.is_timeout() { "timeout" } else { "network" };
    CloudError { kind, message: describe(&error) }
}

async fn perform(client: reqwest::Client, request: &CloudRequest) -> Result<CloudResponse, CloudError> {
    let url = target(&request.endpoint, &request.path)?;
    let method = match request.method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(invalid(format!("Méthode refusée : {other}"))),
    };
    let mut builder = client
        .request(method.clone(), url)
        .timeout(Duration::from_millis(request.timeout_ms.unwrap_or(30_000).clamp(1_000, 1_800_000)));
    if let Some(bearer) = &request.bearer {
        builder = builder.bearer_auth(bearer);
    }
    builder = match &request.body {
        Some(body) => builder.header("Content-Type", "application/json").body(body.clone()),
        None if method != reqwest::Method::GET => builder.header("Content-Length", "0"),
        None => builder,
    };
    let mut response = builder.send().await.map_err(network)?;
    let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let (content_type, location, retry_after) = (header("content-type"), header("location"), header("retry-after"));
    let status = response.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if body.len() + chunk.len() > MAX_BODY {
            return Err(CloudError { kind: "network", message: "Réponse du serveur trop volumineuse".into() });
        }
        body.extend_from_slice(&chunk);
    }
    Ok(CloudResponse { status, content_type, location, retry_after, body: String::from_utf8_lossy(&body).into_owned() })
}

fn running() -> &'static Mutex<HashMap<String, Arc<Notify>>> {
    static RUNNING: OnceLock<Mutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();
    RUNNING.get_or_init(Default::default)
}

#[tauri::command]
pub async fn cloud_request(request: CloudRequest) -> Result<CloudResponse, CloudError> {
    let client = client()?;
    let Some(id) = request.id.clone() else { return perform(client, &request).await };
    let stop = Arc::new(Notify::new());
    if let Ok(mut map) = running().lock() {
        map.insert(id.clone(), stop.clone());
    }
    let result = tokio::select! {
        result = perform(client, &request) => result,
        _ = stop.notified() => Err(CloudError { kind: "cancelled", message: "Requête annulée".into() }),
    };
    if let Ok(mut map) = running().lock() {
        map.remove(&id);
    }
    result
}

/// Stop a request whose answer nobody waits for any more (mode switched).
#[tauri::command]
pub fn cloud_cancel(id: String) {
    if let Some(stop) = running().lock().ok().and_then(|map| map.get(&id).cloned()) {
        // `notify_one` keeps a permit: also works if the request starts later.
        stop.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn get(endpoint: &str, path: &str) -> CloudRequest {
        CloudRequest { endpoint: endpoint.into(), path: path.into(), method: "GET".into(), bearer: Some("secret".into()), body: None, timeout_ms: Some(3_000), id: None }
    }

    /// Answers every request of every connection; counts the connections.
    fn server(answer: &'static str) -> (String, Arc<AtomicUsize>, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (connections, seen) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(Vec::new())));
        let (c, s) = (connections.clone(), seen.clone());
        std::thread::spawn(move || {
            for socket in listener.incoming().flatten() {
                c.fetch_add(1, Ordering::SeqCst);
                let s = s.clone();
                std::thread::spawn(move || {
                    let mut socket = socket;
                    let mut buffer = [0u8; 8192];
                    while let Ok(size) = socket.read(&mut buffer) {
                        if size == 0 { break; }
                        s.lock().unwrap().push(String::from_utf8_lossy(&buffer[..size]).into_owned());
                        if socket.write_all(answer.as_bytes()).is_err() { break; }
                    }
                });
            }
        });
        (address, connections, seen)
    }

    #[test]
    fn a_path_cannot_send_the_token_elsewhere() {
        assert_eq!(target("https://a.example:8441", "/api/desktop/me").unwrap().as_str(), "https://a.example:8441/api/desktop/me");
        assert_eq!(target("https://a.example/virtua/", "/api/desktop/me?x=1").unwrap().as_str(), "https://a.example/virtua/api/desktop/me?x=1");
        for path in ["//evil.test/api/", "https://evil.test/api/", "@evil.test/api/", ".evil.test/api/", "/api/../../x", "/api\\@evil.test", "/other", ""] {
            assert!(target("https://a.example:8441", path).is_err(), "{path}");
        }
        for endpoint in ["", "a.example", "file:///etc", "https://user:pw@a.example"] {
            assert!(target(endpoint, "/api/desktop/me").is_err(), "{endpoint}");
        }
    }

    #[test]
    fn polls_share_one_connection() {
        let (address, connections, seen) = server("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n[]");
        tauri::async_runtime::block_on(async {
            for _ in 0..5 {
                let answer = cloud_request(get(&address, "/api/desktop/resources")).await.unwrap();
                assert_eq!((answer.status, answer.body.as_str()), (200, "[]"));
            }
        });
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        assert!(seen.lock().unwrap()[0].to_lowercase().contains("authorization: bearer secret"));
    }

    #[test]
    fn a_closed_port_is_told_from_a_lost_answer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let error = tauri::async_runtime::block_on(cloud_request(get(&address, "/api/desktop/me"))).unwrap_err();
        assert_eq!(error.kind, "connect");

        // Reads the request, then hangs up: it may have been processed.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut socket in listener.incoming().flatten() {
                let _ = socket.read(&mut [0u8; 1024]);
            }
        });
        let error = tauri::async_runtime::block_on(cloud_request(get(&address, "/api/desktop/me"))).unwrap_err();
        assert_eq!(error.kind, "network");
    }

    #[test]
    fn redirects_are_reported_not_followed() {
        let (other, reached, _) = server("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        let answer: &'static str = Box::leak(format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {other}/api/steal\r\nContent-Length: 0\r\n\r\n").into_boxed_str());
        let (address, _, _) = server(answer);
        let answer = tauri::async_runtime::block_on(cloud_request(get(&address, "/api/desktop/me"))).unwrap();
        assert_eq!(answer.status, 307);
        assert_eq!(answer.location, Some(format!("{other}/api/steal")));
        assert_eq!(reached.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_silent_server_times_out_and_a_request_can_be_cancelled() {
        let (address, _, _) = server("");
        tauri::async_runtime::block_on(async {
            let mut slow = get(&address, "/api/desktop/me");
            slow.timeout_ms = Some(1_000);
            assert_eq!(cloud_request(slow).await.unwrap_err().kind, "timeout");

            let mut cancelled = get(&address, "/api/desktop/me");
            cancelled.id = Some("r1".into());
            let running = tauri::async_runtime::spawn(cloud_request(cancelled));
            tokio::time::sleep(Duration::from_millis(200)).await;
            cloud_cancel("r1".into());
            assert_eq!(running.await.unwrap().unwrap_err().kind, "cancelled");
        });
    }
}

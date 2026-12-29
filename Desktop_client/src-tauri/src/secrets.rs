//! Credentials of the saved connections, one per server.
//!
//! - Each connection has its own entry in the system keychain. There used to
//!   be a single slot for every server: signing in to a second one threw the
//!   first session away.
//! - A secret is stored with the address it was issued by and is only handed
//!   back for that same server: a token can never reach another host because
//!   a saved address was edited.
//! - Linux without a Secret Service (AuxiNux OS, minimal desktops) has no
//!   keychain. The token then goes to a file only the user can read (0600) in
//!   the app's data folder, not to the webview's localStorage.
//!   `Fallback::Forbidden` keeps the secrets of a hypervisor account out of it.

use crate::KEYCHAIN_SERVICE;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Fallback {
    /// Without a keychain, a private file keeps the secret.
    File,
    /// Keychain or nothing.
    Forbidden,
}

#[derive(Serialize, Deserialize)]
struct Record {
    endpoint: String,
    secret: String,
}

/// The system keychain, behind a trait for the tests.
trait Keychain {
    fn set(&self, account: &str, value: &str) -> Result<(), String>;
    /// `Ok(None)`: the keychain works and has no such entry.
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

struct SystemKeychain;

impl SystemKeychain {
    fn entry(account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())
    }
}

impl Keychain for SystemKeychain {
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        Self::entry(account)?.set_password(value).map_err(|e| e.to_string())
    }

    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match Self::entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        match Self::entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

struct Store<'a> {
    keychain: &'a dyn Keychain,
    dir: PathBuf,
    /// Set after a failed write: a keychain the user refuses to unlock must
    /// not ask again at every token rotation.
    keychain_down: &'a AtomicBool,
}

fn check_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if ok { Ok(()) } else { Err("Identifiant de connexion invalide".into()) }
}

/// May a secret issued by `stored` be sent to `asked`? Same host and port;
/// the only change allowed is http becoming https (verified certificate).
pub fn same_server(stored: &str, asked: &str) -> bool {
    let (Ok(stored), Ok(asked)) = (reqwest::Url::parse(stored), reqwest::Url::parse(asked)) else {
        return false;
    };
    let host = |url: &reqwest::Url| url.host_str().map(str::to_ascii_lowercase);
    if host(&stored).is_none() || host(&stored) != host(&asked) {
        return false;
    }
    if stored.scheme() == asked.scheme() {
        return stored.port_or_known_default() == asked.port_or_known_default();
    }
    stored.scheme() == "http" && asked.scheme() == "https"
}

impl Store<'_> {
    fn account(id: &str) -> String {
        format!("connection-{id}")
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn save(&self, id: &str, endpoint: &str, secret: &str, fallback: Fallback) -> Result<(), String> {
        check_id(id)?;
        if secret.is_empty() || reqwest::Url::parse(endpoint).is_err() {
            return Err("Secret ou adresse de connexion invalide".into());
        }
        let raw = serde_json::to_string(&Record { endpoint: endpoint.into(), secret: secret.into() }).map_err(|e| e.to_string())?;
        let error = if self.keychain_down.load(Ordering::Relaxed) {
            "trousseau du système indisponible".to_string()
        } else {
            match self.keychain.set(&Self::account(id), &raw) {
                Ok(()) => {
                    // The file, if any, is now older than the keychain.
                    let _ = fs::remove_file(self.file(id));
                    return Ok(());
                }
                Err(error) => {
                    self.keychain_down.store(true, Ordering::Relaxed);
                    error
                }
            }
        };
        if fallback == Fallback::Forbidden {
            return Err(format!("Trousseau du système indisponible : {error}"));
        }
        write_private(&self.file(id), raw.as_bytes())
    }

    /// `Ok(None)`: nothing stored for this server. `Err`: the keychain cannot
    /// be read right now — the caller must not take it for a sign-out.
    fn load(&self, id: &str, endpoint: &str) -> Result<Option<String>, String> {
        check_id(id)?;
        // A file exists only when the last save could not use the keychain:
        // it is the newer one.
        let raw = match fs::read_to_string(self.file(id)) {
            Ok(raw) => Some(raw),
            Err(_) => self.keychain.get(&Self::account(id))?,
        };
        let Some(raw) = raw else { return Ok(None) };
        let Ok(record) = serde_json::from_str::<Record>(&raw) else { return Ok(None) };
        Ok(same_server(&record.endpoint, endpoint).then_some(record.secret))
    }

    fn clear(&self, id: &str) -> Result<(), String> {
        check_id(id)?;
        let file = self.file(id);
        let removed = match fs::remove_file(&file) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("{}: {e}", file.display())),
        };
        // No keychain at all: nothing can be left in it.
        if let Err(error) = self.keychain.delete(&Self::account(id)) {
            crate::log_line(&format!("trousseau: effacement de {id}: {error}"));
        }
        removed
    }
}

/// Write a file only its owner can read, all at once (temporary + rename).
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    crate::write_atomic(path, bytes, true)
}

fn secrets_dir() -> Result<PathBuf, String> {
    Ok(crate::platform::data_dir()?.join("Secrets"))
}

static KEYCHAIN_DOWN: AtomicBool = AtomicBool::new(false);

fn with_store<T>(run: impl FnOnce(&Store) -> Result<T, String>) -> Result<T, String> {
    run(&Store { keychain: &SystemKeychain, dir: secrets_dir()?, keychain_down: &KEYCHAIN_DOWN })
}

pub fn save(id: &str, endpoint: &str, secret: &str, fallback: Fallback) -> Result<(), String> {
    with_store(|store| store.save(id, endpoint, secret, fallback))
}

pub fn load(id: &str, endpoint: &str) -> Result<Option<String>, String> {
    with_store(|store| store.load(id, endpoint))
}

pub fn clear(id: &str) -> Result<(), String> {
    with_store(|store| store.clear(id))
}

/// The keychain may ask the user to unlock it: never on the main thread nor
/// on one of the few async workers.
pub async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn connection_secret_save(id: String, endpoint: String, secret: String) -> Result<(), String> {
    blocking(move || save(&id, &endpoint, &secret, Fallback::File)).await
}

#[tauri::command]
pub async fn connection_secret_load(id: String, endpoint: String) -> Result<Option<String>, String> {
    blocking(move || load(&id, &endpoint)).await
}

#[tauri::command]
pub async fn connection_secret_clear(id: String) -> Result<(), String> {
    blocking(move || clear(&id)).await
}

fn connections_path() -> Result<PathBuf, String> {
    Ok(crate::platform::data_dir()?.join("connections.json"))
}

/// Copy of the saved connections (addresses and user names, no secret): the
/// webview's storage can be reset by the system, the list must survive it.
#[tauri::command]
pub async fn connections_load() -> Result<Option<String>, String> {
    blocking(|| match fs::read_to_string(connections_path()?) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    })
    .await
}

#[tauri::command]
pub async fn connections_save(json: String) -> Result<(), String> {
    if json.len() > 256 * 1024 || serde_json::from_str::<Vec<serde_json::Value>>(&json).is_err() {
        return Err("Liste de connexions invalide".into());
    }
    blocking(move || crate::write_atomic(&connections_path()?, json.as_bytes(), true)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Fake {
        entries: Mutex<HashMap<String, String>>,
        broken: AtomicBool,
    }

    impl Keychain for Fake {
        fn set(&self, account: &str, value: &str) -> Result<(), String> {
            if self.broken.load(Ordering::Relaxed) { return Err("no secret service".into()); }
            self.entries.lock().unwrap().insert(account.into(), value.into());
            Ok(())
        }
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            if self.broken.load(Ordering::Relaxed) { return Err("no secret service".into()); }
            Ok(self.entries.lock().unwrap().get(account).cloned())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            if self.broken.load(Ordering::Relaxed) { return Err("no secret service".into()); }
            self.entries.lock().unwrap().remove(account);
            Ok(())
        }
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("virtua-secrets-{name}-{}", crate::now_id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    const A: &str = "https://a.example:8441";
    const B: &str = "https://b.example:8441";

    #[test]
    fn a_secret_is_only_given_back_to_its_server() {
        assert!(same_server("https://a.example:8441", "https://A.example:8441/"));
        assert!(same_server("http://a.example:8441", "https://a.example:8441"), "an upgrade to https keeps the session");
        assert!(!same_server("https://a.example:8441", "http://a.example:8441"), "never back to clear text");
        assert!(!same_server(A, B));
        assert!(!same_server(A, "https://a.example:9000"));
        assert!(!same_server(A, "https://a.example.evil.test:8441"));
        assert!(!same_server(A, "https://a.example@evil.test:8441"));
        assert!(!same_server("", ""));

        let (fake, down, dir) = (Fake::default(), AtomicBool::new(false), temp("bound"));
        let store = Store { keychain: &fake, dir: dir.clone(), keychain_down: &down };
        store.save("one", A, "token-a", Fallback::File).unwrap();
        store.save("two", B, "token-b", Fallback::File).unwrap();
        assert_eq!(store.load("one", A).unwrap().as_deref(), Some("token-a"));
        assert_eq!(store.load("two", B).unwrap().as_deref(), Some("token-b"));
        assert_eq!(store.load("one", B).unwrap(), None);
        store.clear("one").unwrap();
        assert_eq!(store.load("one", A).unwrap(), None);
        assert_eq!(store.load("two", B).unwrap().as_deref(), Some("token-b"));
        assert!(!dir.exists(), "a working keychain leaves nothing on disk");
    }

    #[test]
    fn without_a_keychain_a_private_file_keeps_the_token() {
        let (fake, down, dir) = (Fake::default(), AtomicBool::new(false), temp("file"));
        fake.broken.store(true, Ordering::Relaxed);
        let store = Store { keychain: &fake, dir: dir.clone(), keychain_down: &down };
        assert!(store.load("one", A).is_err(), "an unreadable keychain is not a sign-out");
        store.save("one", A, "token-1", Fallback::File).unwrap();
        store.save("one", A, "token-2", Fallback::File).unwrap();
        assert_eq!(store.load("one", A).unwrap().as_deref(), Some("token-2"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(store.file("one")).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert!(store.save("pve", A, "root password", Fallback::Forbidden).is_err());
        assert!(!store.file("pve").exists());

        // Next run, the keychain is back: it takes the token over.
        fake.broken.store(false, Ordering::Relaxed);
        let down = AtomicBool::new(false);
        let store = Store { keychain: &fake, dir: dir.clone(), keychain_down: &down };
        assert_eq!(store.load("one", A).unwrap().as_deref(), Some("token-2"));
        store.save("one", A, "token-3", Fallback::File).unwrap();
        assert!(!store.file("one").exists());
        assert_eq!(store.load("one", A).unwrap().as_deref(), Some("token-3"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn connection_ids_cannot_leave_the_folder() {
        let (fake, down) = (Fake::default(), AtomicBool::new(false));
        let store = Store { keychain: &fake, dir: temp("ids"), keychain_down: &down };
        for id in ["", "../x", "a/b", "a.b", "a\\b"] {
            assert!(store.save(id, A, "t", Fallback::File).is_err(), "{id}");
            assert!(store.load(id, A).is_err() && store.clear(id).is_err());
        }
    }
}

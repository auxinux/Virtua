//! Control channels of the local VMs: QMP, QEMU guest agent, Agent Virtua and
//! the VNC console.
//!
//! None of them has authentication of its own, and QMP alone runs any host
//! command (`migrate` to `exec:`). Served on 127.0.0.1 they were open to
//! every other account of the computer, and to any local process. On macOS
//! and Linux they are Unix sockets in a private (0700) directory instead; the
//! number the inventory keeps (`qmp_port`, `agent_port`…) only names the
//! socket. On Windows QEMU and std have no usable Unix sockets: loopback TCP
//! remains there.
//!
//! Secrets QEMU needs (the SPICE password) are files of the same directory,
//! never command-line arguments that `ps` shows to everyone.

use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Channel {
    Qmp,
    Qga,
    Agent,
    Vnc,
}

impl Channel {
    fn name(self) -> &'static str {
        match self {
            Channel::Qmp => "qmp",
            Channel::Qga => "qga",
            Channel::Agent => "agent",
            Channel::Vnc => "vnc",
        }
    }
}

/// Longest socket path we accept (`sun_path` is 104 bytes on macOS).
#[cfg(unix)]
const MAX_SOCKET_PATH: usize = 100;

/// The private directory, owned by this user and closed to others. Created
/// once; candidates whose socket paths would be too long are skipped.
pub fn runtime_dir() -> Result<PathBuf, String> {
    static DIR: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    DIR.get_or_init(pick_runtime_dir).clone()
}

#[cfg(unix)]
fn pick_runtime_dir() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = vec![];
    if cfg!(target_os = "linux") {
        if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|d| !d.is_empty()) {
            candidates.push(PathBuf::from(dir).join("virtua-desktop"));
        }
    }
    if cfg!(target_os = "macos") {
        // Per-user, private: /var/folders/…/T/
        if let Some(dir) = std::env::var_os("TMPDIR").filter(|d| !d.is_empty()) {
            candidates.push(PathBuf::from(dir).join("virtua-desktop"));
        }
    }
    if let Ok(state) = crate::local_state_dir() {
        candidates.push(state.join("run"));
    }
    if let Ok(home) = crate::platform::home() {
        candidates.push(home.join(".virtua-run"));
    }
    let mut last_error = "Dossier privé des sockets introuvable".to_string();
    for dir in candidates {
        // "agent-6499.sock" and the like: 16 bytes after the separator.
        let text = dir.to_string_lossy();
        if text.len() + 17 > MAX_SOCKET_PATH || text.contains(',') {
            continue;
        }
        match private_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

/// Create `dir` (0700) and make sure it is ours: a directory another account
/// created first must not receive our sockets.
#[cfg(unix)]
fn private_dir(dir: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if !meta.is_dir() {
        return Err(format!("{} n'est pas un dossier", dir.display()));
    }
    // Our uid, without libc: the owner of a file we just created.
    let probe = dir.join(format!(".owner-{}", std::process::id()));
    fs::write(&probe, b"").map_err(|e| format!("{}: {e}", dir.display()))?;
    let mine = fs::metadata(&probe).map(|m| m.uid());
    let _ = fs::remove_file(&probe);
    if mine.map_err(|e| e.to_string())? != meta.uid() {
        return Err(format!("{} appartient à un autre compte", dir.display()));
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| format!("{}: {e}", dir.display()))
}

#[cfg(windows)]
fn pick_runtime_dir() -> Result<PathBuf, String> {
    // Under %LOCALAPPDATA%: the profile's ACL keeps other accounts out.
    let dir = crate::local_state_dir()?.join("run");
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(test)]
fn forced_tcp() -> &'static std::sync::Mutex<std::collections::HashSet<(Channel, u16)>> {
    static SET: OnceLock<std::sync::Mutex<std::collections::HashSet<(Channel, u16)>>> = OnceLock::new();
    SET.get_or_init(Default::default)
}

/// Tests: serve this channel from a loopback TCP listener (fake agents,
/// a real guest reached through an SSH tunnel).
#[cfg(test)]
pub fn force_tcp(channel: Channel, port: u16) {
    forced_tcp().lock().unwrap().insert((channel, port));
}

fn uses_tcp(_channel: Channel, _port: u16) -> bool {
    #[cfg(test)]
    if forced_tcp().lock().unwrap().contains(&(_channel, _port)) {
        return true;
    }
    cfg!(windows)
}

/// The Unix socket of `channel` number `port`.
pub fn socket_path(channel: Channel, port: u16) -> Result<PathBuf, String> {
    Ok(runtime_dir()?.join(format!("{}-{port}.sock", channel.name())))
}

/// A secret QEMU reads from a file (`-object secret,file=…`), 0600.
pub fn secret_path(name: &str, port: u16) -> Result<PathBuf, String> {
    Ok(runtime_dir()?.join(format!("{name}-{port}.secret")))
}

pub fn write_secret(path: &std::path::Path, secret: &str) -> Result<(), String> {
    let _ = fs::remove_file(path);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    file.write_all(secret.as_bytes()).map_err(|e| e.to_string())
}

fn qemu_path(channel: Channel, port: u16) -> Result<String, String> {
    let path = socket_path(channel, port)?;
    // QEMU options are comma separated; the old socket of a previous run is
    // replaced by QEMU itself.
    let text = path.to_string_lossy().into_owned();
    if text.contains(',') {
        return Err("Le chemin des sockets ne peut pas contenir de virgule.".into());
    }
    Ok(text)
}

/// `-chardev` backend serving `channel` (QEMU guest agent, Agent Virtua).
pub fn qemu_chardev(channel: Channel, port: u16) -> Result<String, String> {
    if uses_tcp(channel, port) {
        return Ok(format!("socket,host=127.0.0.1,port={port},server=on,wait=off"));
    }
    Ok(format!("socket,path={},server=on,wait=off", qemu_path(channel, port)?))
}

/// `-qmp` value.
pub fn qemu_qmp(port: u16) -> Result<String, String> {
    if uses_tcp(Channel::Qmp, port) {
        return Ok(format!("tcp:127.0.0.1:{port},server=on,wait=off"));
    }
    Ok(format!("unix:{},server=on,wait=off", qemu_path(Channel::Qmp, port)?))
}

/// `-vnc` value; `port` is the TCP port the display number maps to (5900+N).
pub fn qemu_vnc(port: u16) -> Result<String, String> {
    if uses_tcp(Channel::Vnc, port) {
        return Ok(format!("127.0.0.1:{},share=force-shared", port.saturating_sub(5900)));
    }
    Ok(format!("unix:{},share=force-shared", qemu_path(Channel::Vnc, port)?))
}

pub enum LocalStream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
}

impl LocalStream {
    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            LocalStream::Tcp(s) => s.set_read_timeout(timeout),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.set_read_timeout(timeout),
        }
    }

    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            LocalStream::Tcp(s) => s.set_write_timeout(timeout),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.set_write_timeout(timeout),
        }
    }

    pub fn try_clone(&self) -> io::Result<LocalStream> {
        Ok(match self {
            LocalStream::Tcp(s) => LocalStream::Tcp(s.try_clone()?),
            #[cfg(unix)]
            LocalStream::Unix(s) => LocalStream::Unix(s.try_clone()?),
        })
    }

    pub fn shutdown(&self, how: std::net::Shutdown) -> io::Result<()> {
        match self {
            LocalStream::Tcp(s) => s.shutdown(how),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.shutdown(how),
        }
    }

    pub fn set_nodelay(&self) {
        match self {
            LocalStream::Tcp(s) => {
                let _ = s.set_nodelay(true);
            }
            #[cfg(unix)]
            LocalStream::Unix(_) => {}
        }
    }
}

impl Read for LocalStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            LocalStream::Tcp(s) => s.read(buf),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.read(buf),
        }
    }
}

impl Write for LocalStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            LocalStream::Tcp(s) => s.write(buf),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            LocalStream::Tcp(s) => s.flush(),
            #[cfg(unix)]
            LocalStream::Unix(s) => s.flush(),
        }
    }
}

/// Connect to `channel` number `port`. A Unix socket that does not exist yet
/// (QEMU still starting) fails with `NotFound`.
pub fn connect(channel: Channel, port: u16, timeout: Duration) -> io::Result<LocalStream> {
    if uses_tcp(channel, port) {
        let address = SocketAddr::from(([127, 0, 0, 1], port));
        return TcpStream::connect_timeout(&address, timeout).map(LocalStream::Tcp);
    }
    #[cfg(unix)]
    {
        let path = socket_path(channel, port).map_err(io::Error::other)?;
        std::os::unix::net::UnixStream::connect(path).map(LocalStream::Unix)
    }
    #[cfg(not(unix))]
    unreachable!("TCP is used on this platform")
}

pub trait AsyncStream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> AsyncStream for T {}

/// `connect` for the async console relay.
pub async fn connect_async(channel: Channel, port: u16) -> io::Result<Box<dyn AsyncStream>> {
    if uses_tcp(channel, port) {
        return Ok(Box::new(tokio::net::TcpStream::connect(("127.0.0.1", port)).await?));
    }
    #[cfg(unix)]
    {
        let path = socket_path(channel, port).map_err(io::Error::other)?;
        Ok(Box::new(tokio::net::UnixStream::connect(path).await?))
    }
    #[cfg(not(unix))]
    unreachable!("TCP is used on this platform")
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn control_channels_are_private_unix_sockets() {
        use std::os::unix::fs::PermissionsExt;
        let dir = runtime_dir().unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(qemu_qmp(6001).unwrap().starts_with("unix:"));
        assert!(qemu_chardev(Channel::Agent, 6401).unwrap().contains("socket,path="));
        assert!(qemu_vnc(5901).unwrap().starts_with("unix:"));
        assert!(socket_path(Channel::Agent, 6499).unwrap().to_string_lossy().len() <= MAX_SOCKET_PATH);
    }

    #[test]
    fn secrets_are_written_for_the_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let path = secret_path("test-secret", std::process::id() as u16).unwrap();
        write_secret(&path, "s3cret").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&path).unwrap(), "s3cret");
        let _ = fs::remove_file(path);
    }
}

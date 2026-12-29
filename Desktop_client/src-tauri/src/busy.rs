//! Long work on a VM's files (snapshot, template, base, conversion).
//!
//! Copying tens of GB used to hold the inventory lock: during that time no
//! other VM could be started, stopped, or even listed, and the window showed
//! nothing. The lock is now only taken to read and to record the result; the
//! VM itself is marked busy, and whatever would touch its disk is refused.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static BUSY: Mutex<BTreeMap<String, &'static str>> = Mutex::new(BTreeMap::new());

fn jobs() -> std::sync::MutexGuard<'static, BTreeMap<String, &'static str>> {
    BUSY.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The work of a restart, which the inventory shows as such.
pub const RESTART: &str = "redémarrage";

pub fn is_restarting(vm_id: &str) -> bool {
    jobs().get(vm_id) == Some(&RESTART)
}

/// Held for the duration of the work.
#[derive(Debug)]
pub struct Claim(String);

impl Drop for Claim {
    fn drop(&mut self) {
        jobs().remove(&self.0);
    }
}

/// Refused while another long operation runs on this VM.
pub fn ensure_free(vm_id: &str, name: &str) -> Result<(), String> {
    match jobs().get(vm_id) {
        Some(work) => Err(format!("« {name} » : {work} en cours. Attendez la fin de l’opération.")),
        None => Ok(()),
    }
}

/// Call with the inventory lock held, the VM seen stopped: a start takes the
/// same lock, so none can slip in between.
pub fn claim(vm_id: &str, name: &str, work: &'static str) -> Result<Claim, String> {
    ensure_free(vm_id, name)?;
    jobs().insert(vm_id.to_string(), work);
    Ok(Claim(vm_id.to_string()))
}

/// A file being produced next to its final place: complete or absent, never
/// half written under the name the inventory uses. Removed if not kept.
pub struct Draft {
    path: PathBuf,
    target: PathBuf,
}

impl Draft {
    pub fn new(target: &Path) -> Self {
        let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        Draft { path: target.with_file_name(format!(".{name}.partial")), target: target.to_path_buf() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Put it in place, over an earlier version if there is one.
    pub fn keep(self) -> std::io::Result<()> {
        std::fs::File::open(&self.path).and_then(|file| file.sync_all()).or_else(|error| {
            // Windows only syncs a file opened for writing.
            if cfg!(windows) { Ok(()) } else { Err(error) }
        })?;
        std::fs::rename(&self.path, &self.target)
    }
}

impl Drop for Draft {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Copy `from` into place as `to`, all or nothing.
pub fn copy_whole(from: &Path, to: &Path) -> std::io::Result<()> {
    let draft = Draft::new(to);
    std::fs::copy(from, draft.path())?;
    draft.keep()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_busy_vm_refuses_other_work_until_it_is_done() {
        let claim = claim("busy-test", "Debian", "instantané").unwrap();
        assert!(ensure_free("busy-test", "Debian").unwrap_err().contains("instantané"));
        assert!(super::claim("busy-test", "Debian", "copie").is_err());
        assert!(ensure_free("another", "Other").is_ok());
        drop(claim);
        assert!(ensure_free("busy-test", "Debian").is_ok());
    }

    #[test]
    fn a_failed_copy_leaves_the_previous_file_whole() {
        let dir = std::env::temp_dir().join(format!("virtua-draft-{}", crate::random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        let disk = dir.join("vm.qcow2");
        std::fs::write(&disk, b"live").unwrap();
        assert!(copy_whole(&dir.join("absent"), &disk).is_err());
        assert_eq!(std::fs::read(&disk).unwrap(), b"live");
        std::fs::write(dir.join("snapshot"), b"older").unwrap();
        copy_whole(&dir.join("snapshot"), &disk).unwrap();
        assert_eq!(std::fs::read(&disk).unwrap(), b"older");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

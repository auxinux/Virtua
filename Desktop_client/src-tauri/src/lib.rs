mod agent;
mod appearance;
mod cloud;
mod busy;
mod companion;
mod disposable;
mod containers;
mod docker;
mod downloads;
mod engines;
mod localsock;
mod netprobe;
mod firmware;
use firmware::UefiFirmware;
mod platform;
mod proxmox;
mod msdownload;
mod quickcreate;
mod secrets;
mod unified;
mod wininstall;

const KEYCHAIN_SERVICE: &str = "ca.auxinux.virtua.desktop";
const REFRESH_TOKEN_ACCOUNT: &str = "desktop-refresh-token";
const ENDPOINT_ACCOUNT: &str = "desktop-endpoint";
const DEVICE_NAME_ACCOUNT: &str = "desktop-device-name";
const INSTALLATION_ID_ACCOUNT: &str = "desktop-installation-id";

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalBinaryStatus {
    path: Option<String>,
    available: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalQemuDiagnostics {
    os: String,
    host_arch: String,
    accelerator: Option<String>,
    qemu_img: LocalBinaryStatus,
    qemu_system_arm64: LocalBinaryStatus,
    qemu_system_amd64: LocalBinaryStatus,
    homebrew: LocalBinaryStatus,
    ready: bool,
    host: platform::HostProfile,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalHostMetrics {
    computer_name: String,
    cpu_usage: f32,
    memory_usage: f32,
    storage_usage: f32,
    uptime_seconds: Option<u64>,
    total_cores: u32,
    virtualization_cores: u32,
    total_memory_gib: f32,
    virtualization_memory_gib: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalStorageFile {
    name: String,
    path: String,
    size: u64,
    modified_at: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalDockerImage {
    repository: String,
    tag: String,
    image_id: String,
    size: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalStorageInventory {
    iso: Vec<LocalStorageFile>,
    templates: Vec<LocalStorageFile>,
    disks: Vec<LocalStorageFile>,
    snapshots: Vec<LocalStorageFile>,
    exports: Vec<LocalStorageFile>,
    /// Floppy images (≤ 2.88 MB) of the ISO library.
    floppies: Vec<LocalStorageFile>,
    docker_images: Vec<LocalDockerImage>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalContainerResource {
    id: String,
    kind: String,
    name: String,
    image: Option<String>,
    state: String,
    ip: Option<String>,
    ports: Option<String>,
    cpu_usage: Option<f32>,
    memory_usage: Option<f32>,
    uptime_seconds: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalCreateContainerPayload {
    kind: String,
    name: String,
    image: Option<String>,
    cpu: Option<u16>,
    memory_mib: Option<u32>,
    disk_gib: Option<u32>,
    network: Option<String>,
    restart_policy: Option<String>,
    ports: Option<String>,
    privileged: Option<bool>,
    nesting: Option<bool>,
    autostart: Option<bool>,
    root_password: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTemplateItem {
    category: String,
    architecture: String,
    name: String,
    url: String,
    size: Option<String>,
    modified_at: Option<String>,
    display_name: Option<String>,
    description: Option<String>,
    cpu: Option<u16>,
    ram: Option<u32>,
    disk: Option<String>,
    metadata_url: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Default, Clone)]
struct TemplateMetadata {
    #[serde(default, rename = "Name", alias = "name")]
    name: Option<String>,
    #[serde(
        default,
        rename = "Desc",
        alias = "desc",
        alias = "description",
        alias = "Description"
    )]
    desc: Option<String>,
    #[serde(default, rename = "CPU", alias = "cpu")]
    cpu: Option<u16>,
    #[serde(default, rename = "RAM", alias = "ram")]
    ram: Option<u32>,
    #[serde(default, rename = "DISK", alias = "disk")]
    disk: Option<String>,
    #[serde(
        default,
        rename = "ARCH",
        alias = "arch",
        alias = "architecture",
        alias = "Architecture"
    )]
    arch: Option<String>,
    #[serde(default, rename = "TPM2", alias = "tpm2", alias = "Tpm2")]
    tpm2: Option<bool>,
    #[serde(
        default,
        rename = "SECUREBOOT",
        alias = "secureBoot",
        alias = "secure_boot",
        alias = "SecureBoot"
    )]
    secure_boot: Option<bool>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadProgressEvent {
    id: String,
    name: String,
    received: u64,
    total: Option<u64>,
    progress: Option<f32>,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTemplateRequest {
    category: String,
    architecture: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadTemplatePayload {
    category: String,
    architecture: String,
    name: String,
    url: String,
    metadata_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportTemplatePayload {
    vm_id: String,
    template_name: String,
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportTemplatePayload {
    template_path: String,
    architecture: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteStorageFilePayload {
    kind: String,
    path: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LocalSnapshot {
    id: String,
    vm_id: String,
    name: String,
    path: String,
    size: u64,
    created_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateSnapshotPayload {
    vm_id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotActionPayload {
    vm_id: String,
    snapshot_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LocalStorageConfig {
    vm_config_dir: String,
    disk_dir: String,
    iso_dir: String,
    snapshot_dir: String,
    export_dir: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LocalVm {
    id: String,
    name: String,
    architecture: String,
    cpu: u16,
    memory_mib: u32,
    disk_gib: u32,
    disk_path: String,
    iso_path: Option<String>,
    /// Second CD-ROM, for a driver disc (virtio-win) next to the installer:
    /// Windows asks for storage/network drivers mid-setup and a single drive
    /// meant ejecting the installer to provide them.
    #[serde(default)]
    driver_iso_path: Option<String>,
    /// `windows` or `other`. Decides the devices a guest without virtio
    /// drivers can use (USB CD-ROM, PCI network) on ARM64.
    #[serde(default = "default_guest_os")]
    guest_os: String,
    /// Windows only, while an installer is mounted: hand setup an
    /// autounattend.xml lifting the TPM / Secure Boot / RAM checks. QEMU's
    /// ARM firmware has no Secure Boot, so Windows 11 refuses to install
    /// without it.
    #[serde(default = "default_true")]
    windows_setup_bypass: bool,
    network: String,
    #[serde(default = "default_network_model")]
    network_model: String,
    #[serde(default = "default_gpu_model")]
    gpu_model: String,
    #[serde(default = "default_disk_bus")]
    disk_bus: String,
    #[serde(default)]
    tpm2: bool,
    #[serde(default)]
    secure_boot: bool,
    state: String,
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    vnc_port: Option<u16>,
    #[serde(default)]
    spice_port: Option<u16>,
    #[serde(default)]
    spice_password: Option<String>,
    #[serde(default)]
    qmp_port: Option<u16>,
    #[serde(default)]
    qga_port: Option<u16>,
    /// Loopback port of the Agent Virtua's virtio-serial channel.
    #[serde(default)]
    agent_port: Option<u16>,
    /// Version of the Agent Virtua last seen in the guest.
    #[serde(default)]
    virtua_agent: Option<String>,
    #[serde(default)]
    guest_ip: Option<String>,
    #[serde(default)]
    guest_agent_running: bool,
    #[serde(default)]
    qga_last_probe_at: Option<u64>,
    #[serde(default)]
    cpu_usage: Option<f32>,
    #[serde(default)]
    memory_usage: Option<f32>,
    #[serde(default)]
    uptime_seconds: Option<u64>,
    /// What the last start had to give up on (acceleration, SPICE, audio…) so
    /// the UI can explain a degraded VM instead of leaving the user guessing.
    #[serde(default)]
    startup_notes: Option<String>,
    /// Loopback port forwarded to the guest's RDP (3389) while it runs, for
    /// the Unified mode. Windows guests on the NAT network only.
    #[serde(default)]
    rdp_port: Option<u16>,
    /// Unified mode: Windows apps of this VM open as host windows (RemoteApp).
    #[serde(default)]
    unified: bool,
    /// Windows account the Unified mode logs on with; its password lives in
    /// the OS keychain, never in the inventory.
    #[serde(default)]
    unified_user: Option<String>,
    /// Quick create: unattended installation still in progress.
    #[serde(default)]
    autoinstall: Option<quickcreate::AutoInstall>,
    /// Disposable VM: copy-on-write overlay on a base (disposable.rs).
    #[serde(default)]
    disposable: Option<disposable::Disposable>,
    /// Floppy image in drive A: (raw .img/.ima/.vfd).
    #[serde(default)]
    floppy_path: Option<String>,
    /// x86 chipset: `auto` (q35), `q35` or `pc` (i440FX).
    #[serde(default = "default_auto")]
    machine: String,
    /// QEMU CPU model, or `auto` (Virtua's choice for the accelerator).
    #[serde(default = "default_auto")]
    cpu_model: String,
    /// Period CPU (286 … Pentium 4) run at roughly its own speed: emulated
    /// (TCG) with `-icount`, so DOS games are not ten times too fast.
    #[serde(default)]
    period_speed: bool,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalCreateVmPayload {
    name: String,
    architecture: String,
    cpu: u16,
    memory_mib: u32,
    disk_gib: u32,
    iso_path: Option<String>,
    driver_iso_path: Option<String>,
    guest_os: Option<String>,
    windows_setup_bypass: Option<bool>,
    network: Option<String>,
    network_model: Option<String>,
    gpu_model: Option<String>,
    disk_bus: Option<String>,
    tpm2: Option<bool>,
    secure_boot: Option<bool>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    cpu_model: Option<String>,
    #[serde(default)]
    period_speed: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalUpdateVmPayload {
    name: Option<String>,
    image: Option<String>,
    driver_image: Option<String>,
    /// Floppy image for drive A: ("" ejects it).
    floppy_image: Option<String>,
    machine: Option<String>,
    cpu_model: Option<String>,
    period_speed: Option<bool>,
    guest_os: Option<String>,
    windows_setup_bypass: Option<bool>,
    cpu: Option<u16>,
    memory_mib: Option<u32>,
    network: Option<String>,
    network_model: Option<String>,
    gpu_model: Option<String>,
    disk_bus: Option<String>,
    tpm2: Option<bool>,
    secure_boot: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePlatform {
    distro: String,
    auxinux: bool,
    os: String,
    arch: String,
    mobile: bool,
}

fn account_for_key(key: &str) -> Result<&'static str, String> {
    match key {
        "endpoint" => Ok(ENDPOINT_ACCOUNT),
        "deviceName" => Ok(DEVICE_NAME_ACCOUNT),
        "installationId" => Ok(INSTALLATION_ID_ACCOUNT),
        _ => Err("invalid setting key".to_string()),
    }
}

fn app_support_dir() -> Result<PathBuf, String> {
    platform::data_dir()
}

fn local_state_dir() -> Result<PathBuf, String> {
    Ok(app_support_dir()?.join("Local"))
}

fn default_storage_config() -> Result<LocalStorageConfig, String> {
    let root = local_state_dir()?;
    Ok(LocalStorageConfig {
        vm_config_dir: root.join("VMs").to_string_lossy().to_string(),
        disk_dir: root.join("Disks").to_string_lossy().to_string(),
        iso_dir: root.join("ISOs").to_string_lossy().to_string(),
        snapshot_dir: root.join("Snapshots").to_string_lossy().to_string(),
        export_dir: root.join("Exports").to_string_lossy().to_string(),
    })
}

fn storage_config_path() -> Result<PathBuf, String> {
    Ok(local_state_dir()?.join("storage.json"))
}

fn inventory_path() -> Result<PathBuf, String> {
    Ok(local_state_dir()?.join("local-vms.json"))
}

fn snapshots_index_path() -> Result<PathBuf, String> {
    Ok(local_state_dir()?.join("snapshots.json"))
}

fn template_cache_dir() -> Result<PathBuf, String> {
    Ok(local_state_dir()?.join("Templates"))
}

fn now_string() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn now_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("local-vm-{}", nanos)
}

fn normalize_arch(arch: &str) -> String {
    match arch {
        "aarch64" | "arm64" => "arm64".to_string(),
        "x86_64" | "amd64" => "amd64".to_string(),
        other => other.to_string(),
    }
}

fn default_network_model() -> String {
    "virtio".to_string()
}

fn default_gpu_model() -> String {
    "virtio".to_string()
}

fn default_disk_bus() -> String {
    "virtio".to_string()
}

fn default_auto() -> String {
    "auto".to_string()
}

fn default_true() -> bool {
    true
}

fn default_guest_os() -> String {
    "other".to_string()
}

fn normalize_guest_os(value: Option<String>) -> String {
    match value.unwrap_or_default().to_ascii_lowercase().as_str() {
        "windows" | "win" => "windows".to_string(),
        _ => default_guest_os(),
    }
}

/// Windows installers are recognisable by name (`Win11_23H2_…`,
/// `windows-11-arm64.iso`, `26100…CLIENT…`); anything else is treated as a
/// guest that ships virtio drivers.
fn guess_guest_os(iso_path: Option<&str>) -> String {
    let name = iso_path
        .map(|path| {
            Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default()
        })
        .unwrap_or_default();
    let windows = name.starts_with("win")
        || name.contains("windows")
        || name.contains("_client")
        || name.contains("clientconsumer")
        || name.contains("clientbusiness");
    if windows && !name.contains("virtio") {
        "windows".to_string()
    } else {
        default_guest_os()
    }
}

fn normalize_disk_bus(architecture: &str, value: Option<String>) -> String {
    match value.unwrap_or_else(default_disk_bus).as_str() {
        "nvme" => "nvme".to_string(),
        // Real IDE (PIIX on i440FX, the ICH9 ports on q35): what DOS, Windows
        // 9x/XP and old installers read without any driver.
        "ide" if architecture != "arm64" => "ide".to_string(),
        // `virt` has no AHCI controller: an ARM64 SATA request becomes virtio.
        "sata" | "ahci" if architecture != "arm64" => "sata".to_string(),
        _ => "virtio".to_string(),
    }
}

/// Fresh VMs installed from an ISO get a disk their installer can see without
/// extra drivers — "no disk found" was the single most common way a local VM
/// looked broken. x86 gets SATA. Windows on ARM has no AHCI driver story on
/// `virt` but ships an NVMe driver, so it gets NVMe. Linux on ARM keeps
/// virtio, which every arm64 kernel carries. Templates keep their virtio disk.
fn default_disk_bus_for_new_vm(architecture: &str, iso_path: Option<&str>, guest_os: &str) -> String {
    if !iso_path.map(|p| !p.trim().is_empty()).unwrap_or(false) {
        return "virtio".to_string();
    }
    match (architecture, guest_os) {
        ("arm64", "windows") => "nvme".to_string(),
        ("arm64", _) => "virtio".to_string(),
        _ => "sata".to_string(),
    }
}

fn normalize_network_mode(value: Option<String>) -> String {
    match value.unwrap_or_else(|| "user".to_string()).as_str() {
        "isolated" => "isolated".to_string(),
        "vmnet-shared" => "vmnet-shared".to_string(),
        "vmnet-bridged" => "vmnet-bridged".to_string(),
        "user" | "nat" | "" => "user".to_string(),
        other => other.to_string(),
    }
}

fn normalize_network_model(value: Option<String>) -> String {
    match value.unwrap_or_else(default_network_model).as_str() {
        "e1000" => "e1000".to_string(),
        "rtl8139" => "rtl8139".to_string(),
        // DOS packet drivers, Windows 3.x/9x: NE2000 and AMD PCnet.
        "ne2k_pci" => "ne2k_pci".to_string(),
        "pcnet" => "pcnet".to_string(),
        _ => "virtio".to_string(),
    }
}

fn normalize_gpu_model(value: Option<String>) -> String {
    match value.unwrap_or_else(default_gpu_model).as_str() {
        "std" => "std".to_string(),
        "qxl" => "qxl".to_string(),
        "cirrus" => "cirrus".to_string(),
        _ => "virtio".to_string(),
    }
}

fn effective_network_model(architecture: &str, model: &str) -> String {
    let normalized = normalize_network_model(Some(model.to_string()));
    if architecture == "amd64" && normalized == "virtio" {
        // Les invités x86 émulés sont plus fiables avec e1000 pendant l'installation
        // et avec plusieurs templates qui ne montent pas automatiquement virtio-net-pci.
        return "e1000".to_string();
    }
    normalized
}

fn append_gpu_args(command: &mut Command, architecture: &str, gpu_model: &str) {
    let device = match normalize_gpu_model(Some(gpu_model.to_string())).as_str() {
        "std" if architecture == "arm64" => "ramfb",
        "std" => "VGA",
        "qxl" => "qxl-vga",
        "cirrus" => "cirrus-vga",
        _ if architecture == "arm64" => "virtio-gpu-pci",
        _ => "virtio-vga",
    };
    command.arg("-device").arg(device);
}

/// Host-specific disk I/O settings of a tuned launch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct DiskTuning {
    /// virtio-blk served by a dedicated I/O thread instead of the QEMU main
    /// loop (which also runs the console, QMP and the network).
    iothread: bool,
    /// `aio=` backend; `None` keeps QEMU's default (threads).
    aio: Option<&'static str>,
}

impl DiskTuning {
    fn for_launch(plan: &LaunchPlan) -> Self {
        Self::for_host(env::consts::OS, &plan.accelerator, plan.tuned)
    }

    fn for_host(os: &str, accelerator: &str, tuned: bool) -> Self {
        if !tuned {
            return Self::default();
        }
        match os {
            // io_uring: fewer syscalls and no thread pool per request; the
            // AuxiNux and Debian 13 QEMU builds have it.
            "linux" if accelerator == "kvm" => Self { iothread: true, aio: Some("io_uring") },
            "linux" | "macos" => Self { iothread: true, aio: None },
            // QEMU's Windows I/O threads are less proven: keep the defaults.
            _ => Self::default(),
        }
    }

    fn drive_options(&self) -> String {
        // detect-zeroes turns guest zero-fills (Windows formats, `fstrim`) into
        // holes in the qcow2 instead of gigabytes of written zeroes.
        let mut options = "cache=writeback,discard=unmap,detect-zeroes=unmap".to_string();
        if let Some(aio) = self.aio {
            options.push_str(",aio=");
            options.push_str(aio);
        }
        options
    }
}

fn append_disk_args(
    command: &mut Command,
    architecture: &str,
    disk_path: &str,
    disk_bus: &str,
    tuning: &DiskTuning,
) {
    let options = tuning.drive_options();
    if disk_bus == "ide" && architecture != "arm64" {
        // Primary master: the CD-ROMs use IDE indexes 2 and 3.
        command.arg("-drive").arg(format!(
            "file={},if=ide,index=0,media=disk,format=qcow2,{}",
            disk_path, options
        ));
        return;
    }
    if disk_bus == "sata" || disk_bus == "nvme" {
        command.arg("-drive").arg(format!(
            "file={},if=none,id=virtua-disk0,format=qcow2,{}",
            disk_path, options
        ));
        if disk_bus == "nvme" {
            command
                .arg("-device")
                .arg("nvme,drive=virtua-disk0,serial=virtua-disk0,bootindex=1");
        } else {
            command
                .arg("-device")
                .arg("ich9-ahci,id=virtua-ahci")
                .arg("-device")
                .arg("ide-hd,drive=virtua-disk0,bus=virtua-ahci.0,bootindex=1");
        }
        return;
    }
    let iothread = if tuning.iothread { ",iothread=virtua-io0" } else { "" };
    if architecture == "arm64" {
        // An explicit device so the disk can carry a boot index: the CD-ROMs
        // of an ARM64 VM are USB and need an order relative to it.
        command.arg("-drive").arg(format!(
            "file={},if=none,id=virtua-disk0,format=qcow2,{}",
            disk_path, options
        ));
        command
            .arg("-device")
            .arg(format!("virtio-blk-pci,drive=virtua-disk0{},bootindex=1", iothread));
        return;
    }
    if tuning.iothread {
        // Same device as `if=virtio` (no boot index: x86 keeps `-boot order`),
        // spelled out so it can be bound to the I/O thread.
        command.arg("-drive").arg(format!(
            "file={},if=none,id=virtua-disk0,format=qcow2,{}",
            disk_path, options
        ));
        command
            .arg("-device")
            .arg(format!("virtio-blk-pci,drive=virtua-disk0{}", iothread));
        return;
    }
    command.arg("-drive").arg(format!(
        "file={},if=virtio,format=qcow2,{}",
        disk_path, options
    ));
}

/// Devices only a tuned launch adds: none is needed to boot, all of them
/// make the guest faster or lighter on the host.
fn append_tuned_devices(command: &mut Command, vm: &LocalVm, plan: &LaunchPlan) {
    // Entropy from the host: first boots (SSH keys, TLS, Windows setup) no
    // longer stall waiting for randomness.
    // `rng-builtin` (QEMU 5.1+) needs no /dev/urandom, so Windows hosts too.
    command.args(["-object", "rng-builtin,id=virtua-rng"]);
    command.args(["-device", "virtio-rng-pci,rng=virtua-rng"]);
    if env::consts::OS == "linux" && plan.accelerator == "kvm" {
        // The guest hands freed RAM back to the host: a Windows VM no longer
        // holds on to its whole budget after a peak.
        command.args(["-device", "virtio-balloon-pci,free-page-reporting=on"]);
    }
    if vm.guest_os == "windows" && vm.architecture != "arm64" {
        // Windows keeps its RTC in local time; slew catches up lost ticks
        // after a host stall instead of jumping the guest clock.
        command.args(["-rtc", "base=localtime,driftfix=slew"]);
        if plan.accelerator == "kvm" {
            command.args(["-global", "kvm-pit.lost_tick_policy=delay"]);
        }
    }
}

fn validate_qemu_path(path: &str, label: &str) -> Result<(), String> {
    // QEMU splits -drive options on commas.
    if path.contains(',') || path.contains('\n') || path.contains('\r') {
        return Err(format!("Chemin {} invalide (',' non autorise)", label));
    }
    Ok(())
}

/// The installer and the driver disc. On x86 both are ATAPI drives on the q35
/// chipset AHCI. ARM64 `virt` has no IDE/AHCI, and `-cdrom` there silently
/// becomes a virtio-blk disk — invisible to Windows setup, which then asked
/// for "a media driver". USB mass storage on the xHCI controller is read by
/// every ARM64 installer, Windows included.
fn append_cdrom_args(
    command: &mut Command,
    architecture: &str,
    iso_path: Option<&str>,
    driver_iso_path: Option<&str>,
) -> Result<(), String> {
    let iso = iso_path.map(str::trim).filter(|p| !p.is_empty());
    let drivers = driver_iso_path.map(str::trim).filter(|p| !p.is_empty());
    if let Some(path) = iso {
        validate_qemu_path(path, "ISO")?;
    }
    if let Some(path) = drivers {
        validate_qemu_path(path, "ISO pilotes")?;
    }

    if architecture == "arm64" {
        for (index, path, bootindex) in [(0, iso, Some(0)), (1, drivers, None)] {
            let Some(path) = path else { continue };
            command.arg("-drive").arg(format!(
                "file={},if=none,id=virtua-cd{},media=cdrom,readonly=on",
                path, index
            ));
            let mut device = format!("usb-storage,drive=virtua-cd{},removable=on", index);
            if let Some(boot) = bootindex {
                device.push_str(&format!(",bootindex={}", boot));
            }
            command.arg("-device").arg(device);
        }
        return Ok(());
    }

    if let Some(path) = iso {
        // `order=dc` falls through to the disk when the ISO is not bootable,
        // instead of the old `-boot d` which pinned the VM to a CD-ROM it
        // could never leave.
        command
            .arg("-cdrom")
            .arg(path)
            .arg("-boot")
            .arg("order=dc,menu=on");
    }
    if let Some(path) = drivers {
        // `-cdrom` is IDE index 2; the driver disc takes the next port.
        command
            .arg("-drive")
            .arg(format!("file={},if=ide,index=3,media=cdrom,readonly=on", path));
    }
    Ok(())
}

/// Raw floppy images: up to 2.88 MB (ED); 1.2/1.44/1.68/1.72 MB formats too.
const FLOPPY_MAX_BYTES: u64 = 2_949_120;

/// Drive A:. q35 has no floppy controller of its own (`isa-fdc` on its LPC
/// bridge); ARM64 `virt` has no ISA at all, so the image is a removable USB
/// disk there. A floppy has no boot index: BIOS VMs boot it first only when
/// no installer ISO is mounted (a DOS boot disk), otherwise it is just A:.
fn append_floppy_args(command: &mut Command, architecture: &str, machine: &str, floppy: Option<&str>, iso: Option<&str>) -> Result<(), String> {
    let Some(path) = floppy.map(str::trim).filter(|p| !p.is_empty()) else { return Ok(()) };
    validate_qemu_path(path, "disquette")?;
    if machine == "pc" && architecture != "arm64" {
        // i440FX has its own floppy controller on the ISA bus.
        command.arg("-drive").arg(format!("if=floppy,index=0,format=raw,file={path}"));
        if iso.map(str::trim).filter(|p| !p.is_empty()).is_none() {
            command.args(["-boot", "order=ac,menu=on"]);
        }
        return Ok(());
    }
    command
        .arg("-drive")
        .arg(format!("if=none,id=virtua-fd0,format=raw,file={path}"));
    if architecture == "arm64" {
        command.arg("-device").arg("usb-storage,drive=virtua-fd0,removable=on");
        return Ok(());
    }
    command.args(["-device", "isa-fdc,id=virtua-fdc", "-device", "floppy,drive=virtua-fd0,bus=virtua-fdc.0,unit=0"]);
    if iso.map(str::trim).filter(|p| !p.is_empty()).is_none() {
        command.args(["-boot", "order=ac,menu=on"]);
    }
    Ok(())
}

fn validate_floppy(path: &str) -> Result<(), String> {
    let lower = path.to_lowercase();
    if ![".img", ".ima", ".vfd", ".flp"].iter().any(|ext| lower.ends_with(ext)) {
        return Err("Disquette : image .img, .ima, .vfd ou .flp attendue".into());
    }
    let size = fs::metadata(path).map_err(|_| format!("Disquette introuvable : {path}"))?.len();
    if size == 0 || size > FLOPPY_MAX_BYTES {
        return Err(format!("« {path} » n’est pas une image de disquette (2,88 Mo au plus)."));
    }
    Ok(())
}

/// A VM with the defaults of a new one (used by the disposable VMs).
#[allow(clippy::too_many_arguments)]
fn new_local_vm(
    id: String,
    name: String,
    architecture: &str,
    cpu: u16,
    memory_mib: u32,
    disk_gib: u32,
    disk_path: String,
    guest_os: &str,
) -> LocalVm {
    let timestamp = now_string();
    let value = serde_json::json!({
        "id": id, "name": name, "architecture": architecture, "cpu": cpu, "memoryMib": memory_mib,
        "diskGib": disk_gib, "diskPath": disk_path, "guestOs": guest_os, "network": "user",
        "state": "stopped", "createdAt": timestamp, "updatedAt": timestamp,
    });
    serde_json::from_value(value).expect("LocalVm defaults")
}

fn append_network_args(
    command: &mut Command,
    architecture: &str,
    mode: &str,
    model: &str,
    guest_os: &str,
    rdp_forward: Option<&(String, u16)>,
) {
    let mode = normalize_network_mode(Some(mode.to_string()));
    if mode == "isolated" {
        return;
    }

    let netdev = match mode.as_str() {
        "vmnet-shared" if env::consts::OS == "macos" => "vmnet-shared,id=net0".to_string(),
        "vmnet-bridged" if env::consts::OS == "macos" => {
            "vmnet-bridged,id=net0,ifname=en0".to_string()
        }
        // Unified mode: the guest's RDP is reachable on loopback only, never
        // from the network the host is on.
        _ => match rdp_forward {
            Some((address, port)) => format!("user,id=net0,hostfwd=tcp:{address}:{port}-:3389"),
            None => "user,id=net0".to_string(),
        },
    };
    command.arg("-netdev").arg(netdev);

    let effective_model = effective_network_model(architecture, model);
    let device = match effective_model.as_str() {
        "e1000" => "e1000,netdev=net0",
        "rtl8139" => "rtl8139,netdev=net0",
        "ne2k_pci" => "ne2k_pci,netdev=net0",
        "pcnet" => "pcnet,netdev=net0",
        // The virtio-win NetKVM driver binds to the PCI transport only. Linux
        // guests keep the MMIO device so their interface name does not move.
        _ if architecture == "arm64" && guest_os == "windows" => "virtio-net-pci,netdev=net0",
        _ if architecture == "arm64" => "virtio-net-device,netdev=net0",
        _ => "virtio-net-pci,netdev=net0",
    };
    command.arg("-device").arg(device);
}

fn find_binary(binary: &str) -> Option<String> {
    platform::resolve(binary)
}

fn find_free_port_excluding(start: u16, end: u16, reserved: &[u16]) -> Option<u16> {
    (start..=end)
        .filter(|port| !reserved.contains(port))
        .find(|port| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok())
}

fn tail_file(path: &Path, max_bytes: usize) -> Option<String> {
    let raw = fs::read(path).ok()?;
    let start = raw.len().saturating_sub(max_bytes);
    Some(String::from_utf8_lossy(&raw[start..]).trim().to_string())
}

fn qmp_execute(port: u16, execute: &str) -> Result<(), String> {
    let mut stream = localsock::connect(localsock::Channel::Qmp, port, Duration::from_millis(800))
        .map_err(|err| format!("Connexion QMP impossible: {}", err))?;
    stream
        .set_read_timeout(Some(Duration::from_millis(800)))
        .map_err(|err| err.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_millis(800)))
        .map_err(|err| err.to_string())?;

    let mut buffer = [0_u8; 4096];
    let _ = stream.read(&mut buffer);

    stream
        .write_all(br#"{"execute":"qmp_capabilities"}"#)
        .and_then(|_| stream.write_all(b"\r\n"))
        .map_err(|err| format!("QMP capabilities impossible: {}", err))?;
    let _ = stream.read(&mut buffer);

    let command = format!(r#"{{"execute":"{}"}}"#, execute);
    stream
        .write_all(command.as_bytes())
        .and_then(|_| stream.write_all(b"\r\n"))
        .map_err(|err| format!("Commande QMP impossible: {}", err))?;
    Ok(())
}

/// The guest agent is a Unix socket in a private directory on macOS/Linux
/// and a loopback TCP chardev on Windows, where QEMU cannot serve
/// `socket,path=…` (see localsock.rs).
// ── One guest-agent client at a time ───────────────────────────────────────
// QEMU's chardev socket serves one client and listens with a backlog of 1.
// The periodic probes (state, IP) and the Unified mode used to connect on
// their own: on macOS a connection beyond the backlog is reset outright
// ("Connection reset by peer", os error 54) — Unified mode then failed with
// "Agent invité injoignable". Every agent exchange now takes the port's lock.

fn qga_port_lock(port: u16) -> &'static Mutex<()> {
    static LOCKS: std::sync::OnceLock<Mutex<std::collections::HashMap<u16, &'static Mutex<()>>>> = std::sync::OnceLock::new();
    let mut locks = LOCKS.get_or_init(|| Mutex::new(std::collections::HashMap::new())).lock().unwrap_or_else(|e| e.into_inner());
    *locks.entry(port).or_insert_with(|| Box::leak(Box::new(Mutex::new(()))))
}

/// The port's lock, waiting at most `wait` for whoever holds it.
pub(crate) fn qga_lock(port: u16, wait: Duration) -> Option<std::sync::MutexGuard<'static, ()>> {
    let lock = qga_port_lock(port);
    let deadline = std::time::Instant::now() + wait;
    loop {
        match lock.try_lock() {
            Ok(guard) => return Some(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    }
}

/// Connect to the agent's chardev, retrying a reset / refused connection
/// (another client of the single-client socket, or QEMU still starting).
pub(crate) fn qga_connect(port: u16, timeout: Duration) -> std::io::Result<localsock::LocalStream> {
    let mut attempt = 0;
    loop {
        match localsock::connect(localsock::Channel::Qga, port, timeout) {
            Ok(stream) => return Ok(stream),
            Err(err)
                if attempt < 6
                    && matches!(
                        err.kind(),
                        std::io::ErrorKind::ConnectionReset
                            | std::io::ErrorKind::ConnectionRefused
                            | std::io::ErrorKind::ConnectionAborted
                            | std::io::ErrorKind::NotFound
                    ) =>
            {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
            Err(err) => return Err(err),
        }
    }
}

fn qga_execute(port: u16, execute: &str) -> Result<serde_json::Value, String> {
    let _guard = qga_lock(port, Duration::from_secs(5)).ok_or("Agent invité occupé")?;
    qga_execute_locked(port, execute)
}

/// `qga_execute` for a caller already holding the port's lock.
fn qga_execute_locked(port: u16, execute: &str) -> Result<serde_json::Value, String> {
    let mut stream = qga_connect(port, Duration::from_millis(600))
        .map_err(|err| format!("Connexion QEMU guest agent impossible: {}", err))?;
    stream
        .set_read_timeout(Some(Duration::from_millis(650)))
        .map_err(|err| err.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_millis(650)))
        .map_err(|err| err.to_string())?;

    // Flush anything the agent queued before we attached.
    let _ = stream.write_all(b"\xff{\"execute\":\"guest-sync\",\"arguments\":{\"id\":1}}\n");
    let mut discard = [0_u8; 4096];
    let _ = stream.read(&mut discard);

    let command = format!(r#"{{"execute":"{}"}}"#, execute);
    stream
        .write_all(command.as_bytes())
        .and_then(|_| stream.write_all(b"\n"))
        .map_err(|err| format!("Commande QGA impossible: {}", err))?;

    let mut raw = Vec::with_capacity(16384);
    let mut buffer = [0_u8; 4096];
    for _ in 0..8 {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(size) => {
                raw.extend_from_slice(&buffer[..size]);
                if raw.ends_with(b"\n") {
                    break;
                }
            }
            Err(err)
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                break
            }
            Err(err) => return Err(format!("Lecture QGA impossible: {}", err)),
        }
    }
    let raw = String::from_utf8_lossy(&raw);
    let line = raw
        .lines()
        .rev()
        .find(|line| line.trim_start().starts_with('{') && line.contains("\"return\""))
        .unwrap_or(raw.trim());
    if line.is_empty() {
        return Err("Reponse QGA vide".to_string());
    }
    serde_json::from_str(line).map_err(|err| format!("Reponse QGA invalide: {}", err))
}

fn qga_guest_ip(port: u16) -> Option<String> {
    let response = qga_execute_locked(port, "guest-network-get-interfaces").ok()?;
    let interfaces = response.get("return")?.as_array()?;
    for interface in interfaces {
        let name = interface
            .get("name")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        if name == "lo" {
            continue;
        }
        let Some(addresses) = interface
            .get("ip-addresses")
            .and_then(|value| value.as_array())
        else {
            continue;
        };
        for address in addresses {
            let ip_type = address
                .get("ip-address-type")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            let ip = address
                .get("ip-address")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            if ip_type == "ipv4" && !ip.starts_with("127.") && !ip.is_empty() {
                return Some(ip.to_string());
            }
        }
    }
    None
}

fn qga_is_running(port: u16) -> bool {
    qga_execute_locked(port, "guest-ping").is_ok()
}

/// What the guest agent of a VM last said. Asking takes up to 1.3 s per VM
/// without an agent; it used to be done during the inventory refresh, with the
/// lock held: three such VMs froze every action for seconds, every 10 s.
#[derive(Clone, Default)]
struct GuestProbe {
    asked: Option<std::time::Instant>,
    pending: bool,
    answer: Option<(bool, Option<String>)>,
}

static GUEST_PROBES: Mutex<std::collections::BTreeMap<u16, GuestProbe>> = Mutex::new(std::collections::BTreeMap::new());

fn guest_probes() -> std::sync::MutexGuard<'static, std::collections::BTreeMap<u16, GuestProbe>> {
    GUEST_PROBES.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// (agent running, IP) last seen behind `port`, asked again off this thread
/// when older than 10 s. `ask` returns `None` when it could not tell.
fn guest_probe(port: u16, ask: impl FnOnce() -> Option<(bool, Option<String>)> + Send + 'static) -> Option<(bool, Option<String>)> {
    let mut probes = guest_probes();
    let probe = probes.entry(port).or_default();
    if !probe.pending && probe.asked.is_none_or(|at| at.elapsed() >= Duration::from_secs(10)) {
        probe.pending = true;
        probe.asked = Some(std::time::Instant::now());
        std::thread::spawn(move || {
            let answer = ask();
            // Gone meanwhile: the VM stopped, its port may serve another one.
            if let Some(probe) = guest_probes().get_mut(&port) {
                probe.pending = false;
                if answer.is_some() {
                    probe.answer = answer;
                }
            }
        });
    }
    probe.answer.clone()
}

fn clear_vm_guest_agent_state(vm: &mut LocalVm) {
    if let Some(port) = vm.agent_port.take() {
        agent::forget(port);
        guest_probes().remove(&port);
    }
    if let Some(port) = vm.qga_port.take() {
        guest_probes().remove(&port);
    }
    vm.guest_ip = None;
    vm.guest_agent_running = false;
    vm.qga_last_probe_at = None;
}

/// One writer at a time for the on-disk inventory. Every mutating command used
/// to read/modify/write `local-vms.json` concurrently with the 7 s UI refresh,
/// which is how a VM could vanish from the list or come back with stale ports.
static INVENTORY_LOCK: Mutex<()> = Mutex::new(());

fn inventory_guard() -> std::sync::MutexGuard<'static, ()> {
    INVENTORY_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `channel`: a control channel of the VM (VNC: a private Unix socket on
/// macOS/Linux); `None`: plain loopback TCP (SPICE, password protected).
async fn connect_local_port_with_retry(
    channel: Option<localsock::Channel>,
    port: u16,
) -> Result<Box<dyn localsock::AsyncStream>, String> {
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(8);
    loop {
        let attempt = match channel {
            Some(channel) => localsock::connect_async(channel, port).await,
            None => tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .map(|s| {
                    let _ = s.set_nodelay(true);
                    Box::new(s) as Box<dyn localsock::AsyncStream>
                }),
        };
        match attempt {
            Ok(stream) => return Ok(stream),
            Err(err) if tokio::time::Instant::now() < deadline => {
                let _ = err;
                tokio::time::sleep(tokio::time::Duration::from_millis(180)).await;
            }
            Err(err) => return Err(format!("Port local {} indisponible: {}", port, err)),
        }
    }
}

fn negotiate_binary_protocol(
    req: &Request,
    mut response: Response,
) -> Result<Response, ErrorResponse> {
    let wants_binary = req
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(',').any(|protocol| protocol.trim() == "binary"))
        .unwrap_or(false);

    if wants_binary {
        response
            .headers_mut()
            .insert("sec-websocket-protocol", HeaderValue::from_static("binary"));
    }

    Ok(response)
}

/// A PID alone is not proof a VM is alive: the OS recycles PIDs, and a
/// recycled one used to make Virtua believe a stopped VM was running (and then
/// try to talk QMP to an unrelated process). Match the QEMU `-name` too.
fn vm_process_alive(vm: &LocalVm) -> bool {
    let Some(pid) = vm.pid else {
        return false;
    };
    platform::named_qemu_alive(pid, &vm.id) || platform::named_qemu_alive(pid, &vm.name)
}

fn refresh_vm_states(mut vms: Vec<LocalVm>) -> Result<Vec<LocalVm>, String> {
    let mut changed = false;
    let expected: Vec<(u32, Vec<String>)> = vms
        .iter()
        .filter_map(|vm| vm.pid.map(|pid| (pid, vec![vm.id.clone(), vm.name.clone()])))
        .collect();
    let live = platform::qemu_processes(&expected);

    let mut restart: Vec<String> = vec![];
    let mut make_base: Vec<(String, String)> = vec![];
    for vm in &mut vms {
        if vm.pid.is_none() {
            // Left so by an app closed in the middle of a restart.
            if vm.state != "stopped" && !busy::is_restarting(&vm.id) {
                vm.state = "stopped".to_string();
                changed = true;
            }
            vm.vnc_port = None;
            vm.spice_port = None;
            vm.qmp_port = None;
            vm.rdp_port = None;
            vm.cpu_usage = None;
            vm.memory_usage = None;
            vm.uptime_seconds = None;
            continue;
        }
        let Some(&(cpu, memory_bytes, uptime)) = vm.pid.and_then(|pid| live.get(&pid)) else {
            match quickcreate::finish_if_done(vm, true) {
                quickcreate::InstallOutcome::Restart => restart.push(vm.id.clone()),
                quickcreate::InstallOutcome::MakeBase(os) => make_base.push((vm.id.clone(), os)),
                quickcreate::InstallOutcome::Nothing => {}
            }
            stop_local_vm_fields(vm);
            if busy::is_restarting(&vm.id) {
                // On its way back: not a VM the user stopped (the window asks
                // what to do with a disposable one).
                vm.state = "starting".to_string();
            }
            changed = true;
            continue;
        };
        let budget = (vm.memory_mib as f32 * 1024.0 * 1024.0).max(1.0);
        vm.cpu_usage = Some(cpu);
        vm.memory_usage = Some(((memory_bytes as f32 / budget) * 100.0).clamp(0.0, 100.0));
        vm.uptime_seconds = Some(uptime);

        if vm.state != "running" && vm.state != "stopping" {
            vm.state = "running".to_string();
            changed = true;
        }
        // Agent Virtua first: one shared connection, never busy.
        let hello = vm.agent_port.and_then(|port| agent::hello(port).map(|hello| (port, hello)));
        let (running, ip) = if let Some((port, hello)) = hello {
            let version = hello.get("version").and_then(|v| v.as_str()).map(str::to_string);
            if vm.virtua_agent != version {
                vm.virtua_agent = version;
                changed = true;
            }
            let answer = guest_probe(port, move || {
                let network = agent::request(port, "network", serde_json::json!({}), Duration::from_secs(5)).ok()?;
                Some((true, agent::first_ipv4(&network)))
            });
            (true, answer.map_or_else(|| vm.guest_ip.clone(), |(_, ip)| ip))
        } else if let Some(port) = vm.qga_port {
            let answer = guest_probe(port, move || {
                // Busy (Unified mode talking to it): the last answer stands.
                let _guard = qga_lock(port, Duration::from_millis(300))?;
                let running = qga_is_running(port);
                Some((running, if running { qga_guest_ip(port) } else { None }))
            });
            answer.unwrap_or_else(|| (vm.guest_agent_running, vm.guest_ip.clone()))
        } else {
            (false, None)
        };
        // Written only when something changed, not at every probe.
        if vm.guest_agent_running != running || vm.guest_ip != ip {
            vm.guest_agent_running = running;
            vm.guest_ip = ip;
            changed = true;
        }
        if running && vm.autoinstall.is_some() {
            // Windows bases ask for a clean shutdown here.
            let _ = quickcreate::finish_if_done(vm, false);
            changed = true;
        }
    }
    // Debian quick create: the installer powered the VM off; it now boots
    // from its disk, without the installer kernel.
    for id in restart {
        let others: Vec<LocalVm> = vms.iter().filter(|vm| vm.id != id).cloned().collect();
        if let Some(vm) = vms.iter_mut().find(|vm| vm.id == id) {
            if let Err(error) = start_local_vm(vm, &others) {
                log_line(&format!("redemarrage apres installation de {}: {error}", vm.name));
            }
        }
    }
    if changed {
        write_local_vms(&vms)?;
    }
    // A finished base build becomes a base off the refresh path: copying tens
    // of GB must not hold the inventory (the copy takes the lock when done).
    for (id, os) in make_base {
        std::thread::spawn(move || {
            if let Err(error) = disposable::base_from_vm(&id, Some(&os), true) {
                log_line(&format!("base jetable {id}: {error}"));
            }
        });
    }
    Ok(vms)
}

fn find_qemu_firmware(architecture: &str) -> Option<String> {
    platform::firmware(architecture)
}

fn binary_status(binary: &str) -> LocalBinaryStatus {
    let path = find_binary(binary);
    LocalBinaryStatus {
        available: path.is_some(),
        path,
    }
}

fn command_output(program: &str, args: &[&str]) -> Result<String, String> {
    let mut command = if program == "docker" {
        docker::command()?
    } else {
        platform::command(program)
    };
    command.args(args);
    // `docker run` may pull an image; a daemon that never answers must still
    // give the button back.
    platform::output(command, Duration::from_secs(900))
}

fn normalize_container_state(raw: &str) -> String {
    let value = raw.trim().to_lowercase();
    if value.contains("running") || value == "up" || value == "started" {
        "running".to_string()
    } else if value.contains("paused") {
        "paused".to_string()
    } else {
        "stopped".to_string()
    }
}

fn list_docker_resources() -> Vec<LocalContainerResource> {
    docker::list()
}

fn list_lxc_resources() -> Vec<LocalContainerResource> {
    containers::list().unwrap_or_default()
}

fn local_list_containers_blocking() -> Vec<LocalContainerResource> {
    // Incus (possibly over SSH to the Debian VM) and Docker are independent
    // round-trips: run them side by side instead of one after the other.
    std::thread::scope(|scope| {
        let docker = scope.spawn(list_docker_resources);
        let mut resources = list_lxc_resources();
        resources.extend(docker.join().unwrap_or_default());
        resources
    })
}

/// Last container list. Each refresh of the window used to start `docker` and
/// `incus` (or SSH), several processes every few seconds — slow on Windows —
/// and a Docker that is installed but stopped held the VMs back for 8 s.
struct ContainerCache {
    list: Option<Vec<LocalContainerResource>>,
    at: std::time::Instant,
    /// Changed by an action: a listing begun before it is not kept.
    version: u64,
    listing: Option<u64>,
}

static CONTAINERS: Mutex<Option<ContainerCache>> = Mutex::new(None);
static CONTAINERS_READY: std::sync::Condvar = std::sync::Condvar::new();
const CONTAINERS_TTL: Duration = Duration::from_secs(15);

fn containers_changed() {
    if let Some(cache) = CONTAINERS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        cache.version += 1;
        cache.list = None;
    }
}

/// The known list, refreshed behind it when it is old. With none yet, waits
/// for it at most `wait`: the VMs do not have to.
fn cached_containers(wait: Duration, list: fn() -> Vec<LocalContainerResource>) -> Vec<LocalContainerResource> {
    let deadline = std::time::Instant::now() + wait;
    let mut guard = CONTAINERS.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let cache = guard.get_or_insert_with(|| ContainerCache { list: None, at: std::time::Instant::now(), version: 0, listing: None });
        let stale = cache.list.is_none() || cache.at.elapsed() >= CONTAINERS_TTL;
        if stale && cache.listing != Some(cache.version) {
            let version = cache.version;
            cache.listing = Some(version);
            std::thread::spawn(move || {
                let found = list();
                let mut guard = CONTAINERS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(cache) = guard.as_mut() {
                    if cache.version == version {
                        cache.list = Some(found);
                        cache.at = std::time::Instant::now();
                    }
                    if cache.listing == Some(version) {
                        cache.listing = None;
                    }
                }
                CONTAINERS_READY.notify_all();
            });
        }
        if let Some(list) = &cache.list {
            return list.to_vec();
        }
        let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return vec![];
        };
        guard = CONTAINERS_READY.wait_timeout(guard, left).unwrap_or_else(|e| e.into_inner()).0;
    }
}

fn safe_container_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || !trimmed.as_bytes()[0].is_ascii_alphanumeric() {
        return Err("Nom invalide".to_string());
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
    {
        return Err(
            "Nom invalide: utilise lettres, chiffres, tirets, points ou underscores".to_string(),
        );
    }
    Ok(trimmed.to_string())
}

fn read_storage_config() -> Result<LocalStorageConfig, String> {
    let path = storage_config_path()?;
    if !path.exists() {
        return default_storage_config();
    }
    let raw = fs::read_to_string(path).map_err(|err| err.to_string())?;
    serde_json::from_str(&raw).map_err(|err| err.to_string())
}

fn ensure_storage_dirs(config: &LocalStorageConfig) -> Result<(), String> {
    for path in [
        &config.vm_config_dir,
        &config.disk_dir,
        &config.iso_dir,
        &config.snapshot_dir,
        &config.export_dir,
    ] {
        fs::create_dir_all(path)
            .map_err(|err| format!("Creation dossier impossible {}: {}", path, err))?;
    }
    Ok(())
}

fn read_local_vms() -> Result<Vec<LocalVm>, String> {
    let path = inventory_path()?;
    if !path.exists() {
        return Ok(vec![]);
    }
    let raw = fs::read_to_string(&path).map_err(|err| err.to_string())?;
    let vms: Vec<LocalVm> = match serde_json::from_str(&raw) {
        Ok(vms) => vms,
        Err(err) => {
            // Keep the damaged file for support, but let the app start.
            let _ = fs::rename(&path, path.with_extension("json.corrupt"));
            return Err(format!(
                "Inventaire local illisible ({}). Il a ete mis de cote; les disques sont conserves.",
                err
            ));
        }
    };
    refresh_vm_states(vms)
}

/// Write through a temporary file: a crash (or a Windows "not responding" kill)
/// in the middle of a plain `fs::write` truncated the inventory and lost every
/// registered VM.
fn write_json_atomic(path: &Path, raw: &str) -> Result<(), String> {
    write_atomic(path, raw.as_bytes(), false)
}

/// Same, for any content. The temporary file sits next to the target (a rename
/// is only atomic inside a file system) and is unique: two writers never share
/// it. `private`: only the user can read the file (0600), from its creation.
/// `fs::rename` replaces an existing file on Windows too.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8], private: bool) -> Result<(), String> {
    let explain = |err: std::io::Error| format!("{}: {err}", path.display());
    let parent = path.parent().ok_or_else(|| format!("{}: chemin invalide", path.display()))?;
    fs::create_dir_all(parent).map_err(explain)?;
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let temp = parent.join(format!(".{name}.{}.tmp", random_token()));
    let write = || -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        #[cfg(not(unix))]
        let _ = private;
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // Windows: an antivirus or the indexer may hold the target for a moment.
        let mut attempt = 0;
        loop {
            match fs::rename(&temp, path) {
                Err(_) if cfg!(windows) && attempt < 10 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                result => return result,
            }
        }
    };
    write().map_err(|err| {
        let _ = fs::remove_file(&temp);
        explain(err)
    })
}

fn write_local_vms(vms: &[LocalVm]) -> Result<(), String> {
    let path = inventory_path()?;
    let raw = serde_json::to_string_pretty(vms).map_err(|err| err.to_string())?;
    write_json_atomic(&path, &raw)
}

/// Every recorded snapshot, its file there or not: an external drive that is
/// unplugged for a moment must not erase its snapshots from the list, which
/// happened at the next snapshot taken or deleted.
fn all_local_snapshots() -> Result<Vec<LocalSnapshot>, String> {
    let path = snapshots_index_path()?;
    if !path.exists() {
        return Ok(vec![]);
    }
    let raw = fs::read_to_string(path).map_err(|err| err.to_string())?;
    serde_json::from_str(&raw).map_err(|err| err.to_string())
}

/// Those that can be used now.
fn read_local_snapshots() -> Result<Vec<LocalSnapshot>, String> {
    Ok(all_local_snapshots()?
        .into_iter()
        .filter(|snapshot| Path::new(&snapshot.path).exists())
        .collect())
}

fn write_local_snapshots(snapshots: &[LocalSnapshot]) -> Result<(), String> {
    let path = snapshots_index_path()?;
    let raw = serde_json::to_string_pretty(snapshots).map_err(|err| err.to_string())?;
    write_json_atomic(&path, &raw)
}

fn safe_file_name(name: &str) -> Result<String, String> {
    let clean: String = name
        .trim()
        .chars()
        .map(|char| {
            if char.is_ascii_alphanumeric() || char == '-' || char == '_' {
                char
            } else {
                '-'
            }
        })
        .collect();
    let clean = clean.trim_matches('-').to_string();
    if clean.is_empty() {
        Err("Nom de VM invalide".to_string())
    } else {
        Ok(clean)
    }
}

/// Jeton aleatoire (128 bits, hex) pour authentifier le proxy console local.
fn random_token() -> String {
    let mut bytes = [0_u8; 16];
    if getrandom::getrandom(&mut bytes).is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        return format!("{:032x}", nanos);
    }
    bytes.iter().map(|byte| format!("{:02x}", byte)).collect()
}

/// Reduit un nom de fichier distant a son seul composant final et rejette toute
/// tentative de traversee de chemin (../, chemin absolu, separateurs).
fn safe_download_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    let candidate = Path::new(trimmed)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or_else(|| "Nom de fichier invalide".to_string())?;
    if candidate.is_empty()
        || candidate == "."
        || candidate == ".."
        || candidate.contains('/')
        || candidate.contains('\\')
    {
        return Err("Nom de fichier invalide".to_string());
    }
    Ok(candidate)
}

fn file_modified_string(metadata: &fs::Metadata) -> Option<String> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs().to_string())
}

fn scan_files(dir: &str, extensions: &[&str]) -> Vec<LocalStorageFile> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };

    let mut files: Vec<LocalStorageFile> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let name = path.file_name()?.to_string_lossy().to_string();
            let lower = name.to_lowercase();
            if !extensions.is_empty() && !extensions.iter().any(|ext| lower.ends_with(ext)) {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            Some(LocalStorageFile {
                name,
                path: path.to_string_lossy().to_string(),
                size: metadata.len(),
                modified_at: file_modified_string(&metadata),
            })
        })
        .collect();
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files
}

fn docker_images() -> Vec<LocalDockerImage> {
    let Ok(raw) = docker::probe(&[
        "images",
        "--format",
        "{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.Size}}",
    ]) else {
        return vec![];
    };

    raw.lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            Some(LocalDockerImage {
                repository: parts.next()?.to_string(),
                tag: parts.next()?.to_string(),
                image_id: parts.next()?.to_string(),
                size: parts.next()?.to_string(),
            })
        })
        .collect()
}

fn repository_arch(arch: &str) -> Result<&'static str, String> {
    match normalize_arch(arch).as_str() {
        "arm64" => Ok("ARM"),
        "amd64" => Ok("AMD64"),
        _ => Err("Architecture depot inconnue".to_string()),
    }
}

fn repository_category(category: &str) -> Result<&'static str, String> {
    match category.to_uppercase().as_str() {
        "ISO" => Ok("ISO"),
        "VM" => Ok("VM"),
        _ => Err("Categorie depot inconnue".to_string()),
    }
}

fn repository_url(category: &str, arch: &str) -> Result<String, String> {
    Ok(format!(
        "https://dep.auxinux.ca/TEMPLATES/{}/{}/",
        repository_category(category)?,
        repository_arch(arch)?,
    ))
}

fn html_unescape(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn parse_nginx_listing(
    html: &str,
    base_url: &str,
    category: &str,
    arch: &str,
) -> Vec<RemoteTemplateItem> {
    let mut entries: Vec<(String, Option<String>, Option<String>)> = vec![];
    for line in html.lines() {
        let Some(href_start) = line.find("href=\"") else {
            continue;
        };
        let href_rest = &line[href_start + 6..];
        let Some(href_end) = href_rest.find('"') else {
            continue;
        };
        let href = html_unescape(&href_rest[..href_end]);
        if href == "../" || href.ends_with('/') {
            continue;
        }
        let name = html_unescape(href.trim_end_matches('/'));
        let tail = href_rest[href_end + 1..].trim();
        let text_tail = tail
            .split('<')
            .next()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>();
        let modified_at = if text_tail.len() >= 2 {
            Some(format!("{} {}", text_tail[0], text_tail[1]))
        } else {
            None
        };
        let size = text_tail.last().map(|value| (*value).to_string());
        entries.push((name, modified_at, size));
    }

    let metadata_by_stem: std::collections::HashMap<String, (String, TemplateMetadata)> = entries
        .iter()
        .filter_map(|(name, _, _)| {
            if !category.eq_ignore_ascii_case("VM") || !name.to_lowercase().ends_with(".json") {
                return None;
            }
            let url = format!("{}{}", base_url, name);
            let metadata = fetch_template_metadata(&url).ok()?;
            Some((template_stem(name), (url, metadata)))
        })
        .collect();

    let mut items = vec![];
    for (name, modified_at, size) in entries {
        let lower = name.to_lowercase();
        if category.eq_ignore_ascii_case("ISO") && !lower.ends_with(".iso") {
            continue;
        }
        if category.eq_ignore_ascii_case("VM")
            && !(lower.ends_with(".tar.gz") || lower.ends_with(".tgz"))
        {
            continue;
        }
        let (metadata_url, metadata) = metadata_by_stem
            .get(&template_stem(&name))
            .cloned()
            .unwrap_or_default();
        items.push(RemoteTemplateItem {
            category: category.to_uppercase(),
            architecture: metadata
                .arch
                .as_deref()
                .map(normalize_arch)
                .unwrap_or_else(|| normalize_arch(arch)),
            name: name.clone(),
            url: format!("{}{}", base_url, name),
            size,
            modified_at,
            display_name: metadata.name,
            description: metadata.desc,
            cpu: metadata.cpu,
            ram: metadata.ram,
            disk: metadata.disk,
            metadata_url: if metadata_url.is_empty() {
                None
            } else {
                Some(metadata_url)
            },
        });
    }
    items
}

fn template_stem(name: &str) -> String {
    let lower = name.to_lowercase();
    if lower.ends_with(".tar.gz") {
        name[..name.len().saturating_sub(7)].to_string()
    } else if lower.ends_with(".tgz") {
        name[..name.len().saturating_sub(4)].to_string()
    } else if lower.ends_with(".json") {
        name[..name.len().saturating_sub(5)].to_string()
    } else {
        name.to_string()
    }
}

/// Every repository call goes through a client with real timeouts: a hung
/// mirror used to block the calling thread — and, for the synchronous
/// commands, the whole UI — until the OS gave up.
fn http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .user_agent(concat!("AuxiNux-Virtua-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| format!("Client HTTP impossible: {}", err))
}

fn fetch_template_metadata(url: &str) -> Result<TemplateMetadata, String> {
    let response = http_client(Duration::from_secs(15))?
        .get(url)
        .send()
        .map_err(|err| err.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let raw = response.text().map_err(|err| err.to_string())?;
    serde_json::from_str::<TemplateMetadata>(&raw).map_err(|err| err.to_string())
}

fn download_small_file(url: &str, destination: &Path) -> Result<(), String> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let mut response = http_client(Duration::from_secs(60))?
        .get(url)
        .send()
        .map_err(|err| err.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Telechargement metadata impossible: HTTP {}",
            response.status()
        ));
    }
    let mut file = fs::File::create(destination).map_err(|err| err.to_string())?;
    std::io::copy(&mut response, &mut file).map_err(|err| err.to_string())?;
    Ok(())
}

fn emit_download_progress(app: &tauri::AppHandle, event: DownloadProgressEvent) {
    let _ = app.emit("local-download-progress", event);
}

fn download_file_with_progress(
    app: &tauri::AppHandle,
    id: &str,
    name: &str,
    url: &str,
    destination: &Path,
) -> Result<(), String> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }

    emit_download_progress(
        app,
        DownloadProgressEvent {
            id: id.to_string(),
            name: name.to_string(),
            received: 0,
            total: None,
            progress: Some(0.0),
            status: "downloading".to_string(),
        },
    );

    let temp_destination = destination.with_extension(format!(
        "{}download",
        destination
            .extension()
            .map(|value| format!("{}.", value.to_string_lossy()))
            .unwrap_or_default()
    ));

    let client = http_client(Duration::from_secs(4 * 3600))?;
    let received = downloads::fetch(&client, url, &temp_destination, |received, total| {
        emit_download_progress(
            app,
            DownloadProgressEvent {
                id: id.to_string(),
                name: name.to_string(),
                received,
                total,
                progress: total.map(|value| ((received as f64 / value.max(1) as f64) * 100.0).clamp(0.0, 100.0) as f32),
                status: "downloading".to_string(),
            },
        );
    })?;
    fs::rename(&temp_destination, destination)
        .or_else(|_| {
            fs::copy(&temp_destination, destination)
                .and_then(|_| fs::remove_file(&temp_destination))
                .map(|_| ())
        })
        .map_err(|err| err.to_string())?;

    let metadata = fs::metadata(destination).map_err(|err| err.to_string())?;
    emit_download_progress(
        app,
        DownloadProgressEvent {
            id: id.to_string(),
            name: name.to_string(),
            received: metadata.len(),
            total: Some(received),
            progress: Some(100.0),
            status: "completed".to_string(),
        },
    );
    Ok(())
}

/// Templates are packed/unpacked in-process. Windows only ships bsdtar (with a
/// different option set) and macOS/Linux `tar` behaviour varies, so shelling
/// out was the least portable step of the whole import path.
/// Refuse absolute paths, `..` and Windows drive prefixes: an untrusted
/// archive must not be able to write outside the extraction directory.
fn tar_entry_is_safe(path: &Path) -> bool {
    !path.is_absolute()
        && path.components().all(|part| {
            matches!(
                part,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        })
}

fn extract_tar_gz(archive: &Path, destination: &Path) -> Result<(), String> {
    let file =
        fs::File::open(archive).map_err(|err| format!("Ouverture template impossible: {}", err))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(file));
    archive.set_overwrite(true);
    archive.set_preserve_permissions(false);
    archive.set_preserve_mtime(false);
    for entry in archive
        .entries()
        .map_err(|err| format!("Template illisible: {}", err))?
    {
        let mut entry = entry.map_err(|err| format!("Template illisible: {}", err))?;
        let path = entry
            .path()
            .map_err(|err| format!("Chemin invalide dans le template: {}", err))?
            .into_owned();
        if !tar_entry_is_safe(&path) {
            return Err(format!("Entree de template refusee: {}", path.display()));
        }
        if !matches!(
            entry.header().entry_type(),
            tar::EntryType::Regular | tar::EntryType::Directory
        ) {
            continue;
        }
        entry
            .unpack_in(destination)
            .map_err(|err| format!("Extraction template impossible: {}", err))?;
    }
    Ok(())
}

/// `config.virtua` and the disk, read where it is: the VM is claimed, nothing
/// writes to it, and no second copy of it is needed.
fn create_template_archive(archive: &Path, config: &str, disk: &Path, disk_name: &str) -> Result<(), String> {
    let explain = |err: std::io::Error| format!("Compression template impossible: {}", err);
    let file = fs::File::create(archive).map_err(|err| format!("Creation archive impossible: {}", err))?;
    let encoder = flate2::write::GzEncoder::new(file, flate2::Compression::default());
    let mut builder = tar::Builder::new(encoder);
    let mut header = tar::Header::new_gnu();
    header.set_size(config.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    builder.append_data(&mut header, "config.virtua", config.as_bytes()).map_err(explain)?;
    builder.append_path_with_name(disk, disk_name).map_err(explain)?;
    builder.into_inner().and_then(|encoder| encoder.finish()).map_err(explain)?;
    Ok(())
}

/// Size of the disk as the guest sees it, from the qcow2 header.
fn qcow2_virtual_gib(path: &Path) -> Option<u32> {
    let mut header = [0_u8; 32];
    fs::File::open(path).ok()?.read_exact(&mut header).ok()?;
    let bytes = u64::from_be_bytes(header[24..32].try_into().ok()?);
    (&header[..4] == b"QFI\xfb").then(|| u32::try_from(bytes.div_ceil(1 << 30)).unwrap_or(u32::MAX).max(1))
}

/// The VM, claimed for a long operation on its files (inventory lock held).
fn claim_stopped_vm(id: &str, work: &'static str, running: &str) -> Result<(LocalVm, busy::Claim), String> {
    let vm = read_local_vms()?
        .into_iter()
        .find(|vm| vm.id == id)
        .ok_or_else(|| "VM locale introuvable".to_string())?;
    if vm.pid.is_some() || vm.state == "running" || vm.state == "stopping" {
        return Err(running.to_string());
    }
    let claim = busy::claim(&vm.id, &vm.name, work)?;
    Ok((vm, claim))
}

/// A template's disk must stand alone. A qcow2 backing file or external data
/// file is a path of this computer that the VM then reads (and, for a data
/// file, writes): `backing_file=/home/me/.ssh/id_ed25519` would hand that key
/// to the guest. Checked on the header itself, and by `qemu-img` when it is
/// installed.
fn check_template_disk(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|err| format!("Disque template illisible: {}", err))?;
    if !meta.is_file() {
        return Err("Le disque du template n'est pas un fichier ordinaire".to_string());
    }
    let mut header = [0_u8; 104];
    let mut file = fs::File::open(path).map_err(|err| format!("Disque template illisible: {}", err))?;
    let mut read = 0;
    while read < header.len() {
        match file.read(&mut header[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(err) => return Err(format!("Disque template illisible: {}", err)),
        }
    }
    qcow2_header_is_standalone(&header[..read])?;

    if let Some(qemu_img) = find_binary("qemu-img") {
        let mut command = platform::command(&qemu_img);
        command.args(["info", "--output=json", "-f", "qcow2"]).arg(path);
        let raw = platform::output(command, Duration::from_secs(30))
            .map_err(|err| format!("Disque template refuse par qemu-img: {}", err))?;
        let info: serde_json::Value = serde_json::from_str(raw.trim())
            .map_err(|err| format!("Reponse qemu-img illisible: {}", err))?;
        qemu_img_info_is_standalone(&info)?;
    }
    Ok(())
}

fn qcow2_header_is_standalone(header: &[u8]) -> Result<(), String> {
    if header.len() < 72 || &header[..4] != b"QFI\xfb" {
        return Err("Le disque du template n'est pas une image qcow2".to_string());
    }
    let be32 = |at: usize| u32::from_be_bytes(header[at..at + 4].try_into().unwrap_or([0; 4]));
    let be64 = |at: usize| u64::from_be_bytes(header[at..at + 8].try_into().unwrap_or([0; 8]));
    let version = be32(4);
    if be64(8) != 0 || be32(16) != 0 {
        return Err("Disque template refuse: il depend d'un fichier de base (backing file) externe".to_string());
    }
    if version >= 3 {
        if header.len() < 80 {
            return Err("Le disque du template n'est pas une image qcow2".to_string());
        }
        // Incompatible feature bit 2: external data file.
        if be64(72) & (1 << 2) != 0 {
            return Err("Disque template refuse: ses donnees sont dans un fichier externe".to_string());
        }
    }
    Ok(())
}

fn qemu_img_info_is_standalone(info: &serde_json::Value) -> Result<(), String> {
    if info.get("format").and_then(|v| v.as_str()) != Some("qcow2") {
        return Err("Le disque du template n'est pas une image qcow2".to_string());
    }
    if info.get("backing-filename").is_some() || info.get("full-backing-filename").is_some() {
        return Err("Disque template refuse: il depend d'un fichier de base (backing file) externe".to_string());
    }
    if info.pointer("/format-specific/data/data-file").is_some() {
        return Err("Disque template refuse: ses donnees sont dans un fichier externe".to_string());
    }
    Ok(())
}

fn read_template_config(path: &Path) -> Result<std::collections::HashMap<String, String>, String> {
    let raw = fs::read_to_string(path)
        .map_err(|err| format!("Lecture config.virtua impossible: {}", err))?;
    let mut config = std::collections::HashMap::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('[') || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        config.insert(key.trim().to_uppercase(), value.trim().to_string());
    }
    Ok(config)
}

fn template_bool(
    config: &std::collections::HashMap<String, String>,
    key: &str,
    default_value: bool,
) -> bool {
    config
        .get(key)
        .map(|value| {
            matches!(
                value.trim().to_lowercase().as_str(),
                "1" | "true" | "yes" | "oui" | "on" | "enabled" | "actif"
            )
        })
        .unwrap_or(default_value)
}

fn is_path_inside(child: &Path, parent: &Path) -> bool {
    match (child.canonicalize(), parent.canonicalize()) {
        (Ok(child), Ok(parent)) => child.starts_with(parent),
        _ => false,
    }
}

/// The single token slot of 0.7 and earlier: read once and cleared, when its
/// content moves to the connection it belongs to (secrets.rs).
#[tauri::command(async)]
fn load_refresh_token() -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, REFRESH_TOKEN_ACCOUNT)
        .map_err(|err| err.to_string())?;
    match entry.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command(async)]
fn clear_refresh_token() -> Result<(), String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, REFRESH_TOKEN_ACCOUNT)
        .map_err(|err| err.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command(async)]
fn save_desktop_setting(key: String, value: String) -> Result<(), String> {
    let account = account_for_key(&key)?;
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|err| err.to_string())?;
    entry.set_password(&value).map_err(|err| err.to_string())
}

#[tauri::command(async)]
fn load_desktop_setting(key: String) -> Result<Option<String>, String> {
    let account = account_for_key(&key)?;
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|err| err.to_string())?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command(async)]
fn clear_desktop_setting(key: String) -> Result<(), String> {
    let account = account_for_key(&key)?;
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|err| err.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command]
fn runtime_platform() -> RuntimePlatform {
    let host = platform::host_profile();
    RuntimePlatform {
        distro: host.distro,
        auxinux: host.auxinux,
        os: env::consts::OS.to_string(),
        arch: normalize_arch(env::consts::ARCH).to_string(),
        mobile: cfg!(any(target_os = "ios", target_os = "android")),
    }
}

#[tauri::command]
async fn local_host_metrics() -> Result<LocalHostMetrics, String> {
    tauri::async_runtime::spawn_blocking(local_host_metrics_blocking)
        .await
        .map_err(|err| err.to_string())?
}

fn local_host_metrics_blocking() -> Result<LocalHostMetrics, String> {
    platform::metrics()
}

#[tauri::command]
async fn local_qemu_diagnostics() -> Result<LocalQemuDiagnostics, String> {
    tauri::async_runtime::spawn_blocking(qemu_diagnostics_blocking)
        .await
        .map_err(|e| e.to_string())?
}

static DIAGNOSTICS_CACHE: Mutex<Option<(u64, LocalQemuDiagnostics)>> = Mutex::new(None);
/// QEMU's presence only changes through an installation, which flushes this
/// cache: a 5 s TTL meant re-spawning `qemu-img`/`qemu-system --version` on
/// nearly every 7 s inventory refresh.
const DIAGNOSTICS_TTL_SECONDS: u64 = 120;

/// Drop the cached QEMU probe: an engine installation changes the answer.
fn forget_diagnostics() {
    if let Ok(mut cache) = DIAGNOSTICS_CACHE.lock() {
        *cache = None;
    }
    platform::forget_caches();
}

fn qemu_diagnostics_blocking() -> Result<LocalQemuDiagnostics, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    if let Ok(cache) = DIAGNOSTICS_CACHE.lock() {
        if let Some((stamp, diagnostics)) = cache.as_ref() {
            if now.saturating_sub(*stamp) < DIAGNOSTICS_TTL_SECONDS {
                return Ok(diagnostics.clone());
            }
        }
    }
    let diagnostics = probe_qemu_diagnostics()?;
    if let Ok(mut cache) = DIAGNOSTICS_CACHE.lock() {
        *cache = Some((now, diagnostics.clone()));
    }
    Ok(diagnostics)
}

fn probe_qemu_diagnostics() -> Result<LocalQemuDiagnostics, String> {
    let host_arch = normalize_arch(env::consts::ARCH);
    let qemu_img = binary_status("qemu-img");
    let qemu_system_arm64 = binary_status("qemu-system-aarch64");
    let qemu_system_amd64 = binary_status("qemu-system-x86_64");
    let homebrew = binary_status("brew");
    let native = if host_arch == "arm64" {
        "qemu-system-aarch64"
    } else {
        "qemu-system-x86_64"
    };
    let ready = qemu_img.available
        && platform::probe("qemu-img", &["--version"]).is_ok()
        && platform::probe(native, &["--version"]).is_ok();
    let accelerator = Some(platform::accelerator(&host_arch));

    Ok(LocalQemuDiagnostics {
        os: env::consts::OS.to_string(),
        host_arch,
        accelerator,
        qemu_img,
        qemu_system_arm64,
        qemu_system_amd64,
        homebrew,
        ready,
        host: platform::host_profile(),
    })
}

#[tauri::command(async)]
fn local_load_storage_config() -> Result<LocalStorageConfig, String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    Ok(config)
}

#[tauri::command(async)]
fn local_save_storage_config(config: LocalStorageConfig) -> Result<LocalStorageConfig, String> {
    ensure_storage_dirs(&config)?;
    let raw = serde_json::to_string_pretty(&config).map_err(|err| err.to_string())?;
    write_json_atomic(&storage_config_path()?, &raw)?;
    Ok(config)
}

#[tauri::command]
async fn local_storage_inventory() -> Result<LocalStorageInventory, String> {
    tauri::async_runtime::spawn_blocking(local_storage_inventory_blocking)
        .await
        .map_err(|err| err.to_string())?
}

fn local_storage_inventory_blocking() -> Result<LocalStorageInventory, String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let template_dir = template_cache_dir()?;
    fs::create_dir_all(&template_dir).map_err(|err| err.to_string())?;
    let (floppies, iso): (Vec<_>, Vec<_>) = scan_files(&config.iso_dir, &[".iso", ".img", ".ima", ".vfd", ".flp"])
        .into_iter()
        .partition(|file| !file.name.to_lowercase().ends_with(".iso") && file.size <= FLOPPY_MAX_BYTES);
    Ok(LocalStorageInventory {
        iso,
        floppies,
        templates: scan_files(&template_dir.to_string_lossy(), &[".tar.gz", ".tgz"]),
        disks: scan_files(&config.disk_dir, &[".qcow2", ".img", ".raw"]),
        snapshots: scan_files(
            &config.snapshot_dir,
            &[".qcow2", ".img", ".raw", ".tar.gz", ".tgz"],
        ),
        exports: scan_files(&config.export_dir, &[".tar.gz", ".tgz", ".iso", ".qcow2", ".vmtmp"]),
        docker_images: docker_images(),
    })
}

#[tauri::command]
async fn local_list_remote_templates(
    request: RemoteTemplateRequest,
) -> Result<Vec<RemoteTemplateItem>, String> {
    tauri::async_runtime::spawn_blocking(move || local_list_remote_templates_blocking(request))
        .await
        .map_err(|err| err.to_string())?
}

fn local_list_remote_templates_blocking(
    request: RemoteTemplateRequest,
) -> Result<Vec<RemoteTemplateItem>, String> {
    let base_url = repository_url(&request.category, &request.architecture)?;
    let response = http_client(Duration::from_secs(20))?
        .get(&base_url)
        .send()
        .map_err(|err| format!("Depot inaccessible: {}", err))?;
    if !response.status().is_success() {
        return Err(format!("Depot inaccessible: HTTP {}", response.status()));
    }
    let html = response
        .text()
        .map_err(|err| format!("Depot illisible: {}", err))?;
    Ok(parse_nginx_listing(
        &html,
        &base_url,
        &request.category,
        &request.architecture,
    ))
}

#[tauri::command]
async fn local_download_template(
    app: tauri::AppHandle,
    payload: DownloadTemplatePayload,
) -> Result<Option<LocalVm>, String> {
    tauri::async_runtime::spawn_blocking(move || local_download_template_blocking(app, payload))
    .await
    .map_err(|err| err.to_string())?
}

fn local_download_template_blocking(
    app: tauri::AppHandle,
    payload: DownloadTemplatePayload,
) -> Result<Option<LocalVm>, String> {
    let category = repository_category(&payload.category)?;
    let architecture = normalize_arch(&payload.architecture);
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;

    let safe_name = safe_download_name(&payload.name)?;

    // An ISO never touches the inventory: downloading one (often several GB)
    // used to hold the inventory lock and freeze every VM start/stop meanwhile.
    if category == "ISO" {
        let destination = PathBuf::from(&config.iso_dir).join(&safe_name);
        download_file_with_progress(&app, &payload.url, &safe_name, &payload.url, &destination)?;
        return Ok(None);
    }

    let template_dir = template_cache_dir()?;
    fs::create_dir_all(&template_dir).map_err(|err| err.to_string())?;
    let archive_path = template_dir.join(&safe_name);
    download_file_with_progress(&app, &payload.url, &safe_name, &payload.url, &archive_path)?;
    if let Some(metadata_url) = payload.metadata_url.as_deref() {
        let json_name = format!("{}.json", template_stem(&safe_name));
        let _ = download_small_file(metadata_url, &template_dir.join(json_name));
    }
    emit_download_progress(
        &app,
        DownloadProgressEvent {
            id: payload.url.clone(),
            name: payload.name.clone(),
            received: fs::metadata(&archive_path)
                .map(|metadata| metadata.len())
                .unwrap_or(0),
            total: fs::metadata(&archive_path)
                .map(|metadata| Some(metadata.len()))
                .unwrap_or(None),
            progress: Some(100.0),
            status: "extracting".to_string(),
        },
    );
    let vm = import_template_archive(&archive_path, architecture)?;
    emit_download_progress(
        &app,
        DownloadProgressEvent {
            id: payload.url.clone(),
            name: payload.name.clone(),
            received: fs::metadata(&archive_path)
                .map(|metadata| metadata.len())
                .unwrap_or(0),
            total: fs::metadata(&archive_path)
                .map(|metadata| Some(metadata.len()))
                .unwrap_or(None),
            progress: Some(100.0),
            status: "completed".to_string(),
        },
    );
    Ok(Some(vm))
}

const VIRTIO_WIN_NAME: &str = "virtio-win.iso";

/// ARM64 Windows drivers only exist in recent virtio-win builds; x86 guests
/// get the stable channel.
fn virtio_win_url(architecture: &str) -> &'static str {
    if architecture == "arm64" {
        "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/latest-virtio/virtio-win.iso"
    } else {
        "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso"
    }
}

/// The virtio-win driver disc (storage, network, balloon, guest agent for
/// Windows), downloaded once into the ISO library and reused by every VM.
#[tauri::command]
async fn local_ensure_virtio_win(app: tauri::AppHandle, architecture: String) -> Result<String, String> {
    // No inventory lock: a ~700 MB download must not block VM start/stop.
    tauri::async_runtime::spawn_blocking(move || {
        let config = read_storage_config()?;
        ensure_storage_dirs(&config)?;
        let destination = PathBuf::from(&config.iso_dir).join(VIRTIO_WIN_NAME);
        if !destination.is_file() {
            let url = virtio_win_url(&normalize_arch(&architecture));
            download_file_with_progress(&app, url, VIRTIO_WIN_NAME, url, &destination)?;
        }
        Ok(destination.to_string_lossy().to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Deletes the extraction directory on the way out, whatever happened. A
/// template holds a full disk image: leaving one behind on an error silently
/// doubled the space the import cost.
struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn import_template_archive(
    archive_path: &Path,
    mut architecture: String,
) -> Result<LocalVm, String> {
    if !archive_path.exists() {
        return Err("Template introuvable".to_string());
    }
    let archive_name = archive_path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "template".to_string());
    let safe_name = safe_file_name(&archive_name)?;
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let template_dir = template_cache_dir()?;
    fs::create_dir_all(&template_dir).map_err(|err| err.to_string())?;
    let extract_root = template_dir.join(format!("{}-{}", safe_name, now_id()));
    fs::create_dir_all(&extract_root).map_err(|err| err.to_string())?;
    let _scratch = ScratchDir(extract_root.clone());
    extract_tar_gz(archive_path, &extract_root)?;

    let config_path = extract_root.join("config.virtua");
    if !config_path.exists() {
        return Err("config.virtua introuvable dans le template".to_string());
    }
    let template_config = read_template_config(&config_path)?;
    if let Some(template_architecture) = template_config.get("ARCH") {
        architecture = normalize_arch(template_architecture);
    }
    let name = template_config
        .get("NAME")
        .cloned()
        .unwrap_or_else(|| safe_name.clone());
    let cpu = template_config
        .get("CPU")
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(2);
    let memory_mib = template_config
        .get("RAM")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(2048);
    let tpm2 = template_bool(&template_config, "TPM2", false);
    let secure_boot = template_bool(&template_config, "SECUREBOOT", false);
    let disk_name = template_config
        .get("DISK")
        .ok_or_else(|| "DISK absent dans config.virtua".to_string())?;
    // A path of the archive only: `DISK=/home/me/.ssh/id_ed25519` (or `../…`)
    // used to copy any file of this computer into the new VM's disk.
    if disk_name.is_empty() || !tar_entry_is_safe(Path::new(disk_name)) {
        return Err(format!("DISK refuse dans config.virtua (chemin hors du template): {}", disk_name));
    }
    let extracted_disk = extract_root.join(disk_name);
    if !extracted_disk.exists() {
        return Err(format!("Disque template introuvable: {}", disk_name));
    }
    check_template_disk(&extracted_disk)?;

    let id = now_id();
    let destination_disk = PathBuf::from(&config.disk_dir).join(format!("{}-{}.qcow2", safe_file_name(&name)?, id));
    let disk_gib = qcow2_virtual_gib(&extracted_disk).unwrap_or(1);
    // Usually the same drive: moved, not copied a second time.
    fs::rename(&extracted_disk, &destination_disk)
        .or_else(|_| busy::copy_whole(&extracted_disk, &destination_disk))
        .map_err(|err| format!("Copie disque impossible: {}", err))?;
    let timestamp = now_string();
    let vm = LocalVm {
        id,
        name,
        architecture,
        cpu,
        memory_mib,
        disk_gib,
        disk_path: destination_disk.to_string_lossy().to_string(),
        iso_path: None,
        driver_iso_path: None,
        guest_os: default_guest_os(),
        windows_setup_bypass: true,
        network: "user".to_string(),
        network_model: default_network_model(),
        gpu_model: default_gpu_model(),
        disk_bus: default_disk_bus(),
        tpm2,
        secure_boot,
        state: "stopped".to_string(),
        pid: None,
        vnc_port: None,
        spice_port: None,
        spice_password: None,
        qmp_port: None,
        qga_port: None,
        agent_port: None,
        virtua_agent: None,
        guest_ip: None,
        guest_agent_running: false,
        qga_last_probe_at: None,
        cpu_usage: None,
        memory_usage: None,
        uptime_seconds: None,
        startup_notes: None,
        rdp_port: None,
        unified: false,
        unified_user: None,
        autoinstall: None,
        disposable: None,
        floppy_path: None,
        machine: default_auto(),
        cpu_model: default_auto(),
        period_speed: false,
        created_at: timestamp.clone(),
        updated_at: timestamp,
    };
    // Only now the inventory: unpacking tens of GB does not hold it.
    let registered = (|| -> Result<LocalVm, String> {
        let _guard = inventory_guard();
        let mut vms = read_local_vms()?;
        let mut vm = vm;
        if vms.iter().any(|other| other.name.eq_ignore_ascii_case(&vm.name)) {
            vm.name = format!("{}-{}", vm.name, now_string());
        }
        vms.push(vm.clone());
        write_local_vms(&vms)?;
        Ok(vm)
    })();
    registered.inspect_err(|_| {
        let _ = fs::remove_file(&destination_disk);
    })
}

#[tauri::command]
async fn local_import_vm_template(payload: ImportTemplatePayload) -> Result<LocalVm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        import_template_archive(
            &PathBuf::from(payload.template_path),
            normalize_arch(&payload.architecture),
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn local_export_vm_template(
    payload: ExportTemplatePayload,
) -> Result<LocalStorageFile, String> {
    tauri::async_runtime::spawn_blocking(move || local_export_vm_template_blocking(payload))
    .await
    .map_err(|err| err.to_string())?
}

fn local_export_vm_template_blocking(
    payload: ExportTemplatePayload,
) -> Result<LocalStorageFile, String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let template_dir = template_cache_dir()?;
    fs::create_dir_all(&template_dir).map_err(|err| err.to_string())?;
    let (vm, _claim) = {
        let _guard = inventory_guard();
        claim_stopped_vm(&payload.vm_id, "création d’un template", "Arrete la VM avant de creer un template")?
    };
    if vm.disposable.is_some() {
        // Its disk is a layer over the base: alone, it is worth nothing.
        return Err("Une VM jetable ne peut pas devenir un template : convertissez-la d’abord en VM normale.".to_string());
    }

    let template_name = safe_file_name(&payload.template_name)?;
    let source_disk = PathBuf::from(&vm.disk_path);
    let disk_name = source_disk
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("{}.qcow2", template_name));
    let description = payload.description.unwrap_or_default();
    let config_description = description.replace(['\r', '\n'], " ");

    let config_text = format!(
        "[CONFIG VM TEMPLATE]\nName={}\nDesc={}\nCPU={}\nRAM={}\nDISK={}\nARCH={}\nTPM2={}\nSECUREBOOT={}\n",
        vm.name.replace(['\r', '\n'], " "), config_description, vm.cpu, vm.memory_mib, disk_name, vm.architecture, vm.tpm2, vm.secure_boot
    );

    let archive_path = template_dir.join(format!("{}.tar.gz", template_name));
    let metadata_path = template_dir.join(format!("{}.json", template_name));
    let metadata = TemplateMetadata {
        name: Some(vm.name.clone()),
        desc: if description.trim().is_empty() {
            None
        } else {
            Some(description)
        },
        cpu: Some(vm.cpu),
        ram: Some(vm.memory_mib),
        disk: Some(disk_name.clone()),
        arch: Some(vm.architecture.clone()),
        tpm2: Some(vm.tpm2),
        secure_boot: Some(vm.secure_boot),
    };
    let metadata_raw = serde_json::to_string_pretty(&metadata).map_err(|err| err.to_string())?;
    let draft = busy::Draft::new(&archive_path);
    create_template_archive(draft.path(), &config_text, &source_disk, &disk_name)?;
    draft.keep().map_err(|err| err.to_string())?;
    write_json_atomic(&metadata_path, &metadata_raw)?;
    let metadata = fs::metadata(&archive_path).map_err(|err| err.to_string())?;
    Ok(LocalStorageFile {
        name: archive_path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_else(|| format!("{}.tar.gz", template_name)),
        path: archive_path.to_string_lossy().to_string(),
        size: metadata.len(),
        modified_at: file_modified_string(&metadata),
    })
}

#[tauri::command]
async fn local_delete_storage_file(payload: DeleteStorageFilePayload) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        local_delete_storage_file_blocking(payload)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn local_delete_storage_file_blocking(payload: DeleteStorageFilePayload) -> Result<(), String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let kind = payload.kind.to_lowercase();
    let path = PathBuf::from(&payload.path);
    if !path.is_file() {
        return Err("Fichier introuvable".to_string());
    }

    let root = match kind.as_str() {
        "iso" => PathBuf::from(&config.iso_dir),
        "template" | "templates" => template_cache_dir()?,
        "disk" | "disks" => PathBuf::from(&config.disk_dir),
        "snapshot" | "snapshots" => PathBuf::from(&config.snapshot_dir),
        _ => return Err("Type de stockage inconnu".to_string()),
    };
    if !is_path_inside(&path, &root) {
        return Err("Suppression refusee hors du stockage Virtua".to_string());
    }

    if kind == "disk" || kind == "disks" {
        let canonical = path.canonicalize().map_err(|err| err.to_string())?;
        let vms = read_local_vms()?;
        let used = vms.iter().any(|vm| {
            PathBuf::from(&vm.disk_path)
                .canonicalize()
                .map(|disk| disk == canonical)
                .unwrap_or(false)
        });
        if used {
            return Err("Ce disque est encore utilise par une VM".to_string());
        }
    }

    fs::remove_file(&path).map_err(|err| err.to_string())?;
    if kind == "template" || kind == "templates" {
        let template_file_name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_else(|| payload.path.clone());
        let json_path = root.join(format!("{}.json", template_stem(&template_file_name)));
        if json_path.exists() && is_path_inside(&json_path, &root) {
            let _ = fs::remove_file(json_path);
        }
    }
    if kind == "snapshot" || kind == "snapshots" {
        let path_string = path.to_string_lossy().to_string();
        let snapshots: Vec<LocalSnapshot> = all_local_snapshots()?
            .into_iter()
            .filter(|snapshot| snapshot.path != path_string)
            .collect();
        write_local_snapshots(&snapshots)?;
    }
    Ok(())
}

#[tauri::command(async)]
fn local_list_snapshots(vm_id: String) -> Result<Vec<LocalSnapshot>, String> {
    let mut snapshots: Vec<LocalSnapshot> = read_local_snapshots()?
        .into_iter()
        .filter(|snapshot| snapshot.vm_id == vm_id)
        .collect();
    snapshots.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(snapshots)
}

#[tauri::command]
async fn local_create_snapshot(payload: CreateSnapshotPayload) -> Result<LocalSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || local_create_snapshot_blocking(payload))
    .await
    .map_err(|err| err.to_string())?
}

fn local_create_snapshot_blocking(payload: CreateSnapshotPayload) -> Result<LocalSnapshot, String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let (vm, _claim) = {
        let _guard = inventory_guard();
        claim_stopped_vm(&payload.vm_id, "instantané", "Arrete la VM avant de creer un snapshot local")?
    };
    let snapshot_name = safe_file_name(&payload.name)?;
    let source_disk = PathBuf::from(&vm.disk_path);
    if !source_disk.exists() {
        return Err("Disque VM introuvable".to_string());
    }
    let stamp = now_id().trim_start_matches("local-vm-").to_string();
    let id = format!("local-snapshot-{stamp}");
    let file_name = format!("{}-{}-{}.qcow2", safe_file_name(&vm.name)?, snapshot_name, stamp);
    let destination = PathBuf::from(&config.snapshot_dir).join(file_name);
    busy::copy_whole(&source_disk, &destination)
        .map_err(|err| format!("Creation snapshot impossible: {}", err))?;
    let metadata = fs::metadata(&destination).map_err(|err| err.to_string())?;
    let snapshot = LocalSnapshot {
        id,
        vm_id: vm.id.clone(),
        name: payload.name.trim().to_string(),
        path: destination.to_string_lossy().to_string(),
        size: metadata.len(),
        created_at: now_string(),
    };
    let recorded = (|| {
        let _guard = inventory_guard();
        let mut snapshots = all_local_snapshots()?;
        snapshots.push(snapshot.clone());
        write_local_snapshots(&snapshots)
    })();
    if let Err(error) = recorded {
        let _ = fs::remove_file(&destination);
        return Err(error);
    }
    Ok(snapshot)
}

#[tauri::command]
async fn local_delete_snapshot(payload: SnapshotActionPayload) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        local_delete_snapshot_blocking(payload)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn local_delete_snapshot_blocking(payload: SnapshotActionPayload) -> Result<(), String> {
    let mut snapshots = all_local_snapshots()?;
    let index = snapshots
        .iter()
        .position(|snapshot| snapshot.vm_id == payload.vm_id && snapshot.id == payload.snapshot_id)
        .ok_or_else(|| "Snapshot introuvable".to_string())?;
    let snapshot = snapshots.remove(index);
    let config = read_storage_config()?;
    let path = PathBuf::from(&snapshot.path);
    if path.exists() && is_path_inside(&path, &PathBuf::from(&config.snapshot_dir)) {
        fs::remove_file(path).map_err(|err| err.to_string())?;
    }
    write_local_snapshots(&snapshots)
}

#[tauri::command]
async fn local_rollback_snapshot(payload: SnapshotActionPayload) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || local_rollback_snapshot_blocking(payload))
    .await
    .map_err(|err| err.to_string())?
}

fn local_rollback_snapshot_blocking(payload: SnapshotActionPayload) -> Result<(), String> {
    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let (vm, _claim) = {
        let _guard = inventory_guard();
        claim_stopped_vm(&payload.vm_id, "restauration d’un instantané", "Arrete la VM avant de restaurer un snapshot local")?
    };
    let snapshot = read_local_snapshots()?
        .into_iter()
        .find(|snapshot| snapshot.vm_id == payload.vm_id && snapshot.id == payload.snapshot_id)
        .ok_or_else(|| "Snapshot introuvable".to_string())?;
    let snapshot_path = PathBuf::from(&snapshot.path);
    if !snapshot_path.exists()
        || !is_path_inside(&snapshot_path, &PathBuf::from(&config.snapshot_dir))
    {
        return Err("Fichier snapshot introuvable".to_string());
    }
    // Copied next to the disk, then put in its place: a full drive or a crash
    // in the middle used to leave neither the disk nor the snapshot in it.
    busy::copy_whole(&snapshot_path, Path::new(&vm.disk_path))
        .map_err(|err| format!("Rollback snapshot impossible: {}. Le disque actuel est intact.", err))?;
    let _guard = inventory_guard();
    let mut vms = read_local_vms()?;
    if let Some(entry) = vms.iter_mut().find(|other| other.id == vm.id) {
        entry.updated_at = now_string();
    }
    write_local_vms(&vms)
}

#[tauri::command]
async fn local_list_vms() -> Result<Vec<LocalVm>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let _guard = inventory_guard();
        read_local_vms()
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn local_list_containers() -> Result<Vec<LocalContainerResource>, String> {
    tauri::async_runtime::spawn_blocking(|| cached_containers(Duration::from_secs(2), local_list_containers_blocking))
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
async fn local_create_container(
    payload: LocalCreateContainerPayload,
) -> Result<LocalContainerResource, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let created = local_create_container_blocking(payload);
        containers_changed();
        created
    })
        .await
        .map_err(|err| err.to_string())?
}

fn local_create_container_blocking(
    payload: LocalCreateContainerPayload,
) -> Result<LocalContainerResource, String> {
    let kind = payload.kind.trim().to_lowercase();
    let name = safe_container_name(&payload.name)?;
    match kind.as_str() {
        "lxc" => containers::create(payload),
        "docker" => {
            if find_binary("docker").is_none() {
                return Err(
                    "Docker CLI introuvable. Installe Docker Desktop ou Docker Engine.".to_string(),
                );
            }
            let image = payload.image.unwrap_or_else(|| "nginx:latest".to_string());
            let restart = payload.restart_policy.unwrap_or_else(|| {
                if payload.autostart.unwrap_or(false) {
                    "unless-stopped".to_string()
                } else {
                    "no".to_string()
                }
            });
            let mut args: Vec<String> = vec![
                "run".to_string(),
                "-d".to_string(),
                "--name".to_string(),
                name.clone(),
                "--restart".to_string(),
                restart,
            ];
            if let Some(cpu) = payload.cpu.filter(|value| *value > 0) {
                args.push("--cpus".to_string());
                args.push(cpu.to_string());
            }
            if let Some(memory) = payload.memory_mib.filter(|value| *value > 0) {
                args.push("--memory".to_string());
                args.push(format!("{}m", memory));
            }
            if let Some(network) = payload
                .network
                .as_deref()
                .filter(|value| !value.trim().is_empty() && *value != "bridge")
            {
                args.push("--network".to_string());
                args.push(network.to_string());
            }
            if let Some(ports) = payload.ports.as_deref() {
                for port in ports
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    args.push("-p".to_string());
                    args.push(port.to_string());
                }
            }
            if image.starts_with('-') || image.trim().is_empty() {
                return Err("Image Docker invalide".into());
            }
            args.push(image);
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            command_output("docker", &arg_refs)?;
            list_docker_resources()
                .into_iter()
                .find(|resource| resource.name == name)
                .ok_or_else(|| {
                    "Conteneur Docker cree, mais introuvable dans l'inventaire".to_string()
                })
        }
        _ => Err("Type local non supporte".to_string()),
    }
}

#[tauri::command]
async fn local_create_vm(payload: LocalCreateVmPayload) -> Result<LocalVm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        local_create_vm_blocking(payload)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn local_create_vm_blocking(payload: LocalCreateVmPayload) -> Result<LocalVm, String> {
    let diagnostics = qemu_diagnostics_blocking()?;
    if !diagnostics.qemu_img.available {
        return Err(
            "qemu-img est introuvable. Installe QEMU avant de creer un disque local.".to_string(),
        );
    }

    let architecture = normalize_arch(&payload.architecture);
    let system_binary = if architecture == "arm64" {
        diagnostics.qemu_system_arm64.path
    } else if architecture == "amd64" {
        diagnostics.qemu_system_amd64.path
    } else {
        None
    };
    if system_binary.is_none() {
        return Err(format!("QEMU system pour {} est introuvable", architecture));
    }

    if payload.cpu == 0 || payload.memory_mib < 128 || payload.disk_gib == 0 {
        return Err("CPU, RAM ou disque invalide".to_string());
    }

    let config = read_storage_config()?;
    ensure_storage_dirs(&config)?;
    let mut vms = read_local_vms()?;
    if vms
        .iter()
        .any(|vm| vm.name.eq_ignore_ascii_case(payload.name.trim()))
    {
        return Err("Une VM locale porte deja ce nom".to_string());
    }

    let safe_name = safe_file_name(&payload.name)?;
    let id = now_id();
    let disk_path = PathBuf::from(&config.disk_dir).join(format!("{}-{}.qcow2", safe_name, id));
    let qemu_img = diagnostics
        .qemu_img
        .path
        .ok_or_else(|| "qemu-img est introuvable".to_string())?;
    let size = format!("{}G", payload.disk_gib);
    let mut create_disk = platform::command(&qemu_img);
    create_disk
        .args(["create", "-f", "qcow2"])
        .arg(&disk_path)
        .arg(size);
    platform::output(create_disk, Duration::from_secs(120))
        .map_err(|err| format!("Creation du disque impossible: {}", err))?;

    let timestamp = now_string();
    let iso_path = payload
        .iso_path
        .clone()
        .filter(|value| !value.trim().is_empty());
    let guest_os = match payload.guest_os {
        Some(value) => normalize_guest_os(Some(value)),
        None => guess_guest_os(iso_path.as_deref()),
    };
    let vm = LocalVm {
        id,
        name: payload.name.trim().to_string(),
        architecture: architecture.clone(),
        cpu: payload.cpu,
        memory_mib: payload.memory_mib,
        disk_gib: payload.disk_gib,
        disk_path: disk_path.to_string_lossy().to_string(),
        iso_path: iso_path.clone(),
        driver_iso_path: payload
            .driver_iso_path
            .filter(|value| !value.trim().is_empty()),
        guest_os: guest_os.clone(),
        windows_setup_bypass: payload.windows_setup_bypass.unwrap_or(true),
        network: normalize_network_mode(payload.network),
        network_model: normalize_network_model(payload.network_model),
        gpu_model: normalize_gpu_model(payload.gpu_model),
        disk_bus: normalize_disk_bus(
            &architecture,
            payload.disk_bus.or_else(|| {
                Some(default_disk_bus_for_new_vm(
                    &architecture,
                    iso_path.as_deref(),
                    &guest_os,
                ))
            }),
        ),
        tpm2: payload.tpm2.unwrap_or(false),
        secure_boot: payload.secure_boot.unwrap_or(false),
        state: "stopped".to_string(),
        pid: None,
        vnc_port: None,
        spice_port: None,
        spice_password: None,
        qmp_port: None,
        qga_port: None,
        agent_port: None,
        virtua_agent: None,
        guest_ip: None,
        guest_agent_running: false,
        qga_last_probe_at: None,
        cpu_usage: None,
        memory_usage: None,
        uptime_seconds: None,
        startup_notes: None,
        rdp_port: None,
        unified: false,
        unified_user: None,
        autoinstall: None,
        disposable: None,
        floppy_path: None,
        machine: platform::normalize_machine(&architecture, payload.machine.as_deref()),
        cpu_model: platform::normalize_cpu_model(&architecture, payload.cpu_model.as_deref()),
        period_speed: payload.period_speed.unwrap_or(false),
        created_at: timestamp.clone(),
        updated_at: timestamp,
    };
    vms.push(vm.clone());
    write_local_vms(&vms)?;
    Ok(vm)
}

#[tauri::command]
async fn local_update_vm(id: String, payload: LocalUpdateVmPayload) -> Result<LocalVm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        local_update_vm_blocking(id, payload)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn local_update_vm_blocking(id: String, payload: LocalUpdateVmPayload) -> Result<LocalVm, String> {
    let mut vms = read_local_vms()?;
    let index = vms
        .iter()
        .position(|vm| vm.id == id)
        .ok_or_else(|| "VM locale introuvable".to_string())?;
    let mut vm = vms[index].clone();

    if let Some(name) = payload.name {
        let name = name.trim();
        if name.is_empty() {
            return Err("Nom de VM invalide".to_string());
        }
        if vms
            .iter()
            .any(|other| other.id != id && other.name.eq_ignore_ascii_case(name))
        {
            return Err("Une VM locale porte deja ce nom".to_string());
        }
        vm.name = name.to_string();
    }

    if let Some(image) = payload.image {
        let image = image.trim().to_string();
        vm.iso_path = if image.is_empty() { None } else { Some(image) };
    }

    if let Some(image) = payload.driver_image {
        let image = image.trim().to_string();
        vm.driver_iso_path = if image.is_empty() { None } else { Some(image) };
    }

    if let Some(machine) = payload.machine {
        vm.machine = platform::normalize_machine(&vm.architecture, Some(machine.trim()));
    }
    if let Some(cpu) = payload.cpu_model {
        vm.cpu_model = platform::normalize_cpu_model(&vm.architecture, Some(cpu.trim()));
    }
    if let Some(period) = payload.period_speed {
        vm.period_speed = period;
    }

    if let Some(image) = payload.floppy_image {
        let image = image.trim().to_string();
        if !image.is_empty() {
            validate_floppy(&image)?;
        }
        vm.floppy_path = if image.is_empty() { None } else { Some(image) };
    }

    if let Some(guest_os) = payload.guest_os {
        vm.guest_os = normalize_guest_os(Some(guest_os));
    }

    if let Some(bypass) = payload.windows_setup_bypass {
        vm.windows_setup_bypass = bypass;
    }

    if let Some(cpu) = payload.cpu {
        if cpu == 0 {
            return Err("CPU invalide".to_string());
        }
        vm.cpu = cpu;
    }

    if let Some(memory_mib) = payload.memory_mib {
        if memory_mib < 128 {
            return Err("RAM invalide".to_string());
        }
        vm.memory_mib = memory_mib;
    }

    if let Some(network) = payload.network {
        vm.network = normalize_network_mode(Some(network));
    }

    if let Some(network_model) = payload.network_model {
        vm.network_model = normalize_network_model(Some(network_model));
    }

    if let Some(gpu_model) = payload.gpu_model {
        vm.gpu_model = normalize_gpu_model(Some(gpu_model));
    }

    if let Some(disk_bus) = payload.disk_bus {
        if vm_process_alive(&vm) {
            return Err("Arrete la VM avant de changer le bus disque".to_string());
        }
        vm.disk_bus = normalize_disk_bus(&vm.architecture, Some(disk_bus));
    }

    if let Some(tpm2) = payload.tpm2 {
        vm.tpm2 = tpm2;
    }

    if let Some(secure_boot) = payload.secure_boot {
        vm.secure_boot = secure_boot;
    }

    vm.updated_at = now_string();
    vms[index] = vm.clone();
    write_local_vms(&vms)?;
    Ok(vm)
}

#[tauri::command]
async fn local_delete_vm(id: String, delete_disks: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        local_delete_vm_blocking(id, delete_disks)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn local_delete_vm_blocking(id: String, delete_disks: bool) -> Result<(), String> {
    let config = read_storage_config()?;
    let disk_root = PathBuf::from(&config.disk_dir);
    let mut vms = read_local_vms()?;
    let index = vms
        .iter()
        .position(|vm| vm.id == id)
        .ok_or_else(|| "VM locale introuvable".to_string())?;
    let vm = vms.remove(index);
    busy::ensure_free(&vm.id, &vm.name)?;
    // A QEMU that does not end keeps its entry: without it, nothing could
    // stop it any more, and it would go on writing to a deleted disk.
    end_vm_process(&vm, Duration::from_secs(10))?;
    if delete_disks {
        let disk_path = PathBuf::from(&vm.disk_path);
        if disk_path.exists() && is_path_inside(&disk_path, &disk_root) {
            fs::remove_file(disk_path).map_err(|err| {
                format!(
                    "Suppression du disque impossible ({}). La VM est conservee.",
                    err
                )
            })?;
        }
        // The UEFI variables and the TPM state belong to this VM only.
        for vars in std::iter::once(uefi_vars_path(&vm)).chain(firmware::all_vars_paths(&vm)) {
            if vars.exists() && is_path_inside(&vars, &disk_root) {
                let _ = fs::remove_file(vars);
            }
        }
        if let Ok(tpm) = tpm_state_dir(&vm.id) {
            let _ = fs::remove_dir_all(tpm);
        }
    }

    write_local_vms(&vms)
}

#[tauri::command]
async fn local_delete_container(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let deleted = if let Some(name) = id.strip_prefix("docker:") {
            safe_container_name(name)?;
            command_output("docker", &["rm", "-f", name]).map(|_| ())
        } else if let Some(name) = id.strip_prefix("lxc:") {
            safe_container_name(name)?;
            let _ = containers::output(&["stop", name, "--force"]);
            containers::output(&["delete", name]).map(|_| ())
        } else {
            Err("Ressource locale inconnue".to_string())
        };
        containers_changed();
        deleted
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Local, transport-agnostic TCP<->WebSocket relay. Binds an ephemeral local
/// port, accepts one-time-token-authenticated WS connections for 45s, and
/// pipes raw bytes both ways to `port` (VNC, SPICE, ... whatever speaks a
/// plain TCP protocol on 127.0.0.1). Returns the `ws://` URL to connect to.
async fn spawn_tcp_ws_relay(channel: Option<localsock::Channel>, port: u16) -> Result<String, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|err| err.to_string())?;
    let proxy_port = listener.local_addr().map_err(|err| err.to_string())?.port();
    let token = random_token();
    let expected_path = format!("/{}", token);

    tauri::async_runtime::spawn(async move {
        let expires_at = tokio::time::Instant::now() + tokio::time::Duration::from_secs(45);
        loop {
            let Some(remaining) = expires_at.checked_duration_since(tokio::time::Instant::now())
            else {
                break;
            };
            let Ok(accept_result) = tokio::time::timeout(remaining, listener.accept()).await else {
                break;
            };
            let Ok((stream, _)) = accept_result else {
                break;
            };

            let expected_path = expected_path.clone();
            // Key presses and pointer moves are tiny: never held back.
            let _ = stream.set_nodelay(true);
            tauri::async_runtime::spawn(async move {
                let callback =
                    |req: &Request, response: Response| -> Result<Response, ErrorResponse> {
                        if req.uri().path() != expected_path {
                            let denied = tokio_tungstenite::tungstenite::http::Response::builder()
                                .status(403)
                                .body(Some("Forbidden".to_string()))
                                .expect("reponse 403 valide");
                            return Err(denied);
                        }
                        negotiate_binary_protocol(req, response)
                    };
                let Ok(websocket) = tokio_tungstenite::accept_hdr_async(stream, callback).await
                else {
                    return;
                };
                let Ok(tcp) = connect_local_port_with_retry(channel, port).await else {
                    return;
                };

                let (mut ws_write, mut ws_read) = websocket.split();
                let (mut tcp_read, mut tcp_write) = tokio::io::split(tcp);

                let ws_to_tcp = async {
                    while let Some(message) = ws_read.next().await {
                        match message {
                            Ok(Message::Binary(data)) => {
                                if tcp_write.write_all(&data).await.is_err() {
                                    break;
                                }
                            }
                            Ok(Message::Text(text)) => {
                                if tcp_write.write_all(text.as_str().as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                            Ok(Message::Close(_)) | Err(_) => break,
                            _ => {}
                        }
                    }
                };

                let tcp_to_ws = async {
                    // A full-screen update is megabytes: 8 KB made hundreds of
                    // messages of it, each one an event in the page.
                    let mut buffer = vec![0_u8; 64 * 1024];
                    loop {
                        let Ok(size) = tcp_read.read(&mut buffer).await else {
                            break;
                        };
                        if size == 0 {
                            break;
                        }
                        if ws_write
                            .send(Message::Binary(buffer[..size].to_vec().into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                };

                tokio::select! {
                    _ = ws_to_tcp => {},
                    _ = tcp_to_ws => {},
                }
            });
        }
    });

    Ok(format!("ws://127.0.0.1:{}/{}", proxy_port, token))
}

/// Reading the inventory touches the filesystem and probes processes; doing it
/// straight from an async command stalled a Tokio worker on every console open.
async fn running_vm(id: String) -> Result<LocalVm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = inventory_guard();
        let vms = read_local_vms()?;
        let vm = vms
            .into_iter()
            .find(|vm| vm.id == id)
            .ok_or_else(|| "VM locale introuvable".to_string())?;
        if vm.state != "running" {
            return Err("La VM doit etre demarree pour ouvrir la console.".to_string());
        }
        Ok(vm)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn local_console_url(id: String) -> Result<String, String> {
    let vm = running_vm(id).await?;
    let vnc_port = vm.vnc_port.ok_or_else(|| "Cette VM a ete lancee avec l'ancien mode console. Redemarre-la pour utiliser la console integree.".to_string())?;
    spawn_tcp_ws_relay(Some(localsock::Channel::Vnc), vnc_port).await
}

#[tauri::command]
async fn local_spice_console_url(id: String) -> Result<serde_json::Value, String> {
    let vm = running_vm(id).await?;
    let spice_port = vm.spice_port.ok_or_else(|| {
        vm.startup_notes
            .clone()
            .unwrap_or_else(|| "SPICE n'est pas actif pour cette VM (redemarre-la).".to_string())
    })?;
    let password = vm.spice_password.clone().unwrap_or_default();
    let url = spawn_tcp_ws_relay(None, spice_port).await?;
    Ok(serde_json::json!({ "url": url, "password": password }))
}

fn text_console_command(id: &str) -> Result<tokio::process::Command, String> {
    let (kind, name) = id
        .split_once(':')
        .ok_or_else(|| "Console texte locale disponible seulement pour Docker/LXC".to_string())?;
    let name = safe_container_name(name)?;
    match kind {
        "docker" => {
            if find_binary("docker").is_none() {
                return Err("Docker CLI introuvable".to_string());
            }
            let mut command = tokio::process::Command::from(docker::command()?);
            command
                .arg("exec")
                .arg("-i")
                .arg(&name)
                .arg("sh")
                .arg("-lc")
                .arg("if command -v bash >/dev/null 2>&1; then exec bash -li; else exec sh -i; fi");
            Ok(command)
        }
        "lxc" => {
            let command = containers::command(&[
                "exec",
                &name,
                "--",
                "sh",
                "-lc",
                "if command -v bash >/dev/null 2>&1; then exec bash -li; else exec sh -i; fi",
            ])?;
            Ok(tokio::process::Command::from(command))
        }
        _ => Err("Console texte locale disponible seulement pour Docker/LXC".to_string()),
    }
}

/// A shell's output, in whole characters: cut in the middle, an accent or a
/// frame line became two "�".
async fn forward_output(mut pipe: impl tokio::io::AsyncRead + Unpin, output: tokio::sync::mpsc::Sender<String>) {
    let mut buffer = vec![0_u8; 16 * 1024];
    let mut carry = Vec::new();
    while let Ok(size) = pipe.read(&mut buffer).await {
        if size == 0 {
            break;
        }
        let text = proxmox::take_utf8(&mut carry, &buffer[..size]);
        if !text.is_empty() && output.send(text).await.is_err() {
            break;
        }
    }
}

/// What the terminal typed. Its other messages (its size, which a shell
/// without a pseudo-terminal cannot use) were typed into the shell as JSON.
fn typed_text(message: &str) -> Option<String> {
    match serde_json::from_str::<serde_json::Value>(message) {
        Ok(serde_json::Value::Object(fields)) if fields.contains_key("type") => {
            (fields["type"] == "input").then(|| fields.get("data")?.as_str().map(str::to_string)).flatten()
        }
        _ => Some(message.to_string()),
    }
}

#[tauri::command]
async fn local_text_console_url(id: String) -> Result<String, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|err| err.to_string())?;
    let proxy_port = listener.local_addr().map_err(|err| err.to_string())?.port();
    let token = random_token();
    let expected_path = format!("/{}", token);

    tauri::async_runtime::spawn(async move {
        let expires_at = tokio::time::Instant::now() + tokio::time::Duration::from_secs(45);
        loop {
            let Some(remaining) = expires_at.checked_duration_since(tokio::time::Instant::now())
            else {
                break;
            };
            let Ok(accept_result) = tokio::time::timeout(remaining, listener.accept()).await else {
                break;
            };
            let Ok((stream, _)) = accept_result else {
                break;
            };

            let expected_path = expected_path.clone();
            let id = id.clone();
            tauri::async_runtime::spawn(async move {
                let callback =
                    |req: &Request, response: Response| -> Result<Response, ErrorResponse> {
                        if req.uri().path() != expected_path {
                            let denied = tokio_tungstenite::tungstenite::http::Response::builder()
                                .status(403)
                                .body(Some("Forbidden".to_string()))
                                .expect("reponse 403 valide");
                            return Err(denied);
                        }
                        Ok(response)
                    };
                let Ok(websocket) = tokio_tungstenite::accept_hdr_async(stream, callback).await
                else {
                    return;
                };

                let mut command = match text_console_command(&id) {
                    Ok(command) => command,
                    Err(message) => {
                        let (mut write, _) = websocket.split();
                        let _ = write.send(Message::Text(serde_json::json!({ "type": "output", "data": format!("{}\r\n", message) }).to_string().into())).await;
                        let _ = write.close().await;
                        return;
                    }
                };
                command
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                let Ok(mut child) = command.spawn() else {
                    let (mut write, _) = websocket.split();
                    let _ = write.send(Message::Text(serde_json::json!({ "type": "output", "data": "Impossible de lancer la console locale\r\n" }).to_string().into())).await;
                    let _ = write.close().await;
                    return;
                };

                let Some(mut child_stdin) = child.stdin.take() else {
                    let _ = child.kill().await;
                    return;
                };
                let Some(child_stdout) = child.stdout.take() else {
                    let _ = child.kill().await;
                    return;
                };
                let Some(child_stderr) = child.stderr.take() else {
                    let _ = child.kill().await;
                    return;
                };

                let (mut ws_write, mut ws_read) = websocket.split();
                // Bounded: `cat` of a big file waits for the terminal instead
                // of filling the memory.
                let (output_tx, mut output_rx) = tokio::sync::mpsc::channel::<String>(64);
                tauri::async_runtime::spawn(forward_output(child_stdout, output_tx.clone()));
                tauri::async_runtime::spawn(forward_output(child_stderr, output_tx));

                let ws_to_process = async {
                    while let Some(message) = ws_read.next().await {
                        let Ok(message) = message else {
                            break;
                        };
                        match message {
                            Message::Text(text) => {
                                let Some(data) = typed_text(&text) else { continue };
                                if child_stdin.write_all(data.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                            Message::Binary(data) => {
                                if child_stdin.write_all(&data).await.is_err() {
                                    break;
                                }
                            }
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                };

                let process_to_ws = async {
                    while let Some(data) = output_rx.recv().await {
                        let payload =
                            serde_json::json!({ "type": "output", "data": data }).to_string();
                        if ws_write.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                };

                tokio::select! {
                    _ = ws_to_process => {},
                    _ = process_to_ws => {},
                    _ = child.wait() => {},
                }
                let _ = child.kill().await;
            });
        }
    });

    Ok(format!("ws://127.0.0.1:{}/{}", proxy_port, token))
}

/// How the SPICE session is authenticated: `password-secret` read from a
/// private file. The inline `password=` form of older builds put the password
/// on the command line (visible to every account through `ps`): such a QEMU
/// gets the VNC console instead. Some Windows packages ship QEMU without SPICE
/// at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SpiceMode {
    Secret,
    Off,
}

/// One attempt at launching a VM. Features are dropped one at a time when a
/// build of QEMU (or a host) cannot provide them, instead of leaving the user
/// with a VM that "does not start" and no explanation.
#[derive(Clone, Debug, PartialEq, Eq)]
struct LaunchPlan {
    accelerator: String,
    spice: SpiceMode,
    /// Sound through SPICE (the console plays it).
    audio: bool,
    /// Sound straight to this computer's speakers (CoreAudio, PulseAudio /
    /// PipeWire, DirectSound) when SPICE is not there — Homebrew's QEMU on a
    /// Mac has no SPICE, and its VMs used to get no sound card at all.
    host_audio: bool,
    usb_tablet: bool,
    gpu_model: String,
    /// ARM64 only: UEFI firmware on pflash with a per-VM variable store, so
    /// boot entries (Windows Boot Manager, distro shims) survive a restart.
    uefi_vars: bool,
    /// Performance tuning (`tuned_launch_args`): iothread, io_uring,
    /// enlightenments… Each plan is tried tuned first, then untuned, so an
    /// older QEMU that rejects one option never costs the VM a feature.
    tuned: bool,
    note: Option<&'static str>,
}

/// QEMU audio backend for this computer's own speakers.
fn host_audio_backend() -> &'static str {
    if cfg!(target_os = "macos") {
        "coreaudio"
    } else if cfg!(target_os = "windows") {
        "dsound"
    } else {
        // PulseAudio protocol: PulseAudio itself or PipeWire's pulse server.
        "pa"
    }
}

/// The degradation ladder, most capable first. A failed attempt costs almost
/// nothing (QEMU rejects an unknown option in milliseconds), so trying the
/// full feature set first is free.
fn launch_plans(architecture: &str, gpu_model: &str) -> Vec<LaunchPlan> {
    let chain = platform::accelerator_chain(architecture);
    let preferred = chain.first().cloned().unwrap_or_else(|| "tcg".to_string());
    let arm64 = architecture == "arm64";
    let base = LaunchPlan {
        accelerator: preferred.clone(),
        spice: SpiceMode::Secret,
        audio: true,
        host_audio: false,
        usb_tablet: true,
        gpu_model: gpu_model.to_string(),
        uefi_vars: arm64,
        tuned: true,
        note: None,
    };
    let mut plans = vec![base.clone()];
    if arm64 {
        plans.push(LaunchPlan {
            uefi_vars: false,
            note: Some("variables UEFI non persistantes (firmware charge en lecture seule)"),
            ..base.clone()
        });
    }
    plans.extend([
        LaunchPlan {
            audio: false,
            note: Some("audio SPICE indisponible sur cette installation de QEMU"),
            ..base.clone()
        },
        LaunchPlan {
            spice: SpiceMode::Off,
            audio: false,
            host_audio: true,
            note: Some("SPICE indisponible sur cette installation de QEMU (console VNC utilisee, son par l'ordinateur)"),
            ..base.clone()
        },
        LaunchPlan {
            spice: SpiceMode::Off,
            audio: false,
            note: Some("SPICE et son indisponibles sur cette installation de QEMU (console VNC utilisee)"),
            ..base.clone()
        },
        LaunchPlan {
            spice: SpiceMode::Off,
            audio: false,
            gpu_model: "std".to_string(),
            note: Some("carte graphique virtio indisponible (VGA standard utilisee)"),
            ..base.clone()
        },
        LaunchPlan {
            spice: SpiceMode::Off,
            audio: false,
            host_audio: false,
            usb_tablet: false,
            gpu_model: "std".to_string(),
            uefi_vars: false,
            note: Some("peripheriques USB emules indisponibles (pointeur relatif)"),
            ..base.clone()
        },
    ]);
    for fallback in chain.into_iter().skip(1) {
        // Slower CPU, same machine: the pointer and the UEFI variables (hence
        // Secure Boot) are what the guest needs most, and TCG supports both.
        let tcg = LaunchPlan {
            accelerator: fallback,
            spice: SpiceMode::Off,
            audio: false,
            host_audio: false,
            usb_tablet: true,
            gpu_model: "std".to_string(),
            uefi_vars: arm64,
            tuned: true,
            note: Some(
                "acceleration materielle indisponible: la VM tourne en emulation logicielle (TCG)",
            ),
        };
        plans.push(tcg.clone());
        if arm64 {
            plans.push(LaunchPlan {
                uefi_vars: false,
                note: Some(
                    "acceleration materielle indisponible (TCG) et variables UEFI non persistantes",
                ),
                ..tcg
            });
        }
    }
    plans
        .into_iter()
        .flat_map(|plan| {
            let untuned = LaunchPlan {
                tuned: false,
                note: Some(plan.note.unwrap_or(
                    "optimisations de performance refusees par cette version de QEMU",
                )),
                ..plan.clone()
            };
            [plan, untuned]
        })
        .collect()
}

struct LaunchPorts {
    vnc_display: u16,
    spice_port: u16,
    spice_password: String,
    qmp_port: u16,
    qga_port: u16,
    agent_port: u16,
    /// UEFI firmware and the VM's variable store, prepared before launch.
    /// `None` on x86 means SeaBIOS; on ARM64, `-bios` with the QEMU firmware.
    uefi: Option<UefiFirmware>,
    /// swtpm control socket when the VM has TPM 2.0 and swtpm is installed.
    tpm_socket: Option<String>,
    /// QEMU device model for the TPM (`tpm_device_model`).
    tpm_device: String,
    /// Directory holding autounattend.xml, served to the guest as a FAT disk.
    unattend_dir: Option<String>,
    /// Where the guest's serial console is written. The UEFI firmware reports
    /// boot attempts and Secure Boot refusals there, and nowhere else.
    serial_log: Option<String>,
    /// Unified mode: loopback address/port forwarded to the guest's RDP.
    rdp_forward: Option<(String, u16)>,
}

fn build_qemu_command(
    qemu_path: &str,
    vm: &LocalVm,
    ports: &LaunchPorts,
    plan: &LaunchPlan,
) -> Result<Command, String> {
    let mut command = platform::command(qemu_path);
    command
        .arg("-name")
        .arg(&vm.id)
        .arg("-m")
        .arg(vm.memory_mib.to_string())
        .arg("-smp")
        // One socket: Windows 10/11 Home use a single socket and Pro two, so
        // a bare `-smp 8` (8 sockets on older QEMU) left most vCPUs idle.
        .arg(format!("{0},sockets=1,cores={0},threads=1", vm.cpu.max(1)));

    let period = vm.period_speed
        .then(|| platform::vintage_cpu(&vm.cpu_model))
        .flatten()
        .filter(|_| vm.architecture == "amd64");
    platform::machine_args_for(
        &mut command,
        &vm.architecture,
        if period.is_some() { "tcg-period" } else { &plan.accelerator },
        &vm.guest_os,
        plan.tuned,
        &vm.machine,
        &vm.cpu_model,
    );
    let append_pflash = |command: &mut Command, uefi: &UefiFirmware| -> Result<(), String> {
        validate_qemu_path(&uefi.code, "firmware")?;
        validate_qemu_path(&uefi.vars, "variables UEFI")?;
        if uefi.smm && vm.machine == "pc" {
            return Err("Secure Boot exige la machine q35 : choisissez q35 ou désactivez Secure Boot.".to_string());
        }
        if uefi.smm {
            // OVMF Secure Boot builds keep their variables behind SMM: the
            // guest OS cannot rewrite the Secure Boot keys, like on a real PC.
            command
                .args(["-machine", "smm=on"])
                .args(["-global", "driver=cfi.pflash01,property=secure,value=on"]);
        }
        command
            .arg("-drive")
            .arg(format!("if=pflash,format=raw,unit=0,readonly=on,file={}", uefi.code))
            .arg("-drive")
            .arg(format!("if=pflash,format=raw,unit=1,file={}", uefi.vars));
        Ok(())
    };
    if vm.architecture == "arm64" {
        match ports.uefi.as_ref().filter(|_| plan.uefi_vars) {
            Some(uefi) => append_pflash(&mut command, uefi)?,
            None => {
                let firmware = find_qemu_firmware(&vm.architecture).ok_or(
                    "Firmware ARM64 QEMU absent (EDK2/AAVMF). Installez QEMU depuis Configuration.",
                )?;
                command.arg("-bios").arg(firmware);
            }
        }
        // `virt` has no built-in input: without a USB controller an ARM64 guest
        // has neither keyboard nor mouse in the console. It also carries the
        // USB CD-ROMs.
        // `virt` has no PS/2 fallback either: dropping the tablet left the
        // guest with no mouse at all (Windows setup lost its pointer). The
        // xHCI controller is there anyway, so the tablet always is too.
        command.args(["-device", "qemu-xhci", "-device", "usb-kbd", "-device", "usb-tablet"]);
    } else if let Some(uefi) = &ports.uefi {
        // Never degraded: an OS installed in UEFI mode cannot boot from SeaBIOS.
        append_pflash(&mut command, uefi)?;
    }
    if vm.architecture != "arm64" && plan.usb_tablet {
        // An absolute pointing device is what keeps the VNC/SPICE cursor
        // aligned with the guest cursor.
        command.args(["-device", "usb-ehci", "-device", "usb-tablet"]);
    }

    let tuning = DiskTuning::for_launch(plan);
    if tuning.iothread {
        command.args(["-object", "iothread,id=virtua-io0"]);
    }
    append_disk_args(&mut command, &vm.architecture, &vm.disk_path, &vm.disk_bus, &tuning);
    append_cdrom_args(
        &mut command,
        &vm.architecture,
        vm.iso_path.as_deref(),
        vm.driver_iso_path.as_deref(),
    )?;
    if let Some((_, shift)) = period {
        // 2^shift ns per instruction; sleep=on idles the host instead of
        // racing ahead when the guest is faster than its period.
        command.arg("-icount").arg(format!("shift={shift},sleep=on"));
    }
    append_floppy_args(&mut command, &vm.architecture, &vm.machine, vm.floppy_path.as_deref(), vm.iso_path.as_deref())?;
    if vm.disposable.as_ref().is_some_and(|d| d.strict) {
        // Strict sandbox: every write goes to a temporary file QEMU drops on exit.
        command.arg("-snapshot");
    }
    append_gpu_args(&mut command, &vm.architecture, &plan.gpu_model);
    append_network_args(
        &mut command,
        &vm.architecture,
        &vm.network,
        &vm.network_model,
        &vm.guest_os,
        ports.rdp_forward.as_ref(),
    );
    if plan.tuned {
        append_tuned_devices(&mut command, vm, plan);
    }
    // Quick create (Debian): the installer is booted directly, with its preseed.
    if let Some(auto) = &vm.autoinstall {
        if let (Some(kernel), Some(initrd)) = (&auto.kernel, &auto.initrd) {
            command.arg("-kernel").arg(kernel).arg("-initrd").arg(initrd);
            if let Some(append) = &auto.append {
                command.arg("-append").arg(append);
            }
        }
    }

    if let Some(dir) = &ports.unattend_dir {
        validate_qemu_path(dir, "autounattend")?;
        let user_floppy = vm.floppy_path.as_deref().map(str::trim).is_some_and(|p| !p.is_empty());
        if vm.architecture != "arm64" && !user_floppy {
            // x86: drive A:. A USB stick is a *disk* to Windows Setup: found by
            // its inbox driver before the virtio disk (loaded later from the
            // driver disc), it became Disk 0 — the disk the quick-create answer
            // file wipes and installs to. Setup then failed on the read-only
            // stick, asked where to install, and "Windows 11 installation
            // failed" at the end of the copy. A floppy is never a Setup disk
            // (the server's quick create always used one).
            let drive = format!("format=raw,readonly=on,file=fat:floppy:{}", dir);
            if vm.machine == "pc" {
                command.arg("-drive").arg(format!("if=floppy,index=0,{drive}"));
            } else {
                command
                    .arg("-drive")
                    .arg(format!("if=none,id=virtua-unattend,{drive}"))
                    .args(["-device", "isa-fdc,id=virtua-unattend-fdc", "-device", "floppy,drive=virtua-unattend,bus=virtua-unattend-fdc.0,unit=0"]);
            }
        } else {
            // ARM64 `virt` has no floppy, and an x86 VM may already use A:.
            // vvfat: QEMU presents the directory as a read-only FAT disk. Windows
            // setup reads autounattend.xml from the root of any removable drive.
            command
                .arg("-drive")
                .arg(format!(
                    "if=none,id=virtua-unattend,format=raw,readonly=on,file=fat:{}",
                    dir
                ));
            if vm.architecture == "arm64" {
                command
                    .arg("-device")
                    .arg("usb-storage,drive=virtua-unattend,removable=on");
            } else {
                command
                    .arg("-device")
                    .arg("qemu-xhci,id=virtua-unattend-usb")
                    .arg("-device")
                    .arg("usb-storage,bus=virtua-unattend-usb.0,drive=virtua-unattend,removable=on");
            }
        }
    }

    if let Some(socket) = &ports.tpm_socket {
        validate_qemu_path(socket, "TPM")?;
        command
            .arg("-chardev")
            .arg(format!("socket,id=virtua-tpm-chr,path={}", socket))
            .arg("-tpmdev")
            .arg("emulator,id=virtua-tpm,chardev=virtua-tpm-chr")
            .arg("-device")
            .arg(format!("{},tpmdev=virtua-tpm", ports.tpm_device));
    }

    // Guest agent: private Unix socket (loopback TCP on Windows), localsock.rs.
    command
        .arg("-chardev")
        .arg(format!(
            "{},id=qga0",
            localsock::qemu_chardev(localsock::Channel::Qga, ports.qga_port)?
        ))
        .args([
            "-device",
            "virtio-serial-pci",
            "-device",
            "virtserialport,chardev=qga0,name=org.qemu.guest_agent.0",
        ]);
    // Agent Virtua: its own port, one persistent client (src/agent.rs).
    command
        .arg("-chardev")
        .arg(format!(
            "{},id=virtua-agent",
            localsock::qemu_chardev(localsock::Channel::Agent, ports.agent_port)?
        ))
        .arg("-device")
        .arg(format!("virtserialport,chardev=virtua-agent,name={}", agent::PORT_NAME));

    match plan.spice {
        SpiceMode::Secret => {
            // From a 0600 file, not `data=`: the command line is public (`ps`).
            let secret = localsock::secret_path("spice", ports.spice_port)?;
            validate_qemu_path(&secret.to_string_lossy(), "secret SPICE")?;
            command.arg("-object").arg(format!(
                "secret,id=virtua-spice-secret,format=raw,file={}",
                secret.to_string_lossy()
            ));
            command.arg("-spice").arg(format!(
                "port={},addr=127.0.0.1,disable-ticketing=off,password-secret=virtua-spice-secret",
                ports.spice_port
            ));
        }
        SpiceMode::Off => {}
    }
    if plan.audio || plan.host_audio {
        let backend = if plan.audio { "spice" } else { host_audio_backend() };
        command.arg("-audiodev").arg(format!("{backend},id=virtua-audio"));
        if vm.architecture == "arm64" {
            // Windows on ARM has an inbox USB Audio class driver; HD Audio
            // is not a given there. `virt` always has its xHCI bus (above).
            command.args(["-device", "usb-audio,audiodev=virtua-audio"]);
        } else {
            // `hda-duplex` is a codec: without its `intel-hda` controller QEMU
            // refuses to start with "No 'HDA bus' bus found".
            command
                .args(["-device", "intel-hda"])
                .args(["-device", "hda-duplex,audiodev=virtua-audio"]);
        }
    }

    if let Some(path) = &ports.serial_log {
        validate_qemu_path(path, "journal serie")?;
        command
            .arg("-chardev")
            .arg(format!("file,id=virtua-serial,path={}", path))
            .arg("-serial")
            .arg("chardev:virtua-serial");
    }

    command
        .arg("-display")
        .arg("none")
        .arg("-vnc")
        .arg(localsock::qemu_vnc(ports.vnc_display + 5900)?)
        .arg("-qmp")
        .arg(localsock::qemu_qmp(ports.qmp_port)?);
    Ok(command)
}

/// Give QEMU time to fail: reading the log after 350 ms reported "started" for
/// commands that died a second later (a missing accelerator on Windows is the
/// usual case), leaving a phantom running VM in the inventory.
///
/// QEMU only serves QMP from its main loop, i.e. once every option, device
/// and accelerator has been accepted: a QMP answer ends the wait early (plus
/// a short grace for a vCPU that fails on its first run) instead of always
/// paying the full 2.5 s on every start.
fn wait_for_qemu(child: &mut std::process::Child, qmp_port: u16) -> Result<(), String> {
    let started = std::time::Instant::now();
    let deadline = started + Duration::from_millis(2500);
    let mut ready_at: Option<std::time::Instant> = None;
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => return Err(status.to_string()),
            Ok(None) => {}
            Err(err) => return Err(err.to_string()),
        }
        match ready_at {
            Some(at) if at.elapsed() >= Duration::from_millis(300) => return Ok(()),
            Some(_) => {}
            None if qmp_answers(qmp_port) => ready_at = Some(std::time::Instant::now()),
            None => {}
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    Ok(())
}

/// True once QEMU's main loop answers on QMP.
fn qmp_answers(port: u16) -> bool {
    let Ok(mut stream) = localsock::connect(localsock::Channel::Qmp, port, Duration::from_millis(150)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let mut buffer = [0_u8; 1024];
    matches!(stream.read(&mut buffer), Ok(size) if size > 0 && buffer[..size].windows(4).any(|w| w == b"QMP\""))
}

/// The QEMU command line as written to the log, SPICE password masked.
fn loggable_command(command: &Command, secret: &str) -> String {
    std::iter::once(command.get_program())
        .chain(command.get_args())
        .map(|arg| arg.to_string_lossy().replace(secret, "***"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// What one launch attempt printed, capped so a chatty failure stays readable.
fn read_log_from(path: &Path, offset: u64) -> Option<String> {
    let raw = fs::read(path).ok()?;
    let start = (offset as usize).min(raw.len());
    let tail = &raw[start..];
    let tail = &tail[tail.len().saturating_sub(1200)..];
    Some(String::from_utf8_lossy(tail).trim().to_string())
}

/// The line that explains a QEMU refusal: QEMU prefixes its errors with the
/// binary name; anything else falls back to the last line printed.
fn qemu_error_summary(output: &str) -> String {
    let lines: Vec<&str> = output.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let line = lines
        .iter()
        .find(|l| l.starts_with("qemu-system") || l.to_ascii_lowercase().contains("error"))
        .or(lines.last())
        .copied()
        .unwrap_or("raison inconnue");
    line.chars().take(220).collect()
}

/// The answer file Rufus also writes: LabConfig keys lift the hardware checks
/// in Windows PE, BypassNRO lets the out-of-box setup finish offline (no
/// network driver before NetKVM is installed from the driver disc).
fn windows_unattend_xml(architecture: &str) -> String {
    let arch = if architecture == "arm64" { "arm64" } else { "amd64" };
    let component = |name: &str, body: String| {
        format!(
            r#"    <component name="{name}" processorArchitecture="{arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <RunSynchronous>
{body}      </RunSynchronous>
    </component>
"#
        )
    };
    let commands = |items: &[&str]| {
        items
            .iter()
            .enumerate()
            .map(|(index, path)| {
                format!(
                    "        <RunSynchronousCommand wcm:action=\"add\"><Order>{}</Order><Path>{}</Path></RunSynchronousCommand>\n",
                    index + 1,
                    path
                )
            })
            .collect::<String>()
    };
    let lab = |key: &str| format!(r"reg add HKLM\SYSTEM\Setup\LabConfig /v {key} /t REG_DWORD /d 1 /f");
    let pe = [
        lab("BypassTPMCheck"),
        lab("BypassSecureBootCheck"),
        lab("BypassRAMCheck"),
        lab("BypassStorageCheck"),
        lab("BypassCPUCheck"),
    ];
    let pe_refs: Vec<&str> = pe.iter().map(String::as_str).collect();
    format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<unattend xmlns=\"urn:schemas-microsoft-com:unattend\">\n  <settings pass=\"windowsPE\">\n{}  </settings>\n  <settings pass=\"specialize\">\n{}  </settings>\n</unattend>\n",
        component("Microsoft-Windows-Setup", commands(&pe_refs)),
        component(
            "Microsoft-Windows-Deployment",
            commands(&[r"reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\OOBE /v BypassNRO /t REG_DWORD /d 1 /f"])
        ),
    )
}

/// Writes the answer file when it applies: a Windows guest with its
/// installer mounted and the bypass left on.
fn prepare_windows_unattend(vm: &LocalVm) -> Option<String> {
    let installer = vm.iso_path.as_deref().map(str::trim).unwrap_or("");
    let quick = vm.autoinstall.as_ref().filter(|auto| auto.os == "windows11");
    if vm.guest_os != "windows" || installer.is_empty() || (!vm.windows_setup_bypass && quick.is_none()) {
        return None;
    }
    let dir = local_state_dir()
        .ok()?
        .join("Unattend")
        .join(safe_file_name(&vm.id).ok()?);
    fs::create_dir_all(&dir).ok()?;
    let xml = match quick {
        // Quick create: the whole installation, not just the hardware checks.
        Some(auto) => quickcreate::windows_answer_file(
            &vm.architecture,
            auto.language.as_deref().unwrap_or("en-US"),
            &quickcreate::host_name(&vm.name, 15),
        ),
        None => windows_unattend_xml(&vm.architecture),
    };
    fs::write(dir.join("autounattend.xml"), xml).ok()?;
    if quick.is_some() {
        // Installed at first logon (quickcreate::windows_answer_file).
        fs::write(dir.join("virtua-agent.exe"), agent::agent_binary(&vm.architecture)).ok()?;
    } else {
        let _ = fs::remove_file(dir.join("virtua-agent.exe"));
    }
    Some(dir.to_string_lossy().to_string())
}

/// pflash banks on `virt` are exactly 64 MiB; a smaller firmware build
/// (`QEMU_EFI.fd`) only loads through `-bios`.
const PFLASH_BYTES: u64 = 64 * 1024 * 1024;

fn uefi_vars_path(vm: &LocalVm) -> PathBuf {
    Path::new(&vm.disk_path).with_extension("efivars.fd")
}

/// The firmware of a launch: the bundled Secure Boot-capable EDK2 for
/// Windows guests and Secure Boot VMs, otherwise the installed QEMU's own
/// ARM64 firmware with a per-VM variable store (x86: SeaBIOS).
fn prepare_uefi(vm: &LocalVm) -> Result<Option<UefiFirmware>, String> {
    if let Some(bundled) = firmware::prepare(vm)? {
        return Ok(Some(bundled));
    }
    Ok(prepare_uefi_vars(vm).and_then(|vars| {
        Some(UefiFirmware {
            code: find_qemu_firmware("arm64")?,
            vars,
            secure_boot: false,
            smm: false,
        })
    }))
}

/// The per-VM UEFI variable store, created on first start from the vars
/// template shipped next to the firmware. `None` falls back to `-bios`.
fn prepare_uefi_vars(vm: &LocalVm) -> Option<String> {
    if vm.architecture != "arm64" {
        return None;
    }
    let firmware = find_qemu_firmware("arm64")?;
    if fs::metadata(&firmware).ok()?.len() != PFLASH_BYTES {
        return None;
    }
    let path = uefi_vars_path(vm);
    if !path.is_file() {
        let template = platform::firmware_vars_template(&firmware).filter(|template| {
            fs::metadata(template)
                .map(|meta| meta.len() == PFLASH_BYTES)
                .unwrap_or(false)
        });
        let created = match template {
            Some(template) => fs::copy(template, &path).map(|_| ()),
            // EDK2 formats an invalid variable store on first boot.
            None => fs::File::create(&path).and_then(|file| file.set_len(PFLASH_BYTES)),
        };
        if created.is_err() {
            let _ = fs::remove_file(&path);
            return None;
        }
    }
    Some(path.to_string_lossy().to_string())
}

/// The TPM device a guest gets. ARM64 `virt` only takes a sysbus TPM:
/// - `tpm-crb-device` when the QEMU build has it (UTM's fork): the CRB
///   interface is the one Windows on ARM drives;
/// - else upstream's `tpm-tis-device` with `ppi=off`. Its Physical Presence
///   page is a 1 KiB RAM region, and HVF only maps 16 KiB-aligned memory:
///   QEMU aborted with HV_BAD_ARGUMENT, every accelerated start failed and
///   the VM fell back to TCG. PPI only lets the OS ask the firmware to clear
///   the TPM; the TPM itself is unaffected.
fn tpm_device_model(architecture: &str, has_crb_device: bool, ppi_option: bool) -> String {
    match (architecture, has_crb_device, ppi_option) {
        ("arm64", true, _) => "tpm-crb-device".to_string(),
        ("arm64", false, true) => "tpm-tis-device,ppi=off".to_string(),
        ("arm64", false, false) => "tpm-tis-device".to_string(),
        _ => "tpm-tis".to_string(),
    }
}

fn tpm_state_dir(vm_id: &str) -> Result<PathBuf, String> {
    Ok(local_state_dir()?.join("TPM").join(safe_file_name(vm_id)?))
}

/// One software TPM per launch attempt: `--terminate` makes swtpm exit when
/// QEMU closes the control channel, which also happens when an attempt of
/// the fallback ladder fails.
#[cfg(unix)]
fn spawn_swtpm(vm: &LocalVm, swtpm: &str) -> Result<(std::process::Child, PathBuf), String> {
    let state = tpm_state_dir(&vm.id)?;
    fs::create_dir_all(&state).map_err(|err| format!("Etat TPM impossible: {}", err))?;
    // A Unix socket path is capped at ~104 bytes on macOS: the Application
    // Support directory is too deep for it, the per-user temp dir is not.
    let socket = env::temp_dir().join(format!("virtua-tpm-{}.sock", safe_file_name(&vm.id)?));
    let _ = fs::remove_file(&socket);
    let mut command = platform::command(swtpm);
    command
        .args(["socket", "--tpm2", "--terminate", "--tpmstate"])
        .arg(format!("dir={}", state.to_string_lossy()))
        .arg("--ctrl")
        .arg(format!("type=unixio,path={}", socket.to_string_lossy()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|err| format!("swtpm impossible: {}", err))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !socket.exists() {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("swtpm a quitte au demarrage ({})", status));
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("swtpm ne repond pas".to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok((child, socket))
}

#[cfg(not(unix))]
fn spawn_swtpm(_vm: &LocalVm, _swtpm: &str) -> Result<(std::process::Child, PathBuf), String> {
    Err("TPM 2.0 logiciel non disponible sur Windows en mode local".to_string())
}

fn start_local_vm(vm: &mut LocalVm, others: &[LocalVm]) -> Result<(), String> {
    let diagnostics = qemu_diagnostics_blocking()?;
    let qemu_path = match vm.architecture.as_str() {
        "arm64" => diagnostics.qemu_system_arm64.path,
        "amd64" => diagnostics.qemu_system_amd64.path,
        _ => None,
    }
    .ok_or_else(|| {
        format!(
            "QEMU system pour {} est introuvable. Installez-le depuis Configuration → Moteurs locaux.",
            vm.architecture
        )
    })?;

    if !Path::new(&vm.disk_path).is_file() {
        return Err(format!("Disque introuvable: {}", vm.disk_path));
    }
    validate_qemu_path(&vm.disk_path, "de disque")?;
    for (label, path) in [("ISO", &vm.iso_path), ("ISO pilotes", &vm.driver_iso_path)] {
        if let Some(path) = path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            if !Path::new(path).is_file() {
                return Err(format!("{} introuvable: {}", label, path));
            }
        }
    }

    let reserved = |pick: fn(&LocalVm) -> Option<u16>| -> Vec<u16> {
        others.iter().filter_map(pick).collect()
    };
    let vnc_port = find_free_port_excluding(5901, 5999, &reserved(|vm| vm.vnc_port))
        .ok_or_else(|| "Aucun port console local disponible".to_string())?;
    let qmp_port = find_free_port_excluding(6001, 6099, &reserved(|vm| vm.qmp_port))
        .ok_or_else(|| "Aucun port controle QEMU local disponible".to_string())?;
    let spice_port = find_free_port_excluding(5701, 5799, &reserved(|vm| vm.spice_port))
        .ok_or_else(|| "Aucun port SPICE local disponible".to_string())?;
    let qga_port = find_free_port_excluding(6201, 6299, &reserved(|vm| vm.qga_port))
        .ok_or_else(|| "Aucun port agent invite disponible".to_string())?;
    // Not 6301-6399: that is the Unified mode's RDP forward (both used to
    // pick 6301, and QEMU then refused the second: "Could not set up host
    // forwarding rule 'tcp:127.0.0.1:6301-:3389'").
    let agent_port = find_free_port_excluding(6401, 6499, &reserved(|vm| vm.agent_port))
        .ok_or_else(|| "Aucun port Agent Virtua disponible".to_string())?;
    let mut ports = LaunchPorts {
        vnc_display: vnc_port - 5900,
        spice_port,
        spice_password: random_token(),
        qmp_port,
        qga_port,
        agent_port,
        uefi: prepare_uefi(vm)?,
        tpm_socket: None,
        tpm_device: tpm_device_model(
            &vm.architecture,
            vm.architecture == "arm64" && platform::qemu_has_device("arm64", "tpm-crb-device"),
            true,
        ),
        unattend_dir: None,
        serial_log: None,
        rdp_forward: None,
    };
    // Every Windows guest on the NAT network gets its RDP forwarded to
    // loopback, so enabling the Unified mode never needs a VM restart.
    if vm.guest_os == "windows" && normalize_network_mode(Some(vm.network.clone())) == "user" {
        if let Some(port) = find_free_port_excluding(6301, 6399, &reserved(|vm| vm.rdp_port)) {
            ports.rdp_forward = Some((unified::loopback_address(port), port));
        }
    }

    let log_dir = local_state_dir()?.join("Logs");
    fs::create_dir_all(&log_dir).map_err(|err| err.to_string())?;
    let log_path = log_dir.join(format!("{}-qemu.log", safe_file_name(&vm.name)?));
    ports.serial_log = Some(
        log_dir
            .join(format!("{}-serial.log", safe_file_name(&vm.name)?))
            .to_string_lossy()
            .to_string(),
    );
    // One file per start, every attempt of the fallback ladder kept in it:
    // wiping it between attempts erased why the accelerated launch failed.
    let _ = fs::write(&log_path, b"");

    let mut notes: Vec<String> = vec![];
    let mut swtpm = None;
    if vm.tpm2 {
        swtpm = find_binary("swtpm");
        if swtpm.is_none() {
            notes.push(if cfg!(windows) {
                "TPM 2.0 non disponible sur Windows en mode local (option ignoree)".to_string()
            } else {
                "TPM 2.0 ignore: swtpm est absent (brew install swtpm)".to_string()
            });
        }
    }
    let secure_boot_active = ports.uefi.as_ref().is_some_and(|uefi| uefi.secure_boot);
    // A real TPM and real Secure Boot pass Windows 11's checks as on a PC: the
    // answer-file bypass is only a fallback for hosts that cannot emulate them.
    let quick_windows = vm.autoinstall.as_ref().is_some_and(|auto| auto.os == "windows11");
    if quick_windows || !(vm.tpm2 && swtpm.is_some() && secure_boot_active) {
        ports.unattend_dir = prepare_windows_unattend(vm);
    }
    if ports.unattend_dir.is_some() {
        notes.push(
            "installation Windows: TPM 2.0 ou Secure Boot indisponible ici, controles de Windows 11 contournes (autounattend.xml)"
                .to_string(),
        );
    }
    let preferred_accelerator = platform::accelerator_chain(&vm.architecture)
        .first()
        .cloned()
        .unwrap_or_else(|| "tcg".to_string());
    // Why the hardware-accelerated attempts failed, once SPICE is out of the
    // picture: that is the reason a VM ends up on slow TCG.
    let mut accelerated_failure: Option<String> = None;
    let mut spice_unavailable = false;
    let mut failures: Vec<String> = vec![];
    // Read by QEMU (`-object secret,file=…`), never on its command line.
    localsock::write_secret(&localsock::secret_path("spice", spice_port)?, &ports.spice_password)?;

    for (attempt, plan) in launch_plans(&vm.architecture, &vm.gpu_model).into_iter().enumerate() {
        // Homebrew's QEMU ships without SPICE: once QEMU said so, the other
        // SPICE plans can only fail the same way.
        if spice_unavailable && plan.spice != SpiceMode::Off {
            continue;
        }
        let log_file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|err| format!("Log QEMU impossible: {}", err))?;
        let log_error = log_file
            .try_clone()
            .map_err(|err| format!("Log QEMU impossible: {}", err))?;
        let mut tpm = None;
        if let Some(binary) = swtpm.clone() {
            match spawn_swtpm(vm, &binary) {
                Ok(started) => tpm = Some(started),
                Err(err) => {
                    notes.push(format!("TPM 2.0 ignore: {}", err));
                    swtpm = None;
                }
            }
        }
        ports.tpm_socket = tpm
            .as_ref()
            .map(|(_, socket)| socket.to_string_lossy().to_string());
        let stop_tpm = |tpm: Option<(std::process::Child, PathBuf)>| {
            if let Some((mut child, socket)) = tpm {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_file(socket);
            }
        };

        let mut command = match build_qemu_command(&qemu_path, vm, &ports, &plan) {
            Ok(command) => command,
            Err(err) => {
                stop_tpm(tpm);
                return Err(err);
            }
        };
        let attempt_start = {
            let mut header = &log_file;
            let _ = writeln!(
                header,
                "=== Tentative {} : accel={} spice={:?} audio={} gpu={} uefi_vars={} tpm={} ===\n{}",
                attempt + 1,
                plan.accelerator,
                plan.spice,
                plan.audio,
                plan.gpu_model,
                plan.uefi_vars,
                ports.tpm_socket.is_some(),
                loggable_command(&command, &ports.spice_password),
            );
            fs::metadata(&log_path).map(|meta| meta.len()).unwrap_or(0)
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_error));

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                stop_tpm(tpm);
                failures.push(format!("Lancement QEMU impossible: {}", err));
                continue;
            }
        };
        match wait_for_qemu(&mut child, qmp_port) {
            Ok(()) => {
                if let Some(note) = plan.note {
                    notes.push(note.to_string());
                }
                if spice_unavailable {
                    notes.push("QEMU installe sans SPICE (console VNC, pas de son)".to_string());
                }
                if secure_boot_active && vm.architecture == "arm64" && !plan.uefi_vars {
                    notes.push("Secure Boot perdu: firmware charge sans ses variables".to_string());
                }
                if plan.accelerator != preferred_accelerator {
                    if let Some(reason) = &accelerated_failure {
                        notes.push(format!(
                            "{} refuse par QEMU: {} (journal: Logs/{}-qemu.log)",
                            preferred_accelerator.to_uppercase(),
                            reason,
                            safe_file_name(&vm.name).unwrap_or_default()
                        ));
                    }
                }
                if let Some((mut swtpm_child, _)) = tpm {
                    // Reap swtpm once QEMU lets it go, instead of leaving a
                    // zombie per VM run.
                    std::thread::spawn(move || {
                        let _ = swtpm_child.wait();
                    });
                }
                vm.pid = Some(child.id());
                // Same for QEMU itself: a stopped VM stayed as a zombie until
                // the app was closed.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                vm.vnc_port = Some(vnc_port);
                let spice_enabled = plan.spice != SpiceMode::Off;
                vm.spice_port = spice_enabled.then_some(spice_port);
                vm.spice_password = spice_enabled.then(|| ports.spice_password.clone());
                vm.qmp_port = Some(qmp_port);
                vm.qga_port = Some(qga_port);
                vm.agent_port = Some(agent_port);
                vm.rdp_port = ports.rdp_forward.as_ref().map(|(_, port)| *port);
                vm.guest_ip = None;
                vm.guest_agent_running = false;
                vm.qga_last_probe_at = None;
                vm.cpu_usage = Some(0.0);
                vm.memory_usage = Some(0.0);
                vm.uptime_seconds = Some(0);
                vm.state = "running".to_string();
                vm.startup_notes = (!notes.is_empty()).then(|| notes.join(" · "));
                vm.updated_at = now_string();
                return Ok(());
            }
            Err(status) => {
                stop_tpm(tpm);
                let details = read_log_from(&log_path, attempt_start)
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or(status);
                let summary = qemu_error_summary(&details);
                if summary.contains("ppi") && ports.tpm_device.contains("ppi=off") {
                    // A QEMU too old for the `ppi` property: keep the TPM, drop the option.
                    ports.tpm_device = tpm_device_model(&vm.architecture, false, false);
                }
                if summary.contains("-spice") {
                    spice_unavailable = true;
                } else if plan.accelerator == preferred_accelerator {
                    accelerated_failure = Some(summary);
                }
                failures.push(details);
            }
        }
    }

    Err(format!(
        "QEMU a quitte au demarrage, y compris apres repli sans SPICE/audio et sans accélération. Dernier journal: {}",
        failures.last().cloned().unwrap_or_default()
    ))
}

fn stop_local_vm_fields(vm: &mut LocalVm) {
    vm.pid = None;
    vm.vnc_port = None;
    vm.rdp_port = None;
    vm.spice_port = None;
    vm.spice_password = None;
    vm.qmp_port = None;
    clear_vm_guest_agent_state(vm);
    vm.cpu_usage = None;
    vm.memory_usage = None;
    vm.uptime_seconds = None;
    vm.state = "stopped".to_string();
    vm.updated_at = now_string();
}

/// True once QEMU is gone, false when it is still there after `wait`.
fn vm_exits_within(vm: &LocalVm, wait: Duration) -> bool {
    let deadline = std::time::Instant::now() + wait;
    while vm_process_alive(vm) {
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

/// End QEMU and wait until it is really gone: asked first (it then writes its
/// disk caches out, which takes a while on a slow drive), forced after `grace`.
/// An error means that it still runs and still holds its disk.
fn end_vm_process(vm: &LocalVm, grace: Duration) -> Result<(), String> {
    let Some(pid) = vm.pid.filter(|_| vm_process_alive(vm)) else {
        return Ok(());
    };
    if let Some(qmp_port) = vm.qmp_port {
        if qmp_execute(qmp_port, "quit").is_ok() && vm_exits_within(vm, grace) {
            return Ok(());
        }
    }
    if vm_process_alive(vm) {
        platform::terminate(pid)?;
    }
    if vm_exits_within(vm, Duration::from_secs(5)) {
        Ok(())
    } else {
        Err(format!("QEMU ne s’arrête pas pour « {} » (processus {pid}).", vm.name))
    }
}

/// « Redémarrer » used to cut the power at once: files being written in the
/// guest were lost. Its system is now asked to shut down and given some time;
/// the inventory stays available meanwhile.
fn restart_local_vm(id: &str) -> Result<LocalVm, String> {
    let (vm, claim) = {
        let _guard = inventory_guard();
        let vm = read_local_vms()?
            .into_iter()
            .find(|vm| vm.id == id)
            .ok_or_else(|| "VM locale introuvable".to_string())?;
        let claim = busy::claim(&vm.id, &vm.name, busy::RESTART)?;
        (vm, claim)
    };
    if let (Some(wait), Some(qmp_port)) = (shutdown_patience(&vm), vm.qmp_port) {
        if vm_process_alive(&vm) && qmp_execute(qmp_port, "system_powerdown").is_ok() {
            vm_exits_within(&vm, wait);
        }
    }
    let _guard = inventory_guard();
    drop(claim);
    run_vm_action(id, "restart")
}

/// How long a guest gets to shut down on its own; none for those that have no
/// notion of it (DOS and its time, an installer that is still running).
fn shutdown_patience(vm: &LocalVm) -> Option<Duration> {
    let period = vm.period_speed || matches!(vm.cpu_model.as_str(), "286" | "386" | "486" | "pentium");
    if period || vm.autoinstall.is_some() {
        None
    } else {
        Some(Duration::from_secs(if vm.guest_agent_running { 45 } else { 20 }))
    }
}

fn run_vm_action(id: &str, action: &str) -> Result<LocalVm, String> {
    let mut vms = read_local_vms()?;
    let index = vms
        .iter()
        .position(|vm| vm.id == id)
        .ok_or_else(|| "VM locale introuvable".to_string())?;
    let mut vm = vms[index].clone();
    busy::ensure_free(&vm.id, &vm.name)?;

    match action {
        "start" => {
            if vm_process_alive(&vm) {
                return Ok(vm);
            }
            let others: Vec<LocalVm> = vms
                .iter()
                .filter(|other| other.id != vm.id)
                .cloned()
                .collect();
            // Persist the stopped state before a long start attempt so a crash
            // mid-launch cannot leave a bogus PID behind.
            start_local_vm(&mut vm, &others)?;
        }
        "shutdown" => {
            if !vm_process_alive(&vm) {
                stop_local_vm_fields(&mut vm);
            } else if let Some(qmp_port) = vm.qmp_port {
                qmp_execute(qmp_port, "system_powerdown")?;
                vm.state = "stopping".to_string();
                vm.updated_at = now_string();
            } else {
                return Err("Cette VM a ete lancee sans controle QMP. Redemarre-la pour utiliser l'arret propre.".to_string());
            }
        }
        "stop" => {
            end_vm_process(&vm, Duration::from_secs(10))?;
            stop_local_vm_fields(&mut vm);
        }
        "restart" => {
            end_vm_process(&vm, Duration::from_secs(10))?;
            stop_local_vm_fields(&mut vm);
            vms[index] = vm;
            write_local_vms(&vms)?;
            return run_vm_action(id, "start");
        }
        _ => return Err("Action locale inconnue".to_string()),
    }

    vms[index] = vm.clone();
    write_local_vms(&vms)?;
    Ok(vm)
}

#[tauri::command]
async fn local_run_action(id: String, action: String) -> Result<LocalVm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if action == "restart" {
            return restart_local_vm(&id);
        }
        let _guard = inventory_guard();
        run_vm_action(&id, &action)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn local_run_container_action(
    id: String,
    action: String,
) -> Result<LocalContainerResource, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (kind, name) = id
            .split_once(':')
            .ok_or_else(|| "Ressource locale inconnue".to_string())?;
        safe_container_name(name)?;
        let done = match kind {
            "docker" => {
                let docker_action = match action.as_str() {
                    "start" => "start",
                    "restart" => "restart",
                    "shutdown" | "stop" => "stop",
                    _ => return Err("Action Docker inconnue".to_string()),
                };
                command_output("docker", &[docker_action, name]).inspect_err(|_| containers_changed())?;
                list_docker_resources()
                    .into_iter()
                    .find(|resource| resource.name == name)
                    .ok_or_else(|| "Conteneur Docker introuvable".to_string())
            }
            "lxc" => {
                match action.as_str() {
                    "start" => {
                        containers::output(&["start", name])?;
                    }
                    "restart" => {
                        containers::output(&["restart", name])?;
                    }
                    "shutdown" => {
                        containers::output(&["stop", name])?;
                    }
                    "stop" => {
                        containers::output(&["stop", name, "--force"])?;
                    }
                    _ => return Err("Action LXC inconnue".to_string()),
                }
                list_lxc_resources()
                    .into_iter()
                    .find(|resource| resource.name == name)
                    .ok_or_else(|| "Conteneur LXC introuvable".to_string())
            }
            _ => Err("Ressource locale inconnue".to_string()),
        };
        containers_changed();
        done
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Append one line to `<data dir>/Logs/desktop.log`. Windows gives no console
/// and no crash report for a packaged Tauri app: without this, "ça plante" was
/// unreproducible.
fn log_line(message: &str) {
    let Ok(dir) = local_state_dir().map(|dir| dir.join("Logs")) else {
        return;
    };
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("desktop.log");
    // Keep the log bounded so it can never fill the user's disk.
    if fs::metadata(&path)
        .map(|m| m.len() > 2 * 1024 * 1024)
        .unwrap_or(false)
    {
        let _ = fs::rename(&path, dir.join("desktop.log.1"));
    }
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{}] {}", now_string(), message);
    }
}

fn install_crash_log() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "?".to_string());
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".to_string());
        log_line(&format!("PANIC {location} — {payload}"));
        previous(info);
    }));
}

/// Route the window opens on, asked on the command line (taken once).
static LAUNCH_REQUEST: Mutex<Option<String>> = Mutex::new(None);

fn set_launch_request(route: String) {
    if let Ok(mut request) = LAUNCH_REQUEST.lock() {
        *request = Some(route);
    }
}

#[tauri::command]
fn take_launch_request() -> Option<String> {
    LAUNCH_REQUEST.lock().ok().and_then(|mut request| request.take())
}

/// The screen is driven by NVIDIA's own driver. A laptop whose panel hangs off
/// the Intel or AMD chip keeps the fast path.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn nvidia_draws_the_screen(drm: &Path) -> bool {
    let cards: Vec<(bool, bool)> = fs::read_dir(drm)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter(|path| path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.strip_prefix("card").is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))))
        .map(|card| {
            let driver = fs::read_link(card.join("device/driver")).ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()));
            let primary = fs::read_to_string(card.join("device/boot_vga")).is_ok_and(|v| v.trim() == "1");
            (driver.as_deref() == Some("nvidia"), primary)
        })
        .collect();
    match cards.iter().find(|(_, primary)| *primary) {
        Some((nvidia, _)) => *nvidia,
        None => !cards.is_empty() && cards.iter().all(|(nvidia, _)| *nvidia),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Host launchers of the Unified mode: open one Windows app, no window.
    let args: Vec<String> = env::args().collect();
    if let Some(position) = args.iter().position(|arg| arg == "--unified-launch") {
        std::process::exit(unified::cli(&args[position + 1..]));
    }
    // AuxiNux Shell (Applications Windows) reads the Unified mode from here:
    // Windows VMs, state, readiness and their apps (icons in base64), as JSON.
    if args.iter().any(|arg| arg == "--unified-list") {
        std::process::exit(unified::list_cli());
    }
    if let Some(position) = args.iter().position(|arg| arg == "--unified-integrate") {
        std::process::exit(unified::integrate_cli(&args[position + 1..]));
    }
    // « Installer Windows 11 » of AuxiNux Shell: open on the quick create,
    // language already chosen (the window then shows the progress as usual).
    if let Some(position) = args.iter().position(|arg| arg == "--quick-create-windows") {
        let language = args.get(position + 1).map(String::as_str).filter(|a| !a.starts_with("--"));
        match msdownload::WindowsLanguage::parse(language) {
            Ok(language) => set_launch_request(format!("/vms?create=windows11&lang={}", language.code())),
            Err(error) => log_line(&format!("--quick-create-windows: {error}")),
        }
    }
    #[cfg(target_os = "linux")]
    if env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() && nvidia_draws_the_screen(Path::new("/sys/class/drm")) {
        // WebKitGTK shares its frames through DMA-BUF, which the proprietary
        // driver often refuses: a blank window, or "Error 71" on Wayland.
        env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    install_crash_log();
    log_line(&format!(
        "demarrage {} {} sur {}/{}",
        env!("CARGO_PKG_NAME"),
        env!("CARGO_PKG_VERSION"),
        env::consts::OS,
        env::consts::ARCH
    ));
    tauri::Builder::default()
        .setup(|app| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                fit_to_screen(&window);
            }
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            take_launch_request,
            proxmox::pve_probe,
            proxmox::pve_login,
            proxmox::pve_restore,
            proxmox::pve_logout,
            proxmox::pve_api,
            proxmox::pve_console,
            cloud::cloud_request,
            cloud::cloud_cancel,
            secrets::connection_secret_save,
            secrets::connection_secret_load,
            secrets::connection_secret_clear,
            secrets::connections_load,
            secrets::connections_save,
            load_refresh_token,
            clear_refresh_token,
            save_desktop_setting,
            load_desktop_setting,
            clear_desktop_setting,
            runtime_platform,
            log_ui_error,
            netprobe::desktop_probe_server,
            appearance::desktop_appearance,
            local_host_metrics,
            local_qemu_diagnostics,
            local_load_storage_config,
            local_save_storage_config,
            local_storage_inventory,
            local_list_remote_templates,
            local_download_template,
            local_ensure_virtio_win,
            local_import_vm_template,
            local_export_vm_template,
            local_delete_storage_file,
            local_list_snapshots,
            local_create_snapshot,
            local_delete_snapshot,
            local_rollback_snapshot,
            local_list_vms,
            local_list_containers,
            local_create_vm,
            local_create_container,
            local_update_vm,
            local_delete_vm,
            local_delete_container,
            local_console_url,
            local_spice_console_url,
            local_text_console_url,
            local_run_action,
            local_run_container_action,
            engines::local_engine_status,
            engines::local_prepare_engine,
            wininstall::local_set_qemu_dir,
            companion::local_stop_lxc_vm,
            companion::local_lxc_logs,
            unified::local_unified_overview,
            unified::local_install_virtua_agent,
            unified::local_agent_focus,
            unified::local_agent_display,
            unified::local_unified_prepare,
            unified::local_unified_disable,
            unified::local_unified_refresh_apps,
            unified::local_unified_launch,
            unified::local_unified_integrate,
            unified::local_unified_install_client,
            disposable::local_list_bases,
            disposable::local_depot_bases,
            disposable::local_download_base,
            disposable::local_import_base_file,
            disposable::local_export_base,
            disposable::local_delete_base,
            disposable::local_base_from_vm,
            disposable::local_prepare_base,
            disposable::local_launch_disposable,
            disposable::local_disposable_action,
            quickcreate::local_quick_create,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|error| {
            log_line(&format!("arret fatal: {error}"));
            // On Windows this is almost always a missing WebView2 runtime.
            panic!("AuxiNux Virtua Desktop n'a pas pu demarrer: {error}");
        });
}

/// Interface errors (a page that crashed, an unhandled rejection) written to
/// `Logs/interface.log`, so they can be read after the fact: the error screen
/// alone was lost as soon as the user pressed "Recharger".
fn append_ui_log(dir: &Path, message: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("interface.log");
    if fs::metadata(&path).map(|m| m.len() > 1024 * 1024).unwrap_or(false) {
        let _ = fs::rename(&path, dir.join("interface.log.1"));
    }
    let message: String = message.chars().take(8000).collect();
    let mut file = fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|e| e.to_string())?;
    writeln!(file, "=== {} · {} {}\n{}\n", now_string(), env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"), message.trim_end())
        .map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command(async)]
fn log_ui_error(message: String) -> Result<String, String> {
    let dir = local_state_dir()?.join("Logs");
    append_ui_log(&dir, &message).map(|path| path.to_string_lossy().to_string())
}

/// Laptop screens (1366×768, 1280×800…) are smaller than the default window
/// plus the taskbar: the window opened partly off-screen with its bottom under
/// the panel. Below 1440×900 logical pixels it opens maximized instead.
fn should_maximize(logical_width: f64, logical_height: f64) -> bool {
    logical_width < 1440.0 || logical_height < 900.0
}

fn fit_to_screen(window: &tauri::WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor().max(1.0);
    let size = monitor.size();
    if should_maximize(f64::from(size.width) / scale, f64::from(size.height) / scale) {
        let _ = window.maximize();
    }
}

#[cfg(test)]
mod local_mode_tests {
    use super::*;

    #[test]
    fn every_launch_ladder_ends_without_optional_features() {
        let plans = launch_plans("amd64", "virtio");
        let first = plans.first().expect("at least one plan");
        assert_eq!(first.spice, SpiceMode::Secret);
        assert!(first.audio && first.usb_tablet);
        assert_eq!(first.gpu_model, "virtio");

        let last = plans.last().expect("at least one plan");
        assert_eq!(last.spice, SpiceMode::Off);
        assert!(!last.audio);
        assert_eq!(last.gpu_model, "std");
        // Only the first attempt is silent; every degradation is explained.
        assert!(plans.iter().skip(1).all(|plan| plan.note.is_some()));
    }

    #[test]
    #[ignore]
    fn dump_tuned_commands() {
        let out = std::env::var("VIRTUA_DUMP").expect("VIRTUA_DUMP");
        let disk = std::env::var("VIRTUA_DISK").expect("VIRTUA_DISK");
        let mut lines = vec![];
        for (guest, bus, accel, tuned) in [
            ("windows", "virtio", "kvm", true),
            ("windows", "nvme", "kvm", true),
            ("other", "virtio", "kvm", true),
            ("windows", "virtio", "whpx", true),
            ("windows", "sata", "tcg", true),
            ("windows", "virtio", "kvm", false),
        ] {
            let mut vm = sample_vm("amd64", "virtio");
            vm.guest_os = guest.into();
            vm.disk_bus = bus.into();
            vm.disk_path = disk.clone();
            vm.cpu = 4;
            let mut ports = sample_ports();
            ports.rdp_forward = Some(("127.0.0.1".into(), 6391));
            let mut plan = launch_plans("amd64", "virtio").remove(0);
            plan.accelerator = accel.into();
            plan.tuned = tuned;
            plan.spice = SpiceMode::Off;
            plan.audio = false;
            let command = build_qemu_command("qemu", &vm, &ports, &plan).unwrap();
            lines.push(serde_json::to_string(&command_args(&command)).unwrap());
        }
        // An old PC for DOS: i440FX, 486, IDE disk, NE2000, boot floppy.
        let mut dos = sample_vm("amd64", "std");
        dos.disk_path = disk.clone();
        dos.machine = "pc".into();
        dos.cpu_model = "286".into();
        dos.period_speed = true;
        dos.disk_bus = "ide".into();
        dos.network_model = "ne2k_pci".into();
        dos.floppy_path = std::env::var("VIRTUA_FLOPPY").ok();
        let mut plan = launch_plans("amd64", "std").remove(0);
        plan.accelerator = "tcg".into();
        plan.spice = SpiceMode::Off;
        plan.audio = false;
        let command = build_qemu_command("qemu", &dos, &sample_ports(), &plan).unwrap();
        lines.push(serde_json::to_string(&command_args(&command)).unwrap());
        std::fs::write(out, lines.join("\n")).unwrap();
    }

    #[test]
    fn interface_errors_are_appended_and_rotated() {
        let dir = std::env::temp_dir().join(format!("virtua-ui-log-{}", random_token()));
        let path = append_ui_log(&dir, "TypeError: x is null\n at Page").unwrap();
        append_ui_log(&dir, "second").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("TypeError: x is null") && text.contains("second"));
        fs::write(&path, vec![b'x'; 1024 * 1024 + 1]).unwrap();
        append_ui_log(&dir, "after rotation").unwrap();
        assert!(dir.join("interface.log.1").is_file());
        assert!(fs::read_to_string(&path).unwrap().contains("after rotation"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn floppies_get_a_controller_on_q35_and_usb_on_arm64() {
        let mut cmd = Command::new("qemu");
        append_floppy_args(&mut cmd, "amd64", "auto", Some("/f/dos.img"), None).unwrap();
        let args = command_args(&cmd);
        assert!(args.contains(&"if=none,id=virtua-fd0,format=raw,file=/f/dos.img".to_string()));
        assert!(args.contains(&"isa-fdc,id=virtua-fdc".to_string()));
        assert!(args.contains(&"floppy,drive=virtua-fd0,bus=virtua-fdc.0,unit=0".to_string()));
        assert!(args.contains(&"order=ac,menu=on".to_string()));
        // With an installer ISO the CD boots, the floppy is just drive A:.
        let mut with_iso = Command::new("qemu");
        append_floppy_args(&mut with_iso, "amd64", "auto", Some("/f/f6.img"), Some("/i/xp.iso")).unwrap();
        assert!(!command_args(&with_iso).iter().any(|a| a.starts_with("order=")));
        let mut arm = Command::new("qemu");
        append_floppy_args(&mut arm, "arm64", "auto", Some("/f/d.img"), None).unwrap();
        assert!(command_args(&arm).contains(&"usb-storage,drive=virtua-fd0,removable=on".to_string()));
        assert!(append_floppy_args(&mut Command::new("q"), "amd64", "auto", Some("/a,b.img"), None).is_err());
    }

    #[test]
    fn floppy_images_are_checked_by_extension_and_size() {
        let dir = std::env::temp_dir().join(format!("virtua-fd-{}", random_token()));
        fs::create_dir_all(&dir).unwrap();
        let ok = dir.join("dos.img");
        fs::write(&ok, vec![0u8; 1_474_560]).unwrap();
        assert!(validate_floppy(&ok.to_string_lossy()).is_ok());
        let big = dir.join("disk.img");
        fs::write(&big, vec![0u8; 3_000_000]).unwrap();
        assert!(validate_floppy(&big.to_string_lossy()).is_err());
        assert!(validate_floppy(&dir.join("x.iso").to_string_lossy()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_strict_disposable_writes_nothing_to_disk() {
        let mut vm = sample_vm("amd64", "virtio");
        let plan = launch_plans("amd64", "virtio").remove(0);
        assert!(!command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap()).contains(&"-snapshot".to_string()));
        vm.disposable = Some(disposable::Disposable { base_id: "b".into(), base_label: "B".into(), strict: true });
        assert!(command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap()).contains(&"-snapshot".to_string()));
        let fresh = new_local_vm("id".into(), "Jetable".into(), "arm64", 2, 4096, 60, "/d/j.qcow2".into(), "other");
        assert_eq!((fresh.state.as_str(), fresh.network.as_str(), fresh.disk_bus.as_str()), ("stopped", "user", "virtio"));
    }

    #[test]
    fn an_old_pc_gets_ide_its_own_floppy_controller_and_classic_nics() {
        let mut vm = sample_vm("amd64", "std");
        vm.machine = "pc".into();
        vm.cpu_model = "486".into();
        vm.disk_bus = normalize_disk_bus("amd64", Some("ide".into()));
        vm.network_model = normalize_network_model(Some("ne2k_pci".into()));
        vm.floppy_path = Some("/f/dos.img".into());
        let plan = launch_plans("amd64", "std").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap());
        assert!(args.iter().any(|a| a.starts_with("file=/disks/vm.qcow2,if=ide,index=0,media=disk")));
        assert!(args.contains(&"if=floppy,index=0,format=raw,file=/f/dos.img".to_string()));
        assert!(!args.iter().any(|a| a.starts_with("isa-fdc")));
        assert!(args.contains(&"ne2k_pci,netdev=net0".to_string()));
        assert!(args.contains(&"486".to_string()));
        assert_eq!(normalize_disk_bus("arm64", Some("ide".into())), "virtio");
        // Secure Boot keeps its SMM-protected store only on q35.
        vm.secure_boot = true;
        let mut ports = sample_ports();
        ports.uefi = Some(UefiFirmware { code: "/fw/code.fd".into(), vars: "/fw/vars.fd".into(), secure_boot: true, smm: true });
        assert!(build_qemu_command("qemu", &vm, &ports, &plan).is_err());
    }

    #[test]
    fn period_speed_runs_the_vintage_cpu_emulated_and_throttled() {
        let mut vm = sample_vm("amd64", "std");
        vm.machine = "pc".into();
        vm.cpu_model = "386".into();
        vm.period_speed = true;
        let mut plan = launch_plans("amd64", "std").remove(0);
        plan.accelerator = "kvm".into();
        let args = command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap());
        assert!(args.contains(&"tcg,thread=single".to_string()));
        assert!(args.contains(&"shift=7,sleep=on".to_string()));
        assert!(args.contains(&"486".to_string()));
        // Without the option, the same CPU runs at full speed on KVM.
        vm.period_speed = false;
        let fast = command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap());
        assert!(fast.contains(&"kvm".to_string()) && !fast.iter().any(|a| a.starts_with("shift=")));
    }

    #[test]
    fn small_screens_open_maximized() {
        assert!(should_maximize(1366.0, 768.0));
        assert!(should_maximize(1280.0, 800.0));
        assert!(should_maximize(1920.0, 1080.0 / 1.25 - 1.0));
        assert!(!should_maximize(1920.0, 1080.0));
        assert!(!should_maximize(2560.0, 1440.0));
    }

    #[test]
    fn every_plan_is_retried_without_tuning_before_degrading() {
        let plans = launch_plans("amd64", "virtio");
        assert!(plans[0].tuned);
        assert!(!plans[1].tuned);
        assert_eq!(plans[1].spice, plans[0].spice);
        assert_eq!(plans[1].accelerator, plans[0].accelerator);
        assert!(!plans.last().unwrap().tuned);
    }

    #[test]
    fn a_tuned_linux_kvm_launch_uses_an_iothread_and_io_uring() {
        assert_eq!(
            DiskTuning::for_host("linux", "kvm", true),
            DiskTuning { iothread: true, aio: Some("io_uring") }
        );
        assert_eq!(DiskTuning::for_host("macos", "hvf", true), DiskTuning { iothread: true, aio: None });
        assert_eq!(DiskTuning::for_host("windows", "whpx", true), DiskTuning::default());
        assert_eq!(DiskTuning::for_host("linux", "kvm", false), DiskTuning::default());

        let mut command = Command::new("qemu");
        append_disk_args(&mut command, "amd64", "/d/vm.qcow2", "virtio", &DiskTuning { iothread: true, aio: Some("io_uring") });
        let args = command_args(&command);
        assert!(args.contains(&"file=/d/vm.qcow2,if=none,id=virtua-disk0,format=qcow2,cache=writeback,discard=unmap,detect-zeroes=unmap,aio=io_uring".to_string()));
        assert!(args.contains(&"virtio-blk-pci,drive=virtua-disk0,iothread=virtua-io0".to_string()));

        let mut plain = Command::new("qemu");
        append_disk_args(&mut plain, "amd64", "/d/vm.qcow2", "virtio", &DiskTuning::default());
        assert!(command_args(&plain).iter().any(|a| a.starts_with("file=/d/vm.qcow2,if=virtio")));
    }

    #[test]
    fn windows_guests_get_one_socket_and_a_loopback_rdp_forward() {
        let mut vm = sample_vm("amd64", "virtio");
        vm.guest_os = "windows".into();
        vm.cpu = 8;
        let mut ports = sample_ports();
        ports.rdp_forward = Some(("127.0.0.1".into(), 6301));
        let plan = launch_plans("amd64", "virtio").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args.contains(&"8,sockets=1,cores=8,threads=1".to_string()));
        assert!(args.contains(&"user,id=net0,hostfwd=tcp:127.0.0.1:6301-:3389".to_string()));
        assert!(args.contains(&"virtio-rng-pci,rng=virtua-rng".to_string()));
        assert!(args.contains(&"base=localtime,driftfix=slew".to_string()));

        let untuned = launch_plans("amd64", "virtio").remove(1);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &untuned).unwrap());
        assert!(!args.iter().any(|a| a.contains("virtio-rng") || a.contains("iothread")));
    }

    #[test]
    fn the_serial_console_is_written_to_a_log_file() {
        let vm = sample_vm("amd64", "std");
        let mut ports = sample_ports();
        ports.serial_log = Some("/logs/vm-serial.log".into());
        let plan = launch_plans("amd64", "std").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args.iter().any(|a| a == "file,id=virtua-serial,path=/logs/vm-serial.log"));
        assert!(args.iter().any(|a| a == "chardev:virtua-serial"));
    }

    #[test]
    fn the_arm64_tpm_never_maps_memory_hvf_refuses() {
        assert_eq!(tpm_device_model("arm64", false, true), "tpm-tis-device,ppi=off");
        assert_eq!(tpm_device_model("arm64", true, true), "tpm-crb-device");
        assert_eq!(tpm_device_model("arm64", false, false), "tpm-tis-device");
        assert_eq!(tpm_device_model("amd64", true, true), "tpm-tis");

        let vm = sample_vm("arm64", "std");
        let mut ports = sample_ports();
        ports.tpm_socket = Some("/tmp/virtua-tpm.sock".into());
        ports.tpm_device = tpm_device_model("arm64", false, true);
        let mut plan = launch_plans("arm64", "std").remove(0);
        plan.uefi_vars = false;
        if let Ok(command) = build_qemu_command("qemu", &vm, &ports, &plan) {
            assert!(command_args(&command)
                .iter()
                .any(|a| a == "tpm-tis-device,ppi=off,tpmdev=virtua-tpm"));
        }
    }

    #[test]
    fn an_arm64_guest_always_has_a_pointer() {
        let vm = sample_vm("arm64", "std");
        let ports = sample_ports();
        for mut plan in launch_plans("arm64", "std") {
            plan.uefi_vars = false;
            let Ok(command) = build_qemu_command("qemu", &vm, &ports, &plan) else {
                return; // no ARM firmware on this test host
            };
            assert!(command_args(&command).iter().any(|a| a == "usb-tablet"), "{:?}", plan);
        }
    }

    #[test]
    fn the_tcg_fallback_keeps_the_pointer_and_secure_boot() {
        let plans = launch_plans("arm64", "std");
        let tcg = plans.iter().find(|plan| plan.accelerator == "tcg").expect("tcg plan");
        assert!(tcg.usb_tablet);
        assert!(tcg.uefi_vars, "Secure Boot needs the UEFI variable store");
    }

    #[test]
    fn audio_always_carries_its_hda_controller() {
        let vm = sample_vm("amd64", "virtio");
        let ports = sample_ports();
        let plan = launch_plans("amd64", "virtio").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        let hda = args
            .iter()
            .position(|a| a == "intel-hda")
            .expect("controller");
        let codec = args
            .iter()
            .position(|a| a.starts_with("hda-duplex"))
            .expect("codec");
        assert!(hda < codec, "the codec needs its bus declared first");
    }

    #[test]
    fn launch_port_ranges_never_overlap() {
        // vnc, spice, qmp, qga, Agent Virtua, RDP forward (see prepare_launch_ports).
        let ranges = [(5901, 5999), (5701, 5799), (6001, 6099), (6201, 6299), (6401, 6499), (6301, 6399)];
        for (i, a) in ranges.iter().enumerate() {
            for b in &ranges[i + 1..] {
                assert!(a.1 < b.0 || b.1 < a.0, "{a:?} overlaps {b:?}");
            }
        }
        let source = include_str!("lib.rs");
        assert!(source.contains("find_free_port_excluding(6401, 6499, &reserved(|vm| vm.agent_port))"));
        assert!(source.contains("find_free_port_excluding(6301, 6399, &reserved(|vm| vm.rdp_port))"));
    }

    #[test]
    fn guest_agent_clients_take_turns_on_its_port() {
        let first = qga_lock(6299, Duration::from_millis(10)).expect("free lock");
        // Held: a probe gives up after its short wait.
        assert!(qga_lock(6299, Duration::from_millis(50)).is_none());
        // Another port is independent.
        assert!(qga_lock(6298, Duration::from_millis(10)).is_some());
        let waiter = std::thread::spawn(|| qga_lock(6299, Duration::from_secs(2)).is_some());
        std::thread::sleep(Duration::from_millis(100));
        drop(first);
        assert!(waiter.join().unwrap(), "a waiting client gets the port once it is free");
    }

    #[test]
    fn without_spice_the_sound_goes_to_this_computer() {
        let mut ports = sample_ports();
        ports.uefi = Some(UefiFirmware {
            code: "/fw/aarch64-code.fd".into(),
            vars: "/disks/vm-vars.fd".into(),
            secure_boot: false,
            smm: false,
        });
        let plans = launch_plans("arm64", "virtio");
        let host = plans.iter().find(|p| p.spice == SpiceMode::Off && p.host_audio).expect("a SPICE-less plan with sound");
        // Tried before the plan that gives sound up.
        let silent = plans.iter().position(|p| p.spice == SpiceMode::Off && !p.host_audio && !p.audio).unwrap();
        assert!(plans.iter().position(|p| p == host).unwrap() < silent);
        let arm = command_args(&build_qemu_command("qemu", &sample_vm("arm64", "virtio"), &ports, host).unwrap());
        assert!(arm.iter().any(|a| a == &format!("{},id=virtua-audio", host_audio_backend())));
        assert!(arm.iter().any(|a| a == "usb-audio,audiodev=virtua-audio"));
        assert!(!arm.iter().any(|a| a == "intel-hda"));
        assert!(!arm.iter().any(|a| a == "-spice"));
        let x86_plan = launch_plans("amd64", "virtio").into_iter().find(|p| p.spice == SpiceMode::Off && p.host_audio).unwrap();
        let x86 = command_args(&build_qemu_command("qemu", &sample_vm("amd64", "virtio"), &ports, &x86_plan).unwrap());
        assert!(x86.iter().any(|a| a == "hda-duplex,audiodev=virtua-audio"));
    }

    #[test]
    fn a_spice_less_plan_emits_no_spice_option() {
        let vm = sample_vm("amd64", "virtio");
        let ports = sample_ports();
        let plan = LaunchPlan {
            accelerator: "tcg".into(),
            spice: SpiceMode::Off,
            audio: false,
            host_audio: false,
            usb_tablet: false,
            gpu_model: "std".into(),
            uefi_vars: false,
            tuned: false,
            note: None,
        };
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(!args.iter().any(|a| a == "-spice"));
        assert!(!args.iter().any(|a| a == "-audiodev"));
        // The guest agent and the VNC console stay available in every plan.
        assert!(args.iter().any(|a| a.contains("org.qemu.guest_agent.0")));
        assert!(args.iter().any(|a| a == "-vnc"));
    }

    #[test]
    fn the_spice_password_never_leaks_on_the_command_line_by_default() {
        let vm = sample_vm("amd64", "virtio");
        let ports = sample_ports();
        let plan = launch_plans("amd64", "virtio").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args
            .iter()
            .any(|a| a.contains("password-secret=virtua-spice-secret")));
    }

    #[test]
    fn an_iso_boot_falls_back_to_the_disk() {
        let mut vm = sample_vm("amd64", "virtio");
        vm.iso_path = Some("/tmp/installer.iso".into());
        let plan = launch_plans("amd64", "virtio").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &sample_ports(), &plan).unwrap());
        assert!(args.iter().any(|a| a == "order=dc,menu=on"));
    }

    #[test]
    fn arm64_disks_are_virtio_or_nvme() {
        assert_eq!(normalize_disk_bus("arm64", Some("sata".into())), "virtio");
        assert_eq!(normalize_disk_bus("arm64", Some("nvme".into())), "nvme");
        assert_eq!(normalize_disk_bus("amd64", Some("sata".into())), "sata");
        assert_eq!(normalize_disk_bus("amd64", None), "virtio");
    }

    #[test]
    fn installers_get_a_bus_their_drivers_know() {
        assert_eq!(
            default_disk_bus_for_new_vm("amd64", Some("/iso/debian.iso"), "other"),
            "sata"
        );
        assert_eq!(default_disk_bus_for_new_vm("amd64", None, "other"), "virtio");
        assert_eq!(
            default_disk_bus_for_new_vm("arm64", Some("/iso/debian.iso"), "other"),
            "virtio"
        );
        assert_eq!(
            default_disk_bus_for_new_vm("arm64", Some("/iso/Win11_ARM64.iso"), "windows"),
            "nvme"
        );
    }

    #[test]
    fn windows_installers_are_recognised_but_not_the_driver_disc() {
        assert_eq!(guess_guest_os(Some("/iso/Win11_24H2_English_Arm64.iso")), "windows");
        assert_eq!(guess_guest_os(Some("/iso/windows-11-arm64.iso")), "windows");
        assert_eq!(
            guess_guest_os(Some("/iso/26100.1742.240906-0331.ge_release_svc_refresh_CLIENTCONSUMER_RET_A64FRE_en-us.iso")),
            "windows"
        );
        assert_eq!(guess_guest_os(Some("/iso/virtio-win.iso")), "other");
        assert_eq!(guess_guest_os(Some("/iso/debian-13-arm64-netinst.iso")), "other");
        assert_eq!(guess_guest_os(None), "other");
    }

    #[test]
    fn a_sata_disk_declares_its_controller() {
        let mut cmd = Command::new("qemu");
        append_disk_args(&mut cmd, "amd64", "/disks/vm.qcow2", "sata", &DiskTuning::default());
        let args = command_args(&cmd);
        assert!(args.iter().any(|a| a.starts_with("ich9-ahci")));
        assert!(args.iter().any(|a| a.contains("bus=virtua-ahci.0")));
    }

    #[test]
    fn an_nvme_disk_carries_a_serial() {
        let mut cmd = Command::new("qemu");
        append_disk_args(&mut cmd, "arm64", "/disks/vm.qcow2", "nvme", &DiskTuning::default());
        let args = command_args(&cmd);
        assert!(args
            .iter()
            .any(|a| a.starts_with("nvme,drive=virtua-disk0,serial=")));
    }

    #[test]
    fn arm64_cdroms_are_usb_and_the_installer_boots_first() {
        let mut cmd = Command::new("qemu");
        append_cdrom_args(
            &mut cmd,
            "arm64",
            Some("/iso/Win11_Arm64.iso"),
            Some("/iso/virtio-win.iso"),
        )
        .unwrap();
        let args = command_args(&cmd);
        assert!(!args.iter().any(|a| a == "-cdrom"));
        assert!(args
            .iter()
            .any(|a| a == "usb-storage,drive=virtua-cd0,removable=on,bootindex=0"));
        assert!(args
            .iter()
            .any(|a| a == "usb-storage,drive=virtua-cd1,removable=on"));
        assert!(args.iter().any(|a| a.contains("virtio-win.iso") && a.contains("media=cdrom")));
    }

    #[test]
    fn x86_takes_a_second_cdrom_for_drivers() {
        let mut cmd = Command::new("qemu");
        append_cdrom_args(&mut cmd, "amd64", Some("/iso/win.iso"), Some("/iso/virtio-win.iso")).unwrap();
        let args = command_args(&cmd);
        assert!(args.iter().any(|a| a == "-cdrom"));
        assert!(args.iter().any(|a| a.contains("index=3") && a.contains("virtio-win.iso")));
    }

    #[test]
    fn a_driver_iso_with_a_comma_is_refused() {
        let mut cmd = Command::new("qemu");
        assert!(append_cdrom_args(&mut cmd, "amd64", None, Some("/iso/a,b.iso")).is_err());
    }

    #[test]
    fn windows_on_arm_gets_a_pci_network_card() {
        let mut windows = Command::new("qemu");
        append_network_args(&mut windows, "arm64", "user", "virtio", "windows", None);
        assert!(command_args(&windows).iter().any(|a| a == "virtio-net-pci,netdev=net0"));
        let mut linux = Command::new("qemu");
        append_network_args(&mut linux, "arm64", "user", "virtio", "other", None);
        assert!(command_args(&linux).iter().any(|a| a == "virtio-net-device,netdev=net0"));
    }

    #[test]
    fn a_tpm_socket_adds_the_emulated_tpm() {
        let vm = sample_vm("amd64", "virtio");
        let mut ports = sample_ports();
        ports.tpm_socket = Some("/tmp/virtua-tpm-test.sock".into());
        let plan = launch_plans("amd64", "virtio").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args.iter().any(|a| a == "emulator,id=virtua-tpm,chardev=virtua-tpm-chr"));
        assert!(args.iter().any(|a| a == "tpm-tis,tpmdev=virtua-tpm"));
    }

    #[test]
    fn an_x86_secure_boot_vm_gets_smm_protected_ovmf() {
        let vm = sample_vm("amd64", "std");
        let mut ports = sample_ports();
        ports.uefi = Some(UefiFirmware {
            code: "/fw/x86_64-code.secboot.fd".into(),
            vars: "/disks/vm.secboot-vars.fd".into(),
            secure_boot: true,
            smm: true,
        });
        // Even the most degraded plan keeps UEFI: a UEFI install cannot boot from SeaBIOS.
        let plan = launch_plans("amd64", "std").pop().unwrap();
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args.iter().any(|a| a == "smm=on"));
        assert!(args.iter().any(|a| a == "driver=cfi.pflash01,property=secure,value=on"));
        assert!(args.iter().any(|a| a.contains("unit=0,readonly=on,file=/fw/x86_64-code.secboot.fd")));
        assert!(args.iter().any(|a| a.contains("unit=1,file=/disks/vm.secboot-vars.fd")));
    }

    #[test]
    fn an_arm64_vm_with_bundled_firmware_boots_from_pflash() {
        let vm = sample_vm("arm64", "std");
        let mut ports = sample_ports();
        ports.uefi = Some(UefiFirmware {
            code: "/fw/aarch64-code.secboot.fd".into(),
            vars: "/disks/vm.secboot-vars.fd".into(),
            secure_boot: true,
            smm: false,
        });
        let plan = launch_plans("arm64", "std").remove(0);
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap());
        assert!(args.iter().any(|a| a.contains("file=/fw/aarch64-code.secboot.fd")));
        assert!(!args.iter().any(|a| a == "-bios"));
        assert!(!args.iter().any(|a| a == "smm=on"));
    }

    #[test]
    fn the_windows_answer_file_lifts_the_hardware_checks() {
        let xml = windows_unattend_xml("arm64");
        for key in ["BypassTPMCheck", "BypassSecureBootCheck", "BypassRAMCheck", "BypassNRO"] {
            assert!(xml.contains(key), "{key} missing");
        }
        assert!(xml.contains(r#"processorArchitecture="arm64""#));
        assert!(!xml.contains(r#"processorArchitecture="amd64""#));
        assert!(windows_unattend_xml("amd64").contains(r#"processorArchitecture="amd64""#));
    }

    #[test]
    fn the_answer_file_is_served_as_a_removable_fat_disk() {
        let vm = sample_vm("arm64", "std");
        let mut ports = sample_ports();
        ports.unattend_dir = Some("/tmp/virtua-unattend".into());
        let mut plan = launch_plans("arm64", "std").remove(0);
        plan.uefi_vars = false;
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &plan).unwrap_or_else(|_| {
            // No ARM firmware on the test host: check the x86 wiring instead.
            build_qemu_command("qemu", &sample_vm("amd64", "std"), &ports, &launch_plans("amd64", "std").remove(0)).unwrap()
        }));
        assert!(args.iter().any(|a| a.contains("file=fat:") && a.ends_with("/tmp/virtua-unattend") && a.contains("readonly=on")));
    }

    #[test]
    fn the_x86_answer_file_is_a_floppy_never_a_setup_disk() {
        let mut ports = sample_ports();
        ports.unattend_dir = Some("/tmp/virtua-unattend".into());
        let vm = sample_vm("amd64", "std");
        let args = command_args(&build_qemu_command("qemu", &vm, &ports, &launch_plans("amd64", "std").remove(0)).unwrap());
        assert!(args.iter().any(|a| a.contains("readonly=on,file=fat:floppy:/tmp/virtua-unattend")));
        assert!(args.iter().any(|a| a == "floppy,drive=virtua-unattend,bus=virtua-unattend-fdc.0,unit=0"));
        // No USB disk: Windows Setup counted it as Disk 0.
        assert!(!args.iter().any(|a| a.contains("usb-storage") && a.contains("virtua-unattend")));
        // The rest of the command is still built after it.
        assert!(args.iter().any(|a| a.contains("org.qemu.guest_agent.0")));

        // A VM that already uses drive A: keeps the USB stick.
        let mut with_floppy = sample_vm("amd64", "std");
        with_floppy.floppy_path = Some("/f/dos.img".into());
        let args = command_args(&build_qemu_command("qemu", &with_floppy, &ports, &launch_plans("amd64", "std").remove(0)).unwrap_or_else(|e| panic!("{e}")));
        assert!(args.iter().any(|a| a.starts_with("usb-storage") && a.contains("drive=virtua-unattend")));
    }

    #[test]
    fn a_qemu_refusal_is_summarised_by_its_error_line() {
        let output = "warning: something minor\nqemu-system-aarch64: -accel hvf: Error: ret = HV_UNSUPPORTED\n";
        assert_eq!(
            qemu_error_summary(output),
            "qemu-system-aarch64: -accel hvf: Error: ret = HV_UNSUPPORTED"
        );
        assert_eq!(qemu_error_summary("exit status: 1"), "exit status: 1");
    }

    #[test]
    fn the_logged_command_line_masks_the_spice_password() {
        let vm = sample_vm("amd64", "virtio");
        let ports = sample_ports();
        let plan = launch_plans("amd64", "virtio").remove(0);
        let command = build_qemu_command("qemu", &vm, &ports, &plan).unwrap();
        let logged = loggable_command(&command, &ports.spice_password);
        assert!(!logged.contains(&ports.spice_password));
        // Not even masked: the password is read from a file.
        assert!(!command_args(&command).iter().any(|a| a.contains("secret") && a.contains("data=")));
        assert!(command_args(&command).iter().any(|a| a.starts_with("secret,") && a.contains(",file=")));
    }

    #[test]
    fn each_attempt_reads_only_its_own_output() {
        let dir = env::temp_dir().join(format!("virtua-log-{}", random_token()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vm-qemu.log");
        fs::write(&path, "first attempt failed\n").unwrap();
        let offset = fs::metadata(&path).unwrap().len();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "second attempt failed").unwrap();
        assert_eq!(read_log_from(&path, offset).unwrap(), "second attempt failed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn arm64_ladder_can_drop_the_uefi_variable_store() {
        let plans = launch_plans("arm64", "virtio");
        assert!(plans[0].uefi_vars);
        assert!(plans.iter().any(|plan| !plan.uefi_vars && plan.note.is_some()));
        assert!(launch_plans("amd64", "virtio").iter().all(|plan| !plan.uefi_vars));
    }

    #[test]
    fn templates_round_trip_without_the_system_tar() {
        let root = env::temp_dir().join(format!("virtua-tar-{}", random_token()));
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("vm-1.qcow2"), b"not-really-a-disk").unwrap();
        let archive = root.join("template.tar.gz");
        create_template_archive(&archive, "[CONFIG]\nDISK=disk.qcow2\n", &work.join("vm-1.qcow2"), "disk.qcow2").unwrap();

        let out = root.join("out");
        fs::create_dir_all(&out).unwrap();
        extract_tar_gz(&archive, &out).unwrap();
        assert_eq!(
            fs::read(out.join("disk.qcow2")).unwrap(),
            b"not-really-a-disk"
        );
        assert_eq!(read_template_config(&out.join("config.virtua")).unwrap()["DISK"], "disk.qcow2");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_terminal_never_types_its_size_into_the_shell() {
        assert_eq!(typed_text(r#"{"type":"input","data":"ls\r"}"#).as_deref(), Some("ls\r"));
        assert_eq!(typed_text(r#"{"type":"resize","cols":80,"rows":24}"#), None);
        // Raw text, JSON or not, is what was typed.
        assert_eq!(typed_text("ls").as_deref(), Some("ls"));
        assert_eq!(typed_text("{}").as_deref(), Some("{}"));
    }

    #[test]
    fn shell_output_keeps_accents_cut_between_two_reads() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let text = runtime.block_on(async {
            let (mut write, read) = tokio::io::duplex(64);
            let (tx, mut rx) = tokio::sync::mpsc::channel(4);
            tokio::spawn(forward_output(read, tx));
            let bytes = "été ─".as_bytes();
            for byte in bytes {
                write.write_all(&[*byte]).await.unwrap();
                tokio::task::yield_now().await;
            }
            drop(write);
            let mut text = String::new();
            while let Some(part) = rx.recv().await {
                text += &part;
            }
            text
        });
        assert_eq!(text, "été ─");
    }

    #[test]
    fn a_guest_that_does_not_answer_never_holds_the_inventory() {
        let port = 1; // Never a guest agent's.
        let started = std::time::Instant::now();
        let slow = || {
            std::thread::sleep(Duration::from_millis(300));
            Some((true, Some("10.0.2.15".to_string())))
        };
        assert_eq!(guest_probe(port, slow), None);
        assert_eq!(guest_probe(port, slow), None);
        assert!(started.elapsed() < Duration::from_millis(200));
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(guest_probe(port, || None), Some((true, Some("10.0.2.15".into()))));
        guest_probes().remove(&port);
    }

    #[test]
    fn the_container_list_is_served_from_memory_until_an_action() {
        static CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        fn slow() -> Vec<LocalContainerResource> {
            CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(150));
            vec![]
        }
        // A Docker that does not answer does not hold the VMs back.
        let started = std::time::Instant::now();
        cached_containers(Duration::from_millis(20), slow);
        assert!(started.elapsed() < Duration::from_millis(140));
        cached_containers(Duration::from_secs(2), slow);
        for _ in 0..20 {
            cached_containers(Duration::from_secs(2), slow);
        }
        assert_eq!(CALLS.load(std::sync::atomic::Ordering::SeqCst), 1);
        containers_changed();
        cached_containers(Duration::from_secs(2), slow);
        assert_eq!(CALLS.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[cfg(unix)]
    #[test]
    fn the_webkit_workaround_is_for_nvidia_screens_only() {
        let drm = env::temp_dir().join(format!("virtua-drm-{}", random_token()));
        let card = |name: &str, driver: &str, primary: &str| {
            let device = drm.join(name).join("device");
            fs::create_dir_all(&device).unwrap();
            fs::write(device.join("boot_vga"), primary).unwrap();
            let _ = fs::remove_file(device.join("driver"));
            std::os::unix::fs::symlink(format!("/sys/bus/pci/drivers/{driver}"), device.join("driver")).unwrap();
        };
        assert!(!nvidia_draws_the_screen(&drm));
        card("card1", "nvidia", "1\n");
        assert!(nvidia_draws_the_screen(&drm));
        // Hybrid laptop: the panel is on the Intel chip.
        card("card0", "i915", "1\n");
        card("card1", "nvidia", "0\n");
        assert!(!nvidia_draws_the_screen(&drm));
        card("card0", "nouveau", "1\n");
        assert!(!nvidia_draws_the_screen(&drm));
        let _ = fs::remove_dir_all(&drm);
    }

    #[test]
    fn a_template_disk_has_the_size_the_guest_sees() {
        let path = env::temp_dir().join(format!("virtua-size-{}.qcow2", random_token()));
        let mut header = qcow2_header(3, 0, 0);
        header[24..32].copy_from_slice(&(60_u64 << 30).to_be_bytes());
        fs::write(&path, header).unwrap();
        assert_eq!(qcow2_virtual_gib(&path), Some(60));
        fs::write(&path, b"raw").unwrap();
        assert_eq!(qcow2_virtual_gib(&path), None);
        let _ = fs::remove_file(&path);
    }

    fn qcow2_header(version: u32, backing_offset: u64, incompatible: u64) -> Vec<u8> {
        let mut header = b"QFI\xfb".to_vec();
        header.extend(version.to_be_bytes());
        header.extend(backing_offset.to_be_bytes());
        header.extend(0_u32.to_be_bytes());
        header.resize(72, 0);
        header.extend(incompatible.to_be_bytes());
        header.resize(104, 0);
        header
    }

    #[test]
    fn template_disks_with_external_files_are_refused() {
        assert!(qcow2_header_is_standalone(&qcow2_header(3, 0, 0)).is_ok());
        assert!(qcow2_header_is_standalone(&qcow2_header(2, 0, 0)[..72]).is_ok());
        assert!(qcow2_header_is_standalone(&qcow2_header(3, 0x1000, 0)).is_err());
        assert!(qcow2_header_is_standalone(&qcow2_header(3, 0, 1 << 2)).is_err());
        assert!(qcow2_header_is_standalone(b"not-really-a-disk").is_err());
        let ok = serde_json::json!({ "format": "qcow2", "virtual-size": 1 });
        assert!(qemu_img_info_is_standalone(&ok).is_ok());
        let backing = serde_json::json!({ "format": "qcow2", "backing-filename": "/etc/shadow" });
        assert!(qemu_img_info_is_standalone(&backing).is_err());
        let data = serde_json::json!({ "format": "qcow2", "format-specific": { "type": "qcow2", "data": { "data-file": "/dev/sda" } } });
        assert!(qemu_img_info_is_standalone(&data).is_err());
        assert!(qemu_img_info_is_standalone(&serde_json::json!({ "format": "raw" })).is_err());
    }

    #[test]
    fn a_template_disk_path_stays_in_the_template() {
        for disk in ["/home/me/.ssh/id_ed25519", "../x.qcow2", "a/../../x.qcow2"] {
            assert!(!tar_entry_is_safe(Path::new(disk)), "{disk}");
        }
        assert!(tar_entry_is_safe(Path::new("disk.qcow2")));
    }

    #[test]
    fn a_traversing_archive_entry_is_refused() {
        assert!(!tar_entry_is_safe(Path::new("../escaped.txt")));
        assert!(!tar_entry_is_safe(Path::new("nested/../../escaped.txt")));
        assert!(!tar_entry_is_safe(Path::new("/etc/passwd")));
        assert!(tar_entry_is_safe(Path::new("config.virtua")));
        assert!(tar_entry_is_safe(Path::new("./disks/disk.qcow2")));
    }

    #[test]
    fn an_interrupted_write_never_truncates_the_inventory() {
        let dir = env::temp_dir().join(format!("virtua-json-{}", random_token()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        write_json_atomic(&path, "[1]").unwrap();
        write_json_atomic(&path, "[1,2]").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "[1,2]");
        assert!(!path.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_file_names_stay_inside_the_download_directory() {
        // A hostile listing entry is reduced to its final component.
        assert_eq!(safe_download_name("../../etc/passwd").unwrap(), "passwd");
        assert!(safe_download_name("..").is_err());
        assert!(safe_download_name("   ").is_err());
        assert_eq!(safe_download_name(" debian.iso ").unwrap(), "debian.iso");
    }

    pub(crate) fn sample_vm(architecture: &str, gpu_model: &str) -> LocalVm {
        LocalVm {
            id: "local-vm-1".into(),
            name: "Test".into(),
            architecture: architecture.into(),
            cpu: 2,
            memory_mib: 2048,
            disk_gib: 20,
            disk_path: "/disks/vm.qcow2".into(),
            iso_path: None,
            driver_iso_path: None,
            guest_os: "other".into(),
            windows_setup_bypass: true,
            network: "user".into(),
            network_model: "virtio".into(),
            gpu_model: gpu_model.into(),
            disk_bus: "virtio".into(),
            tpm2: false,
            secure_boot: false,
            state: "stopped".into(),
            pid: None,
            vnc_port: None,
            spice_port: None,
            spice_password: None,
            qmp_port: None,
            qga_port: None,
            agent_port: None,
            virtua_agent: None,
            guest_ip: None,
            guest_agent_running: false,
            qga_last_probe_at: None,
            cpu_usage: None,
            memory_usage: None,
            uptime_seconds: None,
            startup_notes: None,
        rdp_port: None,
        unified: false,
        unified_user: None,
        autoinstall: None,
        disposable: None,
        floppy_path: None,
        machine: default_auto(),
        cpu_model: default_auto(),
        period_speed: false,
            created_at: "0".into(),
            updated_at: "0".into(),
        }
    }

    fn sample_ports() -> LaunchPorts {
        LaunchPorts {
            vnc_display: 1,
            spice_port: 5701,
            spice_password: "secret".into(),
            qmp_port: 6001,
            qga_port: 6201,
            agent_port: 6401,
            uefi: None,
            tpm_socket: None,
            tpm_device: tpm_device_model("amd64", false, true),
            unattend_dir: None,
            serial_log: None,
            rdp_forward: None,
        }
    }

    fn command_args(command: &Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().to_string())
            .collect()
    }
}

/// The life of a VM with a real QEMU, in a data directory of its own:
/// `XDG_DATA_HOME=<empty dir> cargo test --lib live_vm -- --ignored --nocapture`
/// (Linux; QEMU in the PATH; KVM is not needed).
#[cfg(all(test, target_os = "linux"))]
mod live_vm {
    use super::*;

    fn vm(id: &str) -> LocalVm {
        let _guard = inventory_guard();
        read_local_vms().unwrap().into_iter().find(|vm| vm.id == id).unwrap()
    }

    fn act(id: &str, action: &str) -> Result<LocalVm, String> {
        let _guard = inventory_guard();
        run_vm_action(id, action)
    }

    #[test]
    #[ignore]
    fn live_vm_lifecycle() {
        let home = env::var("XDG_DATA_HOME").expect("XDG_DATA_HOME: an empty directory");
        assert!(fs::read_dir(&home).map(|mut d| d.next().is_none()).unwrap_or(true), "{home} is not empty");
        let payload: LocalCreateVmPayload = serde_json::from_value(serde_json::json!({
            "name": "Essai", "architecture": "amd64", "cpu": 1, "memoryMib": 256, "diskGib": 3, "network": "user"
        })).unwrap();
        let id = { let _guard = inventory_guard(); local_create_vm_blocking(payload).unwrap().id };

        let started = act(&id, "start").unwrap();
        let pid = started.pid.unwrap();
        println!("started: pid {pid}, notes {:?}", started.startup_notes);
        assert!(vm_process_alive(&started));
        for round in 0..4 {
            let at = std::time::Instant::now();
            let seen = vm(&id);
            println!("inventory read {round}: {:?}, cpu {:?}", at.elapsed(), seen.cpu_usage);
            assert!(at.elapsed() < Duration::from_millis(150));
            assert_eq!(seen.state, "running");
            std::thread::sleep(Duration::from_millis(400));
        }
        let snapshot = |name: &str| local_create_snapshot_blocking(serde_json::from_value(serde_json::json!({ "vmId": id, "name": name })).unwrap());
        assert!(snapshot("trop-tot").is_err());

        // SeaBIOS ignores the power button: forced after the wait, and the
        // inventory answers all along.
        let restart = { let id = id.clone(); std::thread::spawn(move || restart_local_vm(&id)) };
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(vm(&id).pid, Some(pid));
        assert!(act(&id, "stop").unwrap_err().contains("redémarrage"));
        let again = restart.join().unwrap().unwrap();
        assert_ne!(again.pid, Some(pid));
        assert!(!Path::new(&format!("/proc/{pid}")).exists(), "the first QEMU is still there, or a zombie");

        let pid = again.pid.unwrap();
        assert_eq!(act(&id, "stop").unwrap().state, "stopped");
        assert!(!Path::new(&format!("/proc/{pid}")).exists());

        // Snapshot, change, roll back.
        let disk = PathBuf::from(vm(&id).disk_path);
        let before = fs::read(&disk).unwrap();
        let taken = snapshot("avant").unwrap();
        fs::write(&disk, b"broken").unwrap();
        {
            let _claim = busy::claim(&id, "Essai", "instantané").unwrap();
            assert!(act(&id, "start").unwrap_err().contains("instantané"));
        }
        // Its drive is unplugged for a moment: not forgotten.
        let away = PathBuf::from(&taken.path).with_extension("away");
        fs::rename(&taken.path, &away).unwrap();
        let second = snapshot("autre").unwrap();
        fs::rename(&away, &taken.path).unwrap();
        assert_eq!(read_local_snapshots().unwrap().len(), 2);
        local_rollback_snapshot_blocking(serde_json::from_value(serde_json::json!({ "vmId": id, "snapshotId": taken.id })).unwrap()).unwrap();
        assert_eq!(fs::read(&disk).unwrap(), before);
        local_delete_snapshot_blocking(serde_json::from_value(serde_json::json!({ "vmId": id, "snapshotId": second.id })).unwrap()).unwrap();

        // Template out and in.
        let template = local_export_vm_template_blocking(serde_json::from_value(serde_json::json!({ "vmId": id, "templateName": "modele" })).unwrap()).unwrap();
        let copy = import_template_archive(Path::new(&template.path), "amd64".into()).unwrap();
        assert_eq!(copy.disk_gib, 3);
        assert!(copy.name.starts_with("Essai-"));
        assert_eq!(fs::read(&copy.disk_path).unwrap(), before);

        // Deleted while it runs: QEMU ends first.
        let pid = act(&copy.id, "start").unwrap().pid.unwrap();
        { let _guard = inventory_guard(); local_delete_vm_blocking(copy.id.clone(), true).unwrap(); }
        assert!(!Path::new(&format!("/proc/{pid}")).exists());
        assert!(!Path::new(&copy.disk_path).exists());
        let left: Vec<String> = fs::read_dir(disk.parent().unwrap()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.contains("partial")).collect();
        assert!(left.is_empty(), "{left:?}");
    }
}

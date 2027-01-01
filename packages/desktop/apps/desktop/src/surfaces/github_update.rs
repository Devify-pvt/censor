//! Censor desktop self-update from GitHub Releases (`Devify-pvt/Censor-Desktop-Releases`).
//!
//! Every update control (Settings › Updates, the app menu, the palette, auto-check on start and
//! every 10 minutes, and install-on-quit) asks GitHub for the newest published release, compares
//! its tag with the running build, and on Windows downloads that release's `.Setup.exe` asset and
//! launches it with `--silent`. The setup closes running copies, swaps the install atomically,
//! and registers the shortcut/URL scheme.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use opencode_plugin_runtime::bindings::TypedCompleter;
use opencode_plugin_spec::{UpdaterPhase, UpdaterState};
use rune::Tx;

use super::updater::{UpdateButton, msg};
use crate::App;
use crate::status_toast::{self, DesktopToastAction, Entry, ToastButton};

const RELEASES_API: &str =
    "https://api.github.com/repos/Devify-pvt/Censor-Desktop-Releases/releases/latest";
const AUTO_CHECK_INTERVAL_MS: u64 = 10 * 60 * 1000;
static BUSY: AtomicBool = AtomicBool::new(false);
static AUTO_ENABLED: AtomicBool = AtomicBool::new(true);
static INSTALL_ON_QUIT: AtomicBool = AtomicBool::new(false);
static AUTO_BUSY: AtomicBool = AtomicBool::new(false);
static LAST_AUTO_CHECK_MS: AtomicU64 = AtomicU64::new(0);
static PENDING: std::sync::Mutex<Option<Release>> = std::sync::Mutex::new(None);
static PREPARED: std::sync::Mutex<Option<(String, PathBuf)>> = std::sync::Mutex::new(None);

#[derive(Clone, Debug)]
struct Release {
    version: String,
    asset: String,
    url: String,
    size: u64,
}

fn agent(timeout: Duration) -> ureq::Agent {
    net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build(),
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_version(raw: &str) -> Option<String> {
    let mut parts = Vec::new();
    for seg in raw.trim().trim_start_matches('v').split(['.', '-']) {
        let digits: String = seg.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            break;
        }
        parts.push(digits);
        if parts.len() == 3 {
            break;
        }
    }
    (parts.len() >= 2).then(|| parts.join("."))
}

fn is_newer(offered: &str, current: &str) -> bool {
    let nums = |s: &str| s.split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let offered = nums(offered);
    let current = nums(current);
    for i in 0..offered.len().max(current.len()) {
        let a = offered.get(i).copied().unwrap_or(0);
        let b = current.get(i).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    false
}

fn fetch_latest() -> Result<Release, String> {
    let mut response = agent(Duration::from_secs(25))
        .get(RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Censor-Desktop")
        .call()
        .map_err(|e| format!("Could not reach GitHub releases: {e}"))?;
    let status = response.status().as_u16();
    let body = net_trust::read_body_string_limited(response.body_mut(), net_trust::DEFAULT_BODY_LIMIT)
        .map_err(|e| format!("Could not read GitHub release: {e}"))?;
    if !(200..300).contains(&status) {
        return Err(format!("GitHub releases returned HTTP {status}"));
    }
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "Invalid GitHub release JSON".to_owned())?;
    if json.get("draft").and_then(|v| v.as_bool()).unwrap_or(false)
        || json.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false)
    {
        return Err("The latest GitHub release is a draft or prerelease.".to_owned());
    }
    let tag = json.get("tag_name").and_then(|v| v.as_str()).unwrap_or_default();
    let version = parse_version(tag).ok_or("GitHub release has no version tag")?;
    let assets = json.get("assets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let pick = |suffix: &str| {
        assets.iter().find(|a| {
            a.get("name").and_then(|v| v.as_str()).is_some_and(|n| {
                let lower = n.to_ascii_lowercase();
                lower.ends_with(suffix)
                    && a.get("browser_download_url").and_then(|v| v.as_str()).is_some()
            })
        })
    };
    let asset = pick(".setup.exe").or_else(|| pick(".exe"))
        .ok_or("The latest GitHub release has no Windows installer (.exe)")?;
    Ok(Release {
        version,
        asset: asset["name"].as_str().unwrap_or_default().to_owned(),
        url: asset["browser_download_url"].as_str().unwrap_or_default().to_owned(),
        size: asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

#[cfg(windows)]
fn prepare_download(release: &Release) -> Result<PathBuf, String> {
    use std::io::Write;

    let name = std::path::Path::new(&release.asset)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| n.to_ascii_lowercase().ends_with(".exe"))
        .unwrap_or("Censor.Setup.exe");
    let dir = std::env::temp_dir().join("opencode").join("github-update");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create update folder: {e}"))?;
    let partial = dir.join(format!("{name}.part"));
    let target = dir.join(name);
    if let Ok(meta) = std::fs::metadata(&target)
        && (release.size == 0 || meta.len() == release.size)
    {
        if let Ok(mut prepared) = PREPARED.lock() {
            *prepared = Some((release.version.clone(), target.clone()));
        }
        return Ok(target);
    }

    let mut response = agent(Duration::from_secs(600))
        .get(&release.url)
        .header("Accept", "application/octet-stream")
        .header("User-Agent", "Censor-Desktop")
        .call()
        .map_err(|e| format!("Could not download installer: {e}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("Installer download failed with HTTP {status}"));
    }
    let mut out = std::fs::File::create(&partial)
        .map_err(|e| format!("Could not write installer: {e}"))?;
    let mut reader = response.body_mut().with_config().limit(u64::MAX).reader();
    let written = std::io::copy(&mut reader, &mut out)
        .map_err(|e| format!("Installer download interrupted: {e}"))?;
    out.flush().map_err(|e| format!("Could not flush installer: {e}"))?;
    drop(out);
    if release.size > 0 && written != release.size {
        return Err(format!(
            "Installer size mismatch ({written} / {} bytes)",
            release.size
        ));
    }
    std::fs::rename(&partial, &target).map_err(|e| format!("Could not finish installer: {e}"))?;
    if let Ok(mut prepared) = PREPARED.lock() {
        *prepared = Some((release.version.clone(), target.clone()));
    }
    Ok(target)
}

#[cfg(not(windows))]
fn prepare_download(_release: &Release) -> Result<PathBuf, String> {
    Err("Automatic setup install is only supported on Windows.".to_owned())
}

fn spawn_setup(path: &PathBuf) -> Result<(), String> {
    std::process::Command::new(path)
        .arg("--silent")
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not start installer: {e}"))
}

fn download_and_install(release: &Release) -> Result<(), String> {
    let prepared = prepare_download(release)?;
    spawn_setup(&prepared)
}

fn button(label: String, key: &'static str, primary: bool, action: UpdateButton) -> ToastButton<DesktopToastAction> {
    let action = DesktopToastAction::Updater(action);
    if primary {
        ToastButton::primary(label, action)
    } else {
        ToastButton::secondary(label, action)
    }
    .with_key(key)
}

fn available_entry(release: &Release, quit_mode: bool) -> Entry {
    let install = button(
        msg("action.download", "Download Censor"),
        "toast-update-download",
        true,
        UpdateButton::Download,
    );
    let later = button(
        msg("dialog.later", "Later"),
        "toast-update-later",
        false,
        UpdateButton::Later,
    );
    let description = if quit_mode {
        msg(
            "toast.quitReady.description",
            "Censor {{version}} is downloaded and will be installed when you quit Censor.",
        )
        .replace("{{version}}", &release.version)
    } else {
        msg(
            "dialog.available.message",
            "Censor {{version}} is available to download.",
        )
        .replace("{{version}}", &release.version)
    };
    Entry {
        buttons: vec![install, later],
        ..Entry::new(
            msg("dialog.available.title", "Update Available"),
            Some(description),
            true,
        )
    }
}

/// Version of the newer release found by the last check, for the titlebar pill's attention cue.
pub(crate) fn pending_version() -> Option<String> {
    PENDING.lock().ok().and_then(|g| g.as_ref().map(|r| r.version.clone()))
}

/// The state the `Updater` plugin service reports to the titlebar pill, app menu and Settings.
pub(crate) fn state() -> UpdaterState {
    match PENDING.lock().ok().and_then(|g| g.clone()) {
        Some(release) => UpdaterState {
            phase: UpdaterPhase::DownloadRequired,
            version: Some(release.version),
            ..Default::default()
        },
        None => UpdaterState {
            phase: UpdaterPhase::UpToDate,
            version: Some(opencode_feature_updater::build_version().to_owned()),
            ..Default::default()
        },
    }
}

/// `plugin.updater / autoCheck` pref, driven by `updater::sync_auto_check_pref`.
pub(crate) fn set_auto_check(enabled: bool) {
    AUTO_ENABLED.store(enabled, Ordering::Release);
    if enabled {
        LAST_AUTO_CHECK_MS.store(0, Ordering::Release);
    }
}

/// `plugin.updater / installOnQuit` pref, driven by `updater::sync_install_on_quit_pref`.
pub(crate) fn set_install_on_quit(enabled: bool) {
    INSTALL_ON_QUIT.store(enabled, Ordering::Release);
    if enabled {
        let release = PENDING.lock().ok().and_then(|mut g| g.clone());
        if let Some(release) = release {
            crate::plugin_host::tasks::run_health_async(async move {
                let _ = prepare_download(&release);
            });
        }
    }
}

fn prepare_if_quit_enabled(release: &Release) {
    if INSTALL_ON_QUIT.load(Ordering::Acquire) {
        let release = release.clone();
        crate::plugin_host::tasks::run_health_async(async move {
            let _ = prepare_download(&release);
        });
    }
}

/// Called from the `Updater` plugin service (`Updater.CheckAsync()`): resolves with the real
/// result so the plugin's own Checking / Update Available / Up to date / Error toasts are accurate.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn check_async(_s: &App, done: TypedCompleter<UpdaterState>) {
    crate::plugin_host::tasks::run_health_async(async move {
        let state = match fetch_latest() {
            Err(error) => UpdaterState {
                phase: UpdaterPhase::Error,
                error: Some(error),
                ..Default::default()
            },
            Ok(release) => {
                let current = opencode_feature_updater::build_version().to_owned();
                if !is_newer(&release.version, &current) {
                    UpdaterState {
                        phase: UpdaterPhase::UpToDate,
                        version: Some(current),
                        ..Default::default()
                    }
                } else {
                    let version = release.version.clone();
                    if let Ok(mut pending) = PENDING.lock() {
                        *pending = Some(release.clone());
                    }
                    prepare_if_quit_enabled(&release);
                    UpdaterState {
                        phase: UpdaterPhase::DownloadRequired,
                        version: Some(version),
                        ..Default::default()
                    }
                }
            }
        };
        done.resolve(state);
    });
}

/// Called from `Updater.InstallAsync()`: downloads the newest release setup and launches it
/// silently, even after a restart (no in-memory pending release required).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn install_async(_s: &App, done: TypedCompleter<Option<String>>) {
    crate::plugin_host::tasks::run_health_async(async move {
        let result = (|| -> Result<(), String> {
            let release = match PENDING.lock().ok().and_then(|mut g| g.take()) {
                Some(release) => release,
                None => fetch_latest()?,
            };
            if !is_newer(&release.version, opencode_feature_updater::build_version()) {
                return Err(format!("Censor {} is already up to date", release.version));
            }
            download_and_install(&release)
        })();
        done.resolve(result.err());
    });
}

/// UI tick: runs the silent 10-minute auto-check (manual checks/installs complete their own
/// async work and deliver their result toasts).
pub(crate) fn poll(s: &mut App) {
    auto_check(s);
}

/// Silent check on start and every 10 minutes while Censor runs (Settings › Updates'
/// "Check for updates automatically").
fn auto_check(s: &mut App) {
    if !AUTO_ENABLED.load(Ordering::Acquire)
        || BUSY.load(Ordering::Acquire)
        || AUTO_BUSY.swap(true, Ordering::AcqRel)
    {
        return;
    }
    let now = now_ms();
    let last = LAST_AUTO_CHECK_MS.load(Ordering::Acquire);
    if last != 0 && now.saturating_sub(last) < AUTO_CHECK_INTERVAL_MS {
        AUTO_BUSY.store(false, Ordering::Release);
        return;
    }
    LAST_AUTO_CHECK_MS.store(now, Ordering::Release);
    let deliver = s.deliverer();
    crate::plugin_host::tasks::run_health_async(async move {
        let result = (|| -> Result<Option<(Release, bool)>, String> {
            let release = fetch_latest()?;
            if !is_newer(&release.version, opencode_feature_updater::build_version()) {
                return Ok(None);
            }
            let install_on_quit = INSTALL_ON_QUIT.load(Ordering::Acquire);
            let prepared = install_on_quit && prepare_download(&release).is_ok();
            Ok(Some((release, prepared)))
        })();
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            AUTO_BUSY.store(false, Ordering::Release);
            if let Ok(Some((release, prepared))) = result {
                if let Ok(mut pending) = PENDING.lock() {
                    *pending = Some(release.clone());
                }
                status_toast::show(app, available_entry(&release, prepared), None);
                tx.animated();
            }
        }));
    });
}

/// Called from the window's close hook for "Install updates on quit": launches the setup that
/// auto-check (or the last check) already downloaded.
pub(crate) fn on_quit() {
    if !INSTALL_ON_QUIT.load(Ordering::Acquire) {
        return;
    }
    let prepared = PREPARED.lock().ok().and_then(|g| g.clone());
    if let Some((_version, path)) = prepared
        && path.is_file()
        && let Err(err) = spawn_setup(&path)
    {
        eprintln!("github-update: could not start setup on quit: {err}");
    }
}

/// Checks GitHub Releases from any of the existing Check for updates controls.
pub(crate) fn check(s: &mut App) {
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let toast = status_toast::show(
        s,
        Entry {
            loading: true,
            ..Entry::new(msg("toast.checking", "Checking for updates…"), None, true)
        },
        None,
    );
    let deliver = s.deliverer();
    crate::plugin_host::tasks::run_health_async(async move {
        let result = fetch_latest();
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            BUSY.store(false, Ordering::Release);
            let (entry, secs) = match result {
                Err(err) => {
                    let retry = button(
                        msg("toast.retry", "Retry"),
                        "toast-update-retry",
                        true,
                        UpdateButton::Retry,
                    );
                    (
                        Entry {
                            icon: Some(&rune_theme_opencode::icons::CIRCLE_EXCLAMATION),
                            buttons: vec![retry],
                            ..Entry::new(
                                msg("dialog.checkFailed.title", "Update Error"),
                                Some(err),
                                true,
                            )
                        },
                        None,
                    )
                }
                Ok(release) => {
                    let current = opencode_feature_updater::build_version();
                    if !is_newer(&release.version, current) {
                        let description = msg(
                            "toast.latest.description",
                            "You're running the latest version of Censor.",
                        )
                        .replace("{{version}}", current);
                        (
                            Entry {
                                icon: Some(&rune_theme_opencode::icons::CIRCLE_CHECK),
                                ..Entry::new(
                                    msg("toast.latest.title", "You're up to date"),
                                    Some(description),
                                    false,
                                )
                            },
                            Some(status_toast::DURATION),
                        )
                    } else {
                        if let Ok(mut pending) = PENDING.lock() {
                            *pending = Some(release.clone());
                        }
                        prepare_if_quit_enabled(&release);
                        (available_entry(&release, false), None)
                    }
                }
            };
            if !status_toast::update_id(app, toast, entry.clone(), secs) {
                status_toast::show(app, entry, secs);
            }
            tx.animated();
        }));
    });
}

/// Downloads the release installer and launches it silently, replacing this older desktop.
/// Uses the pending result of the last check, or fetches the latest release when none is held.
pub(crate) fn install_with_toast(s: &mut App) {
    let release = PENDING.lock().ok().and_then(|mut g| g.take());
    if BUSY.swap(true, Ordering::AcqRel) {
        if let Some(release) = release
            && let Ok(mut pending) = PENDING.lock()
        {
            *pending = Some(release);
        }
        return;
    }
    let title = match &release {
        Some(release) => format!("Downloading Censor {}…", release.version),
        None => msg("toast.checking", "Checking for updates…"),
    };
    let description = release.as_ref().map(|release| {
        msg("toast.staging.description", "Censor {{version}}").replace("{{version}}", &release.version)
    });
    let toast = status_toast::show(
        s,
        Entry {
            loading: true,
            ..Entry::new(title, description, true)
        },
        None,
    );
    let deliver = s.deliverer();
    crate::plugin_host::tasks::run_health_async(async move {
        let result = (|| -> Result<(), String> {
            let release = match release {
                Some(release) => release,
                None => fetch_latest()?,
            };
            if !is_newer(&release.version, opencode_feature_updater::build_version()) {
                return Err(format!("Censor {} is already up to date", release.version));
            }
            download_and_install(&release)
        })();
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            BUSY.store(false, Ordering::Release);
            match result {
                Ok(()) => {
                    status_toast::dismiss_id(app, toast);
                    std::process::exit(0);
                }
                Err(err) => {
                    let retry = button(
                        msg("toast.retry", "Retry"),
                        "toast-update-retry",
                        true,
                        UpdateButton::Retry,
                    );
                    let entry = Entry {
                        buttons: vec![retry],
                        ..Entry::new(msg("dialog.checkFailed.title", "Update Error"), Some(err), true)
                    };
                    if !status_toast::update_id(app, toast, entry.clone(), None) {
                        status_toast::show(app, entry, None);
                    }
                    tx.animated();
                }
            }
        }));
    });
}

pub(crate) fn install(s: &mut App) {
    install_with_toast(s);
}
//! Censor desktop self-update from GitHub Releases (`Devify-pvt/Censor-Desktop-Releases`).
//!
//! The existing **Check for updates** controls (Settings › Updates, the app menu, the palette)
//! ask GitHub for the newest published release, compare its tag with the running build, and on
//! Windows download that release's `.Setup.exe` asset and launch it with `--silent`. The setup
//! closes running copies, swaps the install atomically, and registers the shortcut/URL scheme.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rune::Tx;

use super::updater::{UpdateButton, msg};
use crate::App;
use crate::status_toast::{self, DesktopToastAction, Entry, ToastButton};

const RELEASES_API: &str =
    "https://api.github.com/repos/Devify-pvt/Censor-Desktop-Releases/releases/latest";
static BUSY: AtomicBool = AtomicBool::new(false);
static CHECK_REQUESTED: AtomicBool = AtomicBool::new(false);
static INSTALL_REQUESTED: AtomicBool = AtomicBool::new(false);
static PENDING: std::sync::Mutex<Option<Release>> = std::sync::Mutex::new(None);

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
fn download_and_install(release: &Release) -> Result<(), String> {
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
    std::process::Command::new(&target)
        .arg("--silent")
        .spawn()
        .map_err(|e| format!("Could not start installer: {e}"))?;
    Ok(())
}

#[cfg(not(windows))]
fn download_and_install(_release: &Release) -> Result<(), String> {
    Err("Automatic setup install is only supported on Windows.".to_owned())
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

/// Called from the `Updater` plugin service (which only has `&App`): the UI tick runs the
/// request with `&mut App` so the existing toast controls stay unchanged.
pub(crate) fn request_check() {
    CHECK_REQUESTED.store(true, Ordering::Release);
}

pub(crate) fn request_install() {
    INSTALL_REQUESTED.store(true, Ordering::Release);
}

pub(crate) fn poll(s: &mut App) {
    if INSTALL_REQUESTED.swap(false, Ordering::AcqRel) {
        install(s);
    }
    if CHECK_REQUESTED.swap(false, Ordering::AcqRel) {
        check(s);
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
                        if let Ok(mut pending) = PENDING.lock() {
                            *pending = Some(release.clone());
                        }
                        (
                            Entry {
                                buttons: vec![install, later],
                                ..Entry::new(
                                    msg("dialog.available.title", "Update Available"),
                                    Some(msg(
                                        "dialog.available.message",
                                        "Censor {{version}} is available to download.",
                                    )
                                    .replace("{{version}}", &release.version)),
                                    true,
                                )
                            },
                            None,
                        )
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
pub(crate) fn install(s: &mut App) {
    let Some(release) = PENDING.lock().ok().and_then(|mut g| g.take()) else {
        return;
    };
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let toast = status_toast::show(
        s,
        Entry {
            loading: true,
            ..Entry::new(
                format!("Downloading Censor {}…", release.version),
                Some(msg("toast.staging.description", "Censor {{version}}").replace("{{version}}", &release.version)),
                true,
            )
        },
        None,
    );
    let deliver = s.deliverer();
    crate::plugin_host::tasks::run_health_async(async move {
        let result = download_and_install(&release);
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            BUSY.store(false, Ordering::Release);
            match result {
                Ok(()) => {
                    status_toast::dismiss_id(app, toast);
                    std::process::exit(0);
                }
                Err(err) => {
                    let entry = Entry::new(msg("dialog.checkFailed.title", "Update Error"), Some(err), true);
                    if !status_toast::update_id(app, toast, entry.clone(), None) {
                        status_toast::show(app, entry, None);
                    }
                    tx.animated();
                }
            }
        }));
    });
}

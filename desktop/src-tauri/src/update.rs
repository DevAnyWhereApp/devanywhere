//! The host's own update channel.
//!
//! The host ships to users as an installer, so it can only be fixed by shipping
//! another installer — unless it can replace itself. That is what this module
//! adds: one status the settings panel renders, and the rule that a successful
//! install ends in a relaunch.
//!
//! What is *not* here: the manifest fetch, the signature check, the download and
//! the per-platform install. Those belong to `tauri-plugin-updater`, which reads
//! the endpoint and the public key from `tauri.conf.json` and verifies the
//! artifact against the minisign signature in the manifest before a single byte
//! reaches the disk. Re-implementing any of it here would only add a second
//! definition of "verified".
//!
//! The channel is disclosed to the user rather than hidden: `endpoint` in the
//! status is read from the config that the plugin actually used, so the settings
//! panel shows the URL being checked instead of a claim about it.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Emitted on every status change, and answered by `update_status` — the panel
/// uses both (the event keeps it live, the command gives it the first value).
pub const UPDATE_EVENT: &str = "host://update";

/// Everything the panel needs, in one value. The phase is the discriminant so a
/// page can switch on `status.phase` without guessing which fields exist.
#[derive(Clone, Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum UpdateStatus {
    /// Nothing asked yet in this session.
    Idle,
    Checking,
    /// The published version is not newer than this build.
    UpToDate {
        version: String,
    },
    Available {
        version: String,
        notes: Option<String>,
        date: Option<String>,
    },
    Downloading {
        version: String,
        downloaded: u64,
        total: Option<u64>,
    },
    /// Bytes are on disk (in the plugin's staging) and are being swapped in. A
    /// separate phase from `downloading` on purpose: the download of a 50 MB+
    /// installer ends long before the app stops, and "it looks frozen" is exactly
    /// the kind of report this tells the user not to file.
    Installing {
        version: String,
    },
    /// Install finished; the caller is about to relaunch.
    Restarting {
        version: String,
    },
    Failed {
        message: String,
    },
}

/// The plugin's `Update` is held between "check" and "install" so the panel's
/// second click does not depend on a second network round trip — the release it
/// offered is the release it installs.
pub struct UpdateState {
    status: Mutex<UpdateStatus>,
    pending: Mutex<Option<Update>>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            status: Mutex::new(UpdateStatus::Idle),
            pending: Mutex::new(None),
        }
    }
}

/// A poisoned lock is not a reason to take the host down: the guarded value is a
/// status string.
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_status(app: &AppHandle, status: UpdateStatus) -> UpdateStatus {
    {
        let state = app.state::<UpdateState>();
        *lock(&state.status) = status.clone();
    }
    if let Err(e) = app.emit(UPDATE_EVENT, status.clone()) {
        eprintln!("[host] could not publish the update status: {e}");
    }
    status
}

/// The endpoint the plugin will actually use, read back from the same config the
/// plugin reads. `None` means the host was built without an update channel at
/// all — a fact worth showing rather than an error to swallow.
pub fn endpoint(app: &AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")?
        .get("endpoints")?
        .as_array()?
        .first()?
        .as_str()
        .map(str::to_owned)
}

#[derive(Clone, Serialize)]
pub struct UpdateChannel {
    /// The version this build is running.
    pub current_version: String,
    pub endpoint: Option<String>,
    pub status: UpdateStatus,
}

/// The plugin's error text is written for the plugin's author, not for someone
/// who just clicked a button: "Could not fetch a valid release JSON from the
/// remote" is what a 404 and a dropped Wi-Fi connection both look like from
/// inside. This maps the causes a user can act on to a sentence that names the
/// endpoint and says what to check; everything else keeps the original text,
/// because an unrecognised error is still better than a wrong explanation.
fn describe(error: &tauri_plugin_updater::Error, endpoint: Option<&str>) -> String {
    use tauri_plugin_updater::Error;
    let where_to_look = match endpoint {
        Some(url) => format!("更新源 {url}"),
        None => "更新源".to_string(),
    };
    match error {
        // The endpoint answered, but not with a manifest: usually the object has
        // never been published at this key, occasionally a captive portal.
        Error::ReleaseNotFound => {
            format!("{where_to_look} 上没有可用的更新清单（未发布或暂时不可达），请稍后重试")
        }
        // No connection at all. Saying "no update" here would be a lie, and the
        // distinction between "up to date" and "could not ask" is the whole point
        // of showing a status instead of a boolean.
        Error::Reqwest(e) if e.is_connect() || e.is_timeout() => {
            format!("无法连接 {where_to_look}（网络不可达或超时）：{e}")
        }
        // A manifest exists but does not list this machine's platform — the
        // publish dropped this target. Worth naming precisely: it is a release
        // bug, not a user problem.
        Error::TargetNotFound(target) => {
            format!("更新清单里没有本机平台 {target} 的条目 —— 本次发布漏了这个平台")
        }
        Error::TargetsNotFound(targets) => {
            format!(
                "更新清单里没有本机平台（试过 {}）—— 本次发布漏了这个平台",
                targets.join(", ")
            )
        }
        other => other.to_string(),
    }
}

fn channel(app: &AppHandle) -> UpdateChannel {
    // The guard is bound to a local before the struct is built: a `MutexGuard`
    // created in the tail expression outlives `state`'s borrow and does not
    // compile (same shape as `status_of` in lib.rs).
    let status = {
        let state = app.state::<UpdateState>();
        let current = lock(&state.status).clone();
        current
    };
    UpdateChannel {
        current_version: app.package_info().version.to_string(),
        endpoint: endpoint(app),
        status,
    }
}

#[tauri::command]
pub fn update_status(app: AppHandle) -> UpdateChannel {
    channel(&app)
}

/// Ask the channel what it has. Never installs anything: the second click is the
/// user's, and it is a different command.
#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<UpdateChannel, String> {
    set_status(&app, UpdateStatus::Checking);

    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(e) => {
            let status = set_status(
                &app,
                UpdateStatus::Failed {
                    message: describe(&e, endpoint(&app).as_deref()),
                },
            );
            return Ok(UpdateChannel {
                current_version: app.package_info().version.to_string(),
                endpoint: endpoint(&app),
                status,
            });
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let status = UpdateStatus::Available {
                version: update.version.clone(),
                notes: update.body.clone(),
                date: update.date.map(|d| d.to_string()),
            };
            {
                let state = app.state::<UpdateState>();
                *lock(&state.pending) = Some(update);
            }
            Ok(UpdateChannel {
                current_version: app.package_info().version.to_string(),
                endpoint: endpoint(&app),
                status: set_status(&app, status),
            })
        }
        Ok(None) => Ok(UpdateChannel {
            current_version: app.package_info().version.to_string(),
            endpoint: endpoint(&app),
            status: set_status(
                &app,
                UpdateStatus::UpToDate {
                    version: app.package_info().version.to_string(),
                },
            ),
        }),
        // A channel that cannot be reached is a status, not a crash: the host is
        // still a working host, and "could not check" is different from "no
        // update" — saying so is the whole point.
        Err(e) => Ok(UpdateChannel {
            current_version: app.package_info().version.to_string(),
            endpoint: endpoint(&app),
            status: set_status(
                &app,
                UpdateStatus::Failed {
                    message: describe(&e, endpoint(&app).as_deref()),
                },
            ),
        }),
    }
}

/// Download the release that `check_for_update` offered, verify it (the plugin
/// verifies before anything is written), install it, then relaunch.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<UpdateChannel, String> {
    let update = {
        let state = app.state::<UpdateState>();
        let pending = lock(&state.pending).clone();
        match pending {
            Some(update) => update,
            // Nothing held: the panel is asking to install something this session
            // never found. Checking again costs one round trip and keeps the state
            // machine honest — and a failure here is reported as a *status*, the
            // same shape as every other failure, so a reopened panel still says
            // what happened.
            None => match app.updater() {
                Ok(updater) => match updater.check().await {
                    Ok(Some(update)) => update,
                    Ok(None) => {
                        set_status(
                            &app,
                            UpdateStatus::Failed {
                                message: "更新通道没有可用版本（请先检查更新）".to_string(),
                            },
                        );
                        return Ok(channel(&app));
                    }
                    Err(e) => {
                        set_status(
                            &app,
                            UpdateStatus::Failed {
                                message: describe(&e, endpoint(&app).as_deref()),
                            },
                        );
                        return Ok(channel(&app));
                    }
                },
                Err(e) => {
                    set_status(
                        &app,
                        UpdateStatus::Failed {
                            message: describe(&e, endpoint(&app).as_deref()),
                        },
                    );
                    return Ok(channel(&app));
                }
            },
        }
    };

    let version = update.version.clone();

    let handle = app.clone();
    let progress_version = version.clone();
    let mut downloaded: u64 = 0;
    // Two calls rather than `download_and_install`, so the user gets an
    // `installing` phase: the plugin's combined call reports progress only while
    // the bytes are arriving, and the swap that follows is the part that looks
    // like a hang. The memory profile is identical — `download_and_install` is
    // these two calls in sequence.
    let bytes = match update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                // Through `set_status`, not `emit` alone: a panel that opens
                // mid-download must read the same progress the live event showed.
                set_status(
                    &handle,
                    UpdateStatus::Downloading {
                        version: progress_version.clone(),
                        downloaded,
                        total,
                    },
                );
            },
            || {},
        )
        .await
    {
        Ok(bytes) => bytes,
        Err(e) => {
            let status = set_status(
                &app,
                UpdateStatus::Failed {
                    message: format!("更新包下载失败：{}", describe(&e, endpoint(&app).as_deref())),
                },
            );
            return Ok(UpdateChannel {
                current_version: app.package_info().version.to_string(),
                endpoint: endpoint(&app),
                status,
            });
        }
    };

    set_status(
        &app,
        UpdateStatus::Installing {
            version: version.clone(),
        },
    );
    let result = update.install(&bytes);

    match result {
        Ok(()) => {
            let status = set_status(&app, UpdateStatus::Restarting { version });
            // Windows never gets here: the plugin launches the NSIS installer with
            // `/P /UPDATE /R` and then exits this process itself, and the installer
            // restarts the app. macOS and Linux have no such hand-off — the caller
            // owns the relaunch, and `request_restart` is core Tauri (it is exactly
            // what the `process` plugin's `restart` command calls).
            app.request_restart();
            Ok(UpdateChannel {
                current_version: app.package_info().version.to_string(),
                endpoint: endpoint(&app),
                status,
            })
        }
        Err(e) => {
            let status = set_status(
                &app,
                UpdateStatus::Failed {
                    message: format!("更新安装失败：{e}"),
                },
            );
            Ok(UpdateChannel {
                current_version: app.package_info().version.to_string(),
                endpoint: endpoint(&app),
                status,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::UpdateStatus;

    /// The page switches on `phase`, and the app's own doc records the phases —
    /// so the wire names are asserted through serde, which is what the webview
    /// receives, rather than through an internal helper that could drift from it.
    fn phase_of(status: UpdateStatus) -> String {
        let json = serde_json::to_value(status).expect("status serialises");
        json["phase"]
            .as_str()
            .expect("status carries a phase")
            .to_string()
    }

    #[test]
    fn every_phase_has_the_name_the_page_switches_on() {
        assert_eq!(phase_of(UpdateStatus::Idle), "idle");
        assert_eq!(phase_of(UpdateStatus::Checking), "checking");
        assert_eq!(
            phase_of(UpdateStatus::UpToDate {
                version: "3.0.1".into()
            }),
            "up_to_date"
        );
        assert_eq!(
            phase_of(UpdateStatus::Available {
                version: "3.0.1".into(),
                notes: None,
                date: None
            }),
            "available"
        );
        assert_eq!(
            phase_of(UpdateStatus::Downloading {
                version: "3.0.1".into(),
                downloaded: 1,
                total: Some(2)
            }),
            "downloading"
        );
        assert_eq!(
            phase_of(UpdateStatus::Installing {
                version: "3.0.1".into()
            }),
            "installing"
        );
        assert_eq!(
            phase_of(UpdateStatus::Restarting {
                version: "3.0.1".into()
            }),
            "restarting"
        );
        assert_eq!(
            phase_of(UpdateStatus::Failed {
                message: "x".into()
            }),
            "failed"
        );
    }

    #[test]
    fn the_phases_carry_the_facts_the_page_renders() {
        let json = serde_json::to_value(UpdateStatus::Available {
            version: "3.0.1".into(),
            notes: Some("notes".into()),
            date: Some("2026-09-15T00:00:00Z".into()),
        })
        .expect("status serialises");
        assert_eq!(json["version"], "3.0.1");
        assert_eq!(json["notes"], "notes");
        assert_eq!(json["date"], "2026-09-15T00:00:00Z");

        let failing = serde_json::to_value(UpdateStatus::Failed {
            message: "boom".into(),
        })
        .expect("status serialises");
        assert_eq!(failing["message"], "boom");
    }
}

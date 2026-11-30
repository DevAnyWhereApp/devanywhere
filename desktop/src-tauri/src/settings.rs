//! The host's own settings file, under the app config dir the OS defines
//! (`~/Library/Application Support/<identifier>` on macOS). Small enough to be
//! a single JSON object, and written atomically so a crash mid-write cannot
//! leave a half-file that the next launch would misread.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    /// Launch at login. Default on: this is a background-resident host, and the
    /// point of installing it is that the workbench is there when you look.
    #[serde(default = "default_enabled")]
    pub autostart: bool,
}

fn default_enabled() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self { autostart: true }
    }
}

impl Settings {
    pub fn path(config_dir: &Path) -> PathBuf {
        config_dir.join("settings.json")
    }

    /// A missing file is the first run, not an error. An unreadable or corrupt
    /// file is reported and replaced by defaults — the host still has to start,
    /// and refusing to boot over a settings file would be a worse failure than
    /// losing the flag.
    pub fn load(config_dir: &Path) -> Self {
        let path = Self::path(config_dir);
        match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<Settings>(&text) {
                Ok(settings) => settings,
                Err(e) => {
                    eprintln!(
                        "[host] {} is not readable as JSON ({e}); falling back to defaults",
                        path.display()
                    );
                    Settings::default()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => Settings::default(),
            Err(e) => {
                eprintln!("[host] cannot read {}: {e}; falling back to defaults", path.display());
                Settings::default()
            }
        }
    }

    pub fn save(&self, config_dir: &Path) -> io::Result<PathBuf> {
        std::fs::create_dir_all(config_dir)?;
        let path = Self::path(config_dir);
        let text = serde_json::to_string_pretty(self)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &path)?;
        Ok(path)
    }
}

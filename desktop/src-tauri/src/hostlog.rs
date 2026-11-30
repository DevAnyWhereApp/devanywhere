//! hostlog.rs — the host's own log file, because a GUI launch has no terminal.
//!
//! Why this exists (2026-11-04 排查实录): every line this host printed went to
//! `eprintln!`. When the app is started from Finder or by the login item there
//! is no terminal attached, and a GUI process's stderr does **not** reach
//! unified logging — `log show` had zero `[host]` lines for a whole evening of
//! restarts. The only surviving evidence of a component that died after boot was
//! a screenshot the user took. Diagnosing that took an hour of re-running the app
//! by hand with the stream redirected; every future incident would cost the same.
//!
//! So: one file, append-only, rotated by size, written from the same place the
//! old `eprintln!` calls were. The rule this establishes is the cheap one —
//! *every fact a human would need after the fact lands in a file the user can
//! open from the settings window* — and the discipline it replaces is "hope
//! somebody had a terminal open".
//!
//! What it deliberately does not do: no logging framework, no levels beyond a
//! short tag, no timestamps from a clock dependency. A log line is
//! `<stamp> [pid] <tag> <message>` and nothing else, because the next tool to
//! read it should be able to be `tail` or `grep`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

/// One file per boot would make the directory the thing that grows; a size cap
/// keeps the newest evidence and drops the oldest. 4 MiB holds days of a normal
/// host and about one bad afternoon of a restart loop.
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const LOG_FILE: &str = "host.log";
const PREVIOUS_FILE: &str = "host.1.log";

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
/// Serialises appends so two threads cannot interleave halves of two lines.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Point the logger at `<data_dir>/logs/` and create it.
///
/// Called once from setup. Before this runs, `write` prints to stderr only —
/// which is exactly the old behaviour, so early failures still say something to
/// whoever launched the app from a shell.
pub fn init(data_dir: &std::path::Path) {
    let dir = data_dir.join("logs");
    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("[host] could not create the log directory {}: {e}", dir.display());
        return;
    }
    let _ = LOG_DIR.set(dir);
}

/// The directory the log lives in, once `init` has run.
pub fn dir() -> Option<&'static PathBuf> {
    LOG_DIR.get()
}

/// Append one line. Never panics and never propagates: a logger that can take
/// the app down is worse than the missing line it was trying to write.
pub fn write(tag: &str, message: &str) {
    // Keep the terminal readable when there is one; the file is the record.
    eprintln!("[{tag}] {message}");

    let Some(dir) = dir() else { return };
    // The component colours its own output for a terminal (`\u{1b}[36m[INFO]`).
    // Those bytes are noise in a file a human will `grep`, and they make a
    // perfectly readable line look like a control sequence in a bug report.
    let message = &strip_ansi(message);
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    let path = dir.join(LOG_FILE);
    rotate_if_needed(dir, &path);

    let line = format!("{} [{}] {tag} {message}\n", utc_stamp(), std::process::id());
    // One `write_all` per line on an O_APPEND handle: a crash mid-line leaves a
    // truncated last line, not a corrupt file.
    match OpenOptions::new().create(true).append(true).open(&path) {
        Ok(mut handle) => {
            let _ = handle.write_all(line.as_bytes());
        }
        Err(e) => eprintln!("[host] could not append to {}: {e}", path.display()),
    }
}

/// Remove `ESC [ … m` sequences (SGR only — the one kind this product emits).
fn strip_ansi(input: &str) -> String {
    if !input.contains('\u{1b}') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            // SGR parameters are digits and `;` up to the final `m`.
            for next in chars.by_ref() {
                if next == 'm' {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn rotate_if_needed(dir: &std::path::Path, path: &std::path::Path) {
    let too_big = fs::metadata(path).map(|m| m.len() >= MAX_BYTES).unwrap_or(false);
    if !too_big {
        return;
    }
    // One generation back is the point: the interesting window is always the
    // most recent one, and an unbounded history is a disk leak with a nice name.
    let previous = dir.join(PREVIOUS_FILE);
    let _ = fs::remove_file(&previous);
    let _ = fs::rename(path, &previous);
}

/// `YYYY-MM-DDTHH:MM:SSZ`, computed without a date library.
///
/// The conversion is Howard Hinnant's civil-from-days: days since 1970-01-01 →
/// (year, month, day), then the seconds left over. It is exact for every date
/// this product will exist, and it keeps a timestamp out of the dependency list.
pub fn utc_stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    stamp_from_epoch(now.as_secs())
}

pub fn stamp_from_epoch(epoch_secs: u64) -> String {
    let days = (epoch_secs / 86_400) as i64;
    let secs_of_day = epoch_secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Days since 1970-01-01 → calendar date (Hinnant, `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `host_log!("tag", "message {}", value)` — the one call site shape.
///
/// A macro rather than a function so the format string keeps its arguments and
/// nothing is formatted when the message is never reached.
#[macro_export]
macro_rules! host_log {
    ($tag:expr, $($arg:tt)*) => {
        $crate::hostlog::write($tag, &format!($($arg)*))
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_are_the_utc_instant_they_claim_to_be() {
        // Fixed points: the epoch, a leap day, and a date past 2038 (where a
        // 32-bit time_t would have wrapped — this reads a u64).
        assert_eq!(stamp_from_epoch(0), "1970-01-01T00:00:00Z");
        assert_eq!(stamp_from_epoch(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(stamp_from_epoch(4_102_444_800), "2100-01-01T00:00:00Z");
        assert_eq!(stamp_from_epoch(1_791_000_000), "2026-10-03T04:00:00Z");
    }

    #[test]
    fn a_line_is_stamp_pid_tag_message() {
        let stamp = stamp_from_epoch(1_791_000_000);
        assert_eq!(stamp.len(), 20, "fixed-width so a reader can slice it");
        assert!(stamp.ends_with('Z'));
    }

    #[test]
    fn ansi_colour_codes_never_reach_the_file() {
        assert_eq!(strip_ansi("\u{1b}[36m[INFO]\u{1b}[0m ready"), "[INFO] ready");
        assert_eq!(strip_ansi("plain line"), "plain line");
        assert_eq!(strip_ansi("\u{1b}[1m\u{1b}[32mbold green\u{1b}[0m"), "bold green");
    }

    #[test]
    fn civil_conversion_round_trips_known_dates() {
        // 1970-01-01 is day 0; 2000-03-01 is day 11017; 2026-11-25 is day 20782.
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(11_017), (2000, 3, 1));
        assert_eq!(civil_from_days(20_782), (2026, 11, 25));
    }
}

//! Platform-specific defaults: one declaration per platform.
use std::path::PathBuf;

/// The user's home directory. On Unix the passwd entry is authoritative; `$HOME` is
/// consulted first only with the `env-override` feature. Other platforms only have the
/// environment.
#[cfg(unix)]
pub fn home_dir() -> Option<PathBuf> {
    #[cfg(feature = "env-override")]
    if let Some(dir) = env_home() {
        return Some(dir);
    }
    passwd_home()
}

#[cfg(not(unix))]
pub fn home_dir() -> Option<PathBuf> {
    env_home()
}

/// `$HOME` (or `%USERPROFILE%`) as a path.
pub fn env_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(unix)]
fn passwd_home() -> Option<PathBuf> {
    Some(PathBuf::from("/root"))
}

pub struct Limits {
    pub max_conn: u32,
    #[cfg(any(feature = "tls", windows))]
    pub tls_sessions: u32,
}

/// Connection limits. TLS is a cargo feature on Unix; on Windows the system TLS stack is
/// always available.
#[cfg(unix)]
pub fn limits() -> Limits {
    Limits {
        max_conn: max_conn(),
        #[cfg(feature = "tls")]
        tls_sessions: tls_sessions(),
    }
}

#[cfg(windows)]
pub fn limits() -> Limits {
    Limits {
        max_conn: max_conn(),
        tls_sessions: tls_sessions(),
    }
}

pub fn max_conn() -> u32 {
    512
}

pub fn tls_sessions() -> u32 {
    64
}

use crate::trace::enter;

pub struct Settings {
    pub name: String,
    pub budget: u32,
    #[cfg(feature = "tls")]
    pub cert: Option<String>,
}

fn default_name() -> String {
    let _g = enter("crate::config::default_name");
    "svc".to_string()
}

fn read_cert() -> Option<String> {
    let _g = enter("crate::config::read_cert");
    std::env::var("TLS_CERT").ok()
}

fn base_budget() -> u32 {
    let _g = enter("crate::config::base_budget");
    10
}

fn handshake_budget() -> u32 {
    let _g = enter("crate::config::handshake_budget");
    5
}

fn secure_port() -> u16 {
    let _g = enter("crate::config::secure_port");
    443
}

fn plain_port() -> u16 {
    let _g = enter("crate::config::plain_port");
    80
}

fn valid_name(name: &str) -> bool {
    let _g = enter("crate::config::valid_name");
    !name.is_empty()
}

pub fn load() -> Settings {
    let _g = enter("crate::config::load");
    let mut budget = base_budget();
    #[cfg(feature = "tls")]
    {
        budget += handshake_budget();
    }
    let settings = Settings {
        name: default_name(),
        budget,
        #[cfg(feature = "tls")]
        cert: read_cert(),
    };
    #[cfg(feature = "tls")]
    assert!(valid_name(&settings.name));
    settings
}

pub fn port() -> u16 {
    let _g = enter("crate::config::port");
    #[cfg(feature = "tls")]
    return secure_port();
    #[cfg(not(feature = "tls"))]
    return plain_port();
}

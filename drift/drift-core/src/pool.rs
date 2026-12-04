use std::collections::HashMap;
use std::sync::Mutex;

use crate::handle::IoStream;

const MAX_PER_HOST: usize = 4;

/// A small keep-alive connection pool.
///
/// Deliberately clock-free: `std::time::Instant::now()` panics on
/// `wasm32-unknown-unknown`, and the browser side needs this pool most. A
/// pooled connection that the origin has since closed is detected on reuse
/// (the request fails) and retried on a fresh stream by `handle.rs`, so an
/// idle timeout buys little in practice. The per-host cap bounds memory.
pub struct ConnectionPool {
    inner: Mutex<HashMap<(String, u16), Vec<Box<dyn IoStream>>>>,
}

impl ConnectionPool {
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Take a kept-alive connection for `host:port`, if any.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn get(&self, host: &str, port: u16) -> Option<Box<dyn IoStream>> {
        let mut map = self.inner.lock().unwrap();
        let key = (host.to_string(), port);
        let connections = map.get_mut(&key)?;
        let stream = connections.pop();
        if connections.is_empty() {
            map.remove(&key);
        }
        stream
    }

    /// Return a fully-drained connection to the pool.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn put(&self, host: &str, port: u16, stream: Box<dyn IoStream>) {
        let mut map = self.inner.lock().unwrap();
        let key = (host.to_string(), port);
        let connections = map.entry(key).or_default();
        if connections.len() >= MAX_PER_HOST {
            // Drop the oldest rather than the newest: the newest is the most
            // likely to still be alive.
            connections.remove(0);
        }
        connections.push(stream);
    }

    /// Drop every pooled connection.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn cleanup(&self) {
        self.inner.lock().unwrap().clear();
    }
}

impl Default for ConnectionPool {
    fn default() -> Self {
        Self::new()
    }
}

/// Keep-alive pool for HTTP/2 connections.
///
/// An h2 connection can carry many streams, but this client drives it from
/// whichever request currently owns it, so it is handed out to one request at
/// a time. It still beats reconnecting: the TLS handshake and HPACK header
/// table survive between requests. `MAX_PER_HOST` idle connections are kept.
#[cfg(feature = "http2")]
pub struct Http2Pool {
    inner: Mutex<HashMap<(String, u16), Vec<crate::http2::H2Conn>>>,
}

#[cfg(feature = "http2")]
impl Http2Pool {
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Take an idle h2 connection for `host:port`, if any.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn get(&self, host: &str, port: u16) -> Option<crate::http2::H2Conn> {
        let mut map = self.inner.lock().unwrap();
        let key = (host.to_string(), port);
        let connections = map.get_mut(&key)?;
        let conn = connections.pop();
        if connections.is_empty() {
            map.remove(&key);
        }
        conn
    }

    /// Return a drained h2 connection to the pool.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn put(&self, host: &str, port: u16, conn: crate::http2::H2Conn) {
        let mut map = self.inner.lock().unwrap();
        let key = (host.to_string(), port);
        let connections = map.entry(key).or_default();
        if connections.len() >= MAX_PER_HOST {
            connections.remove(0);
        }
        connections.push(conn);
    }

    /// Drop every pooled connection.
    ///
    /// # Panics
    ///
    /// Panics if the internal mutex is poisoned.
    pub fn cleanup(&self) {
        self.inner.lock().unwrap().clear();
    }
}

#[cfg(feature = "http2")]
impl Default for Http2Pool {
    fn default() -> Self {
        Self::new()
    }
}

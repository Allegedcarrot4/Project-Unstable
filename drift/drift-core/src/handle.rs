//! The low-level libcurl-shaped `WispHandle`.
//!
//! Phase 1 scope: shape + option storage + validation. `perform()` connects
//! directly via TCP if no wisp mux is attached, or through the wisp tunnel
//! if a mux is configured.

use std::sync::Arc;
use std::time::Duration;

use crate::error::{Error, Result};
use crate::options::{
    CookieOptions, DnsOptions, GeneralOptions, HttpOptions, TcpOptions,
    TimeoutOptions, TlsOptions,
};
use crate::pool::ConnectionPool;
#[cfg(feature = "http2")]
use crate::pool::Http2Pool;
#[cfg(not(target_arch = "wasm32"))]
use crate::proxy::apply_chain;
use crate::proxy::Proxy;
use crate::wisp::Mux;

/// HTTP method for the request represented by a `WispHandle`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Method {
    #[default]
    Get,
    Post,
    Put,
    Delete,
    Patch,
    Head,
    Options,
    Custom(String),
}

impl Method {
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Method::Get => "GET",
            Method::Post => "POST",
            Method::Put => "PUT",
            Method::Delete => "DELETE",
            Method::Patch => "PATCH",
            Method::Head => "HEAD",
            Method::Options => "OPTIONS",
            Method::Custom(s) => s.as_str(),
        }
    }
}

/// Table-driven option key for `WispHandle::set_option`. One variant per
/// option we support. Matches libcurl's `CURLOPT_*` naming shape but with
/// Rust-idiomatic `PascalCase`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Opt {
    // TLS
    TlsVerifyPeer,
    TlsVerifyHost,
    TlsMinVersion,
    TlsMaxVersion,

    // HTTP
    HttpFollowRedirects,
    HttpMaxRedirects,

    // TCP
    TcpNodelay,
    TcpKeepalive,

    // Timeouts
    TimeoutTotal,
    TimeoutConnect,

    // Cookies
    CookiesEnabled,

    // General
    UserAgent,
    Verbose,
    MaxResponseSize,
}

/// Table-driven option value. Consumers pick the variant matching the
/// `Opt` key.
#[derive(Debug, Clone)]
pub enum OptValue {
    Bool(bool),
    U32(u32),
    U64(u64),
    Duration(Duration),
    String(String),
    TlsVersion(crate::options::TlsVersion),
    None,
}

/// Request body — either owned bytes or a placeholder for a streaming
/// source (Phase 4 will introduce a `Stream` variant).
#[derive(Debug, Clone, Default)]
pub enum Body {
    #[default]
    Empty,
    Bytes(Vec<u8>),
    Text(String),
}

impl Body {
    #[must_use]
    pub fn len(&self) -> usize {
        match self {
            Body::Empty => 0,
            Body::Bytes(b) => b.len(),
            Body::Text(s) => s.len(),
        }
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// A single (name, value) header pair. Duplicates are allowed and preserved
/// in insertion order.
#[derive(Debug, Clone)]
pub struct Header {
    pub name: String,
    pub value: String,
}

/// Buffered response returned by [`WispHandle::perform`].
#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<Header>,
    pub body: Vec<u8>,
    /// `true` when the response body was fully framed (content-length or
    /// chunked) and the origin did not ask to close the connection, so the
    /// underlying stream can be returned to the pool.
    pub reusable: bool,
}

/// Combined `AsyncRead + AsyncWrite + Send + Unpin` trait for boxing
/// heterogeneous byte streams (wisp tunnel, TLS-wrapped, raw TCP).
pub trait IoStream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin> IoStream for T {}

/// The low-level libcurl-shaped handle. Configure via setters, then call
/// `perform()` to run the request.
///
/// Phase 1 exposes only the URL/method/headers/body setters + option
/// sub-struct setters. Table-driven `set_option(key, value)` fallback lands
/// in Task 25.
#[derive(Clone, Default)]
pub struct WispHandle {
    url: Option<String>,
    method: Method,
    headers: Vec<Header>,
    body: Body,

    tls: TlsOptions,
    http: HttpOptions,
    tcp: TcpOptions,
    timeouts: TimeoutOptions,
    cookies: CookieOptions,
    dns: DnsOptions,
    general: GeneralOptions,
    proxy_chain: Vec<Proxy>,

    mux: Option<Arc<Mux>>,
    pool: Option<Arc<ConnectionPool>>,
    #[cfg(feature = "http2")]
    h2_pool: Option<Arc<Http2Pool>>,
    tls_config: Option<Arc<rustls::ClientConfig>>,
}

impl std::fmt::Debug for WispHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut s = f.debug_struct("WispHandle");
        s.field("url", &self.url)
            .field("method", &self.method)
            .field("headers", &self.headers)
            .field("body", &self.body)
            .field("tls", &self.tls)
            .field("http", &self.http)
            .field("tcp", &self.tcp)
            .field("timeouts", &self.timeouts)
            .field("cookies", &self.cookies)
            .field("dns", &self.dns)
            .field("general", &self.general)
            .field("mux", &self.mux.as_ref().map(|_| "<Mux>"))
            .field("pool", &self.pool.as_ref().map(|_| "<Pool>"));
        #[cfg(feature = "http2")]
        s.field("h2_pool", &self.h2_pool.as_ref().map(|_| "<Http2Pool>"));
        s.field(
            "tls_config",
            &self.tls_config.as_ref().map(|_| "<ClientConfig>"),
        )
        .field("proxy_chain", &self.proxy_chain)
        .finish()
    }
}

impl WispHandle {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // ---- Request-primitive setters ----

    /// Set the target URL. Rejects malformed URLs (missing scheme).
    pub fn set_url(&mut self, url: impl Into<String>) -> Result<()> {
        let s = url.into();
        if !s.contains("://") {
            return Err(Error::Config(format!("URL missing scheme: {s}")));
        }
        self.url = Some(s);
        Ok(())
    }

    #[must_use]
    pub fn url(&self) -> Option<&str> {
        self.url.as_deref()
    }

    pub fn set_method(&mut self, method: Method) {
        self.method = method;
    }

    #[must_use]
    pub fn method(&self) -> &Method {
        &self.method
    }

    pub fn add_header(&mut self, name: impl Into<String>, value: impl Into<String>) {
        self.headers.push(Header {
            name: name.into(),
            value: value.into(),
        });
    }

    /// Remove every header with this name (case-insensitive).
    pub fn remove_header(&mut self, name: &str) {
        self.headers
            .retain(|h| !h.name.eq_ignore_ascii_case(name));
    }

    #[must_use]
    pub fn headers(&self) -> &[Header] {
        &self.headers
    }

    pub fn set_body(&mut self, body: Body) {
        self.body = body;
    }

    #[must_use]
    pub fn body(&self) -> &Body {
        &self.body
    }

    // ---- Option-group setters ----

    pub fn set_tls_options(&mut self, opts: TlsOptions) {
        self.tls = opts;
    }

    #[must_use]
    pub fn tls_options(&self) -> &TlsOptions {
        &self.tls
    }

    pub fn set_http_options(&mut self, opts: HttpOptions) {
        self.http = opts;
    }

    #[must_use]
    pub fn http_options(&self) -> &HttpOptions {
        &self.http
    }

    pub fn set_tcp_options(&mut self, opts: TcpOptions) {
        self.tcp = opts;
    }

    #[must_use]
    pub fn tcp_options(&self) -> &TcpOptions {
        &self.tcp
    }

    pub fn set_timeout_options(&mut self, opts: TimeoutOptions) {
        self.timeouts = opts;
    }

    #[must_use]
    pub fn timeout_options(&self) -> &TimeoutOptions {
        &self.timeouts
    }

    pub fn set_cookie_options(&mut self, opts: CookieOptions) {
        self.cookies = opts;
    }

    #[must_use]
    pub fn cookie_options(&self) -> &CookieOptions {
        &self.cookies
    }

    pub fn set_dns_options(&mut self, opts: DnsOptions) {
        self.dns = opts;
    }

    #[must_use]
    pub fn dns_options(&self) -> &DnsOptions {
        &self.dns
    }

    pub fn set_general_options(&mut self, opts: GeneralOptions) {
        self.general = opts;
    }

    #[must_use]
    pub fn general_options(&self) -> &GeneralOptions {
        &self.general
    }

    /// Table-driven option setter. Matches libcurl's `curl_easy_setopt`
    /// pattern for callers who want key/value ergonomics rather than the
    /// typed sub-struct setters.
    ///
    /// # Errors
    ///
    /// - `Error::Config` if the value variant doesn't match the option's
    ///   expected type.
    pub fn set_option(&mut self, key: Opt, value: OptValue) -> Result<()> {
        match (key, value) {
            (Opt::TlsVerifyPeer, OptValue::Bool(b)) => self.tls.verify_peer = b,
            (Opt::TlsVerifyHost, OptValue::Bool(b)) => self.tls.verify_host = b,
            (Opt::TlsMinVersion, OptValue::TlsVersion(v)) => self.tls.min_version = v,
            (Opt::TlsMaxVersion, OptValue::TlsVersion(v)) => self.tls.max_version = v,
            (Opt::HttpFollowRedirects, OptValue::Bool(b)) => self.http.follow_redirects = b,
            (Opt::HttpMaxRedirects, OptValue::U32(n)) => self.http.max_redirects = n,
            (Opt::TcpNodelay, OptValue::Bool(b)) => self.tcp.nodelay = b,
            (Opt::TcpKeepalive, OptValue::Bool(b)) => self.tcp.keepalive = b,
            (Opt::TimeoutTotal, OptValue::Duration(d)) => self.timeouts.total = Some(d),
            (Opt::TimeoutTotal, OptValue::None) => self.timeouts.total = Option::None,
            (Opt::TimeoutConnect, OptValue::Duration(d)) => self.timeouts.connect = d,
            (Opt::CookiesEnabled, OptValue::Bool(b)) => self.cookies.enabled = b,
            (Opt::UserAgent, OptValue::String(s)) => self.general.user_agent = s,
            (Opt::Verbose, OptValue::Bool(b)) => self.general.verbose = b,
            (Opt::MaxResponseSize, OptValue::U64(n)) => self.general.max_response_size = Some(n),
            (Opt::MaxResponseSize, OptValue::None) => self.general.max_response_size = Option::None,
            (k, v) => {
                return Err(Error::Config(format!(
                    "Opt::{k:?} does not accept value {v:?}"
                )));
            }
        }
        Ok(())
    }

    // ---- Transport ----

    /// Attach a wisp `Mux` to this handle. High-level clients (Phase 6) will
    /// wrap this; low-level users can construct a mux themselves.
    pub fn set_mux(&mut self, mux: Arc<Mux>) {
        self.mux = Some(mux);
    }

    #[must_use]
    pub fn mux(&self) -> Option<&Arc<Mux>> {
        self.mux.as_ref()
    }

    /// Attach a connection pool for reusing idle direct-TCP connections.
    pub fn set_pool(&mut self, pool: Arc<ConnectionPool>) {
        self.pool = Some(pool);
    }

    /// Attach a pool for reusing idle HTTP/2 connections.
    ///
    /// Without a pool the handle still speaks HTTP/2 when the origin
    /// negotiates it; it just opens a fresh connection per request.
    #[cfg(feature = "http2")]
    pub fn set_http2_pool(&mut self, pool: Arc<Http2Pool>) {
        self.h2_pool = Some(pool);
    }

    /// Use a pre-built TLS config for every HTTPS request on this handle.
    ///
    /// Reusing one config (instead of rebuilding it per request) keeps
    /// rustls' in-memory session cache alive, so subsequent connections to
    /// the same origin resume the TLS session instead of doing a full
    /// handshake.
    pub fn set_tls_config(&mut self, config: Arc<rustls::ClientConfig>) {
        self.tls_config = Some(config);
    }

    fn client_config(&self) -> Result<Arc<rustls::ClientConfig>> {
        if let Some(config) = &self.tls_config {
            return Ok(config.clone());
        }
        crate::tls::build_client_config(&self.tls)
    }

    /// Set a proxy chain for direct connections (when no mux is configured).
    pub fn set_proxy_chain(&mut self, chain: Vec<Proxy>) {
        self.proxy_chain = chain;
    }

    /// Return true if there's a configured proxy chain.
    #[must_use]
    pub fn has_proxy_chain(&self) -> bool {
        !self.proxy_chain.is_empty()
    }

    // ---- Execution ----

    /// Perform the configured request, following redirects if configured.
    ///
    /// Opens a wisp stream to the destination, optionally wraps it in TLS
    /// (for `https://`), then drives an HTTP/1.1 request/response through
    /// the resulting `AsyncRead + AsyncWrite`. Response bodies with a
    /// `Content-Encoding` of `gzip` or `br` are transparently decoded.
    ///
    /// # Errors
    ///
    /// - `Error::Config` if no URL is set or the URL is malformed.
    /// - `Error::NoTransport` if no URL is set.
    /// - `Error::Internal` (wrapping) for wisp/TLS/HTTP failures.
    #[allow(clippy::too_many_lines, clippy::large_futures)]
    pub async fn perform(&mut self) -> Result<Response> {
        let url = self
            .url
            .as_deref()
            .ok_or_else(|| Error::Config("no URL set".into()))?
            .to_string();

        let max_redirects = if self.http.follow_redirects {
            self.http.max_redirects
        } else {
            0
        };

        let mut current_url = url;
        let mut remaining_redirects = max_redirects;

        loop {
            let parsed = parse_url(&current_url)?;
            let key = connection_key(&parsed);

            // Reuse a kept-alive connection when one is available; otherwise
            // open a fresh stream and (for HTTPS) perform the TLS handshake.
            let (stream, reused) = match self
                .pool
                .as_ref()
                .and_then(|pool| pool.get(&key, parsed.port))
            {
                Some(stream) => (stream, true),
                None => {
                    let raw = self.open_raw(&parsed).await?;
                    (self.wrap_tls(raw, &parsed).await?.0, false)
                }
            };

            let (resp, stream) = match self.perform_http1_request(stream, &parsed).await {
                Ok(result) => result,
                // Origins (and load balancers) close idle keep-alives without
                // telling us. If the reuse itself failed, retry once on a
                // brand-new connection before surfacing the error.
                Err(_) if reused => {
                    let raw = self.open_raw(&parsed).await?;
                    let (stream, _) = self.wrap_tls(raw, &parsed).await?;
                    self.perform_http1_request(stream, &parsed).await?
                }
                Err(error) => return Err(error),
            };

            // Check for redirect.
            if remaining_redirects > 0 && is_redirect_status(resp.status) {
                let location = resp
                    .headers
                    .iter()
                    .find(|h| h.name.eq_ignore_ascii_case("location"))
                    .map(|h| h.value.clone());
                match location {
                    Some(loc) => {
                        let next = resolve_url(&current_url, &loc);
                        if next == current_url {
                            return Err(Error::Internal("redirect loop detected".into()));
                        }
                        // 303 always switches to GET.
                        if resp.status == 303 {
                            self.method = Method::Get;
                        }

                        // The redirect body has been fully drained, so the
                        // connection can serve the next hop (or another
                        // request) instead of being thrown away.
                        if resp.reusable {
                            if let Some(pool) = &self.pool {
                                pool.put(&key, parsed.port, stream);
                            }
                        }

                        current_url = next;
                        remaining_redirects -= 1;
                        continue;
                    }
                    None => return Ok(resp),
                }
            }

            // No redirect: return stream to pool if keep-alive.
            if resp.reusable {
                if let Some(pool) = &self.pool {
                    pool.put(&key, parsed.port, stream);
                }
            }

            return Ok(resp);
        }
    }

    /// Open a raw byte stream to the origin (wisp tunnel, or direct TCP on
    /// native targets). TLS is applied separately so a stream that came out
    /// of the pool is never wrapped twice.
    async fn open_raw(&self, parsed: &ParsedUrl) -> Result<Box<dyn IoStream>> {
        use crate::wisp::{StreamType, WispStream, WispStreamIo};

        if let Some(mux) = &self.mux {
            let stream_handle = mux
                .open(&parsed.host, parsed.port, StreamType::Tcp)
                .await
                .map_err(|e| Error::Internal(format!("drift open: {e}")))?;
            let ws_stream = WispStream::from_handle(mux.clone(), stream_handle);
            return Ok(Box::new(WispStreamIo::new(ws_stream)));
        }

        #[cfg(not(target_arch = "wasm32"))]
        {
            if self.proxy_chain.is_empty() {
                let addr = format!("{}:{}", parsed.host, parsed.port);
                let tcp = tokio::net::TcpStream::connect(&addr)
                    .await
                    .map_err(|e| Error::Internal(format!("tcp connect: {e}")))?;
                let _ = tcp.set_nodelay(self.tcp.nodelay);
                Ok(Box::new(tcp))
            } else {
                let first = &self.proxy_chain[0];
                let addr = format!("{}:{}", first.host, first.port);
                let mut tcp = tokio::net::TcpStream::connect(&addr)
                    .await
                    .map_err(|e| Error::Internal(format!("tcp connect to proxy: {e}")))?;
                let _ = tcp.set_nodelay(self.tcp.nodelay);
                apply_chain(&mut tcp, &self.proxy_chain, &parsed.host, parsed.port)
                    .await
                    .map_err(|e| Error::Internal(format!("proxy chain: {e}")))?;
                Ok(Box::new(tcp))
            }
        }

        #[cfg(target_arch = "wasm32")]
        {
            let _ = &self.proxy_chain;
            Err(Error::Config(
                "direct TCP connections are not supported on wasm32; configure a wisp mux".into(),
            ))
        }
    }

    /// Wrap a raw stream in TLS when the URL is `https://`.
    ///
    /// Returns the wrapped stream and the ALPN protocol the server selected,
    /// so the caller can pick HTTP/2 or HTTP/1.1 for the request.
    #[allow(clippy::large_futures)]
    async fn wrap_tls(
        &self,
        raw: Box<dyn IoStream>,
        parsed: &ParsedUrl,
    ) -> Result<(Box<dyn IoStream>, Option<Vec<u8>>)> {
        if parsed.scheme != UrlScheme::Https {
            return Ok((raw, None));
        }

        let tls_config = self.client_config()?;
        let server_name = rustls::pki_types::ServerName::try_from(parsed.host.clone())
            .map_err(|e| Error::Config(format!("invalid server name: {e}")))?;

        #[cfg(not(target_arch = "wasm32"))]
        {
            let connector = tokio_rustls::TlsConnector::from(tls_config);
            let tls_stream = connector
                .connect(server_name, raw)
                .await
                .map_err(|e| Error::Internal(format!("tls handshake: {e}")))?;
            let alpn = tls_stream
                .get_ref()
                .1
                .alpn_protocol()
                .map(<[u8]>::to_vec);
            Ok((Box::new(tls_stream), alpn))
        }

        #[cfg(target_arch = "wasm32")]
        {
            use tokio_util::compat::{FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};
            let compat_raw = raw.compat();
            let connector = futures_rustls::TlsConnector::from(tls_config);
            let tls_stream = connector
                .connect(server_name, compat_raw)
                .await
                .map_err(|e| Error::Internal(format!("tls handshake: {e}")))?;
            let alpn = tls_stream
                .get_ref()
                .1
                .alpn_protocol()
                .map(<[u8]>::to_vec);
            Ok((Box::new(tls_stream.compat()), alpn))
        }
    }

    /// Send one HTTP/1.1 request on an already-connected (and, for HTTPS,
    /// already-TLS-wrapped) stream.
    async fn perform_http1_request(
        &self,
        stream: Box<dyn IoStream>,
        parsed: &ParsedUrl,
    ) -> Result<(Response, Box<dyn IoStream>)> {
        perform_http1(stream, parsed, self).await
    }

    /// Perform a request and return as soon as the response head arrives.
    ///
    /// The body is pulled lazily through [`StreamingResponse::next_chunk`],
    /// so callers can hand bytes to the page while the origin is still
    /// sending. Redirects are **not** followed here: the response is returned
    /// as the origin sent it, which is what `bare-mux`/UV expect (they follow
    /// redirects themselves). Use [`WispHandle::perform`] when you need the
    /// handle to follow them internally.
    pub async fn perform_stream(&mut self) -> Result<StreamingResponse> {
        let url = self
            .url
            .as_deref()
            .ok_or_else(|| Error::Config("no URL set".into()))?
            .to_string();
        let parsed = parse_url(&url)?;
        let key = connection_key(&parsed);

        // 1. Reuse an idle HTTP/1.1 connection. Anything in this pool is
        //    known to be HTTP/1.1 — h2 connections have their own pool.
        if let Some(stream) = self
            .pool
            .as_ref()
            .and_then(|pool| pool.get(&key, parsed.port))
        {
            if let Ok(head) = self.send_head(stream, &parsed).await {
                return Ok(StreamingResponse::from_http1(
                    head,
                    self.pool.clone(),
                    key,
                    parsed.port,
                ));
            }
            // Stale keep-alive: fall through and open a fresh connection.
        }

        // 2. Reuse an idle HTTP/2 connection.
        #[cfg(feature = "http2")]
        if let Some(conn) = self
            .h2_pool
            .as_ref()
            .and_then(|pool| pool.get(&key, parsed.port))
        {
            if let Ok(head) = self.send_h2(conn, &parsed).await {
                return Ok(StreamingResponse::from_http2(
                    head,
                    self.h2_pool.clone(),
                    key,
                    parsed.port,
                ));
            }
            // Stale h2 connection: fall through and open a fresh one.
        }

        // 3. Fresh connection. ALPN decides which protocol to speak.
        let raw = self.open_raw(&parsed).await?;
        let (stream, alpn) = self.wrap_tls(raw, &parsed).await?;

        #[cfg(feature = "http2")]
        if self.h2_pool.is_some() && alpn.as_deref() == Some(&b"h2"[..]) {
            let conn = crate::http2::H2Conn::connect(stream)
                .await
                .map_err(|e| Error::Internal(format!("http2: {e}")))?;
            let head = self.send_h2(conn, &parsed).await?;
            return Ok(StreamingResponse::from_http2(
                head,
                self.h2_pool.clone(),
                key,
                parsed.port,
            ));
        }
        #[cfg(not(feature = "http2"))]
        let _ = alpn;

        let head = self.send_head(stream, &parsed).await?;
        Ok(StreamingResponse::from_http1(
            head,
            self.pool.clone(),
            key,
            parsed.port,
        ))
    }

    async fn send_head(
        &self,
        stream: Box<dyn IoStream>,
        parsed: &ParsedUrl,
    ) -> Result<crate::http1::ResponseHead<Box<dyn IoStream>>> {
        let req = build_request(self, parsed)?;
        crate::http1::send_request_stream(stream, &req, self.general.max_response_size)
            .await
            .map_err(|e| Error::Internal(format!("http1: {e}")))
    }

    #[cfg(feature = "http2")]
    async fn send_h2(
        &self,
        conn: crate::http2::H2Conn,
        parsed: &ParsedUrl,
    ) -> Result<crate::http2::ResponseHead2> {
        let req = build_h2_request(self, parsed)?;
        crate::http2::send_request_stream(conn, req, self.general.max_response_size)
            .await
            .map_err(|e| Error::Internal(format!("http2: {e}")))
    }
}

/// Which protocol produced a streaming body.
enum ResponseBody {
    Http1(crate::http1::BodyReader<Box<dyn IoStream>>),
    #[cfg(feature = "http2")]
    Http2(crate::http2::Http2Body),
}

/// A response head plus a lazily-pulled body.
///
/// Returned by [`WispHandle::perform_stream`]. Once the body is fully drained
/// (or [`StreamingResponse::cancel`] is called) the underlying connection is
/// either returned to the pool or dropped.
pub struct StreamingResponse {
    pub status: u16,
    pub headers: Vec<Header>,
    body: Option<ResponseBody>,
    reusable: bool,
    pool: Option<Arc<ConnectionPool>>,
    #[cfg(feature = "http2")]
    h2_pool: Option<Arc<Http2Pool>>,
    key: String,
    port: u16,
}

impl std::fmt::Debug for StreamingResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamingResponse")
            .field("status", &self.status)
            .field("headers", &self.headers)
            .field("reusable", &self.reusable)
            .finish_non_exhaustive()
    }
}

impl StreamingResponse {
    fn from_http1(
        head: crate::http1::ResponseHead<Box<dyn IoStream>>,
        pool: Option<Arc<ConnectionPool>>,
        key: String,
        port: u16,
    ) -> Self {
        let reusable = head.body.reusable();
        let (status, headers) = split_head(head.status, &head.headers);
        Self {
            status,
            headers,
            body: Some(ResponseBody::Http1(head.body)),
            reusable,
            pool,
            #[cfg(feature = "http2")]
            h2_pool: None,
            key,
            port,
        }
    }

    #[cfg(feature = "http2")]
    fn from_http2(
        head: crate::http2::ResponseHead2,
        h2_pool: Option<Arc<Http2Pool>>,
        key: String,
        port: u16,
    ) -> Self {
        let reusable = head.body.reusable();
        let (status, headers) = split_head(head.status, &head.headers);
        Self {
            status,
            headers,
            body: Some(ResponseBody::Http2(head.body)),
            reusable,
            pool: None,
            h2_pool,
            key,
            port,
        }
    }

    /// Pull the next chunk of the (still encoded) body.
    ///
    /// `None` means end of body. Returns an error if the connection dies
    /// mid-body or the response exceeds the configured size limit.
    pub async fn next_chunk(&mut self, max: usize) -> Result<Option<Vec<u8>>> {
        let Some(body) = self.body.take() else {
            return Ok(None);
        };

        match body {
            ResponseBody::Http1(mut reader) => match reader.next_chunk(max).await {
                Ok(Some(chunk)) => {
                    self.body = Some(ResponseBody::Http1(reader));
                    Ok(Some(chunk.to_vec()))
                }
                Ok(None) => {
                    let reusable = self.reusable && reader.reusable();
                    let stream = reader.into_inner();
                    if reusable {
                        if let Some(pool) = &self.pool {
                            pool.put(&self.key, self.port, stream);
                        }
                    }
                    Ok(None)
                }
                Err(error) => {
                    // `reader` is dropped here, closing the connection.
                    Err(Error::Internal(format!("http1 body: {error}")))
                }
            },
            #[cfg(feature = "http2")]
            ResponseBody::Http2(mut h2) => match h2.next_chunk(max).await {
                Ok(Some(chunk)) => {
                    self.body = Some(ResponseBody::Http2(h2));
                    Ok(Some(chunk.to_vec()))
                }
                Ok(None) => {
                    if let Some(conn) = h2.into_conn() {
                        if let Some(pool) = &self.h2_pool {
                            pool.put(&self.key, self.port, conn);
                        }
                    }
                    Ok(None)
                }
                Err(error) => Err(Error::Internal(format!("http2 body: {error}"))),
            },
        }
    }

    /// Abandon the body and close the connection.
    pub fn cancel(&mut self) {
        #[cfg(feature = "http2")]
        if let Some(ResponseBody::Http2(mut h2)) = self.body.take() {
            h2.cancel();
        }
        #[cfg(not(feature = "http2"))]
        {
            self.body = None;
        }
    }
}

/// Split a response head into the status/headers a streaming caller sees.
///
/// Framing headers no longer describe what the caller reads, so they are
/// dropped. `content-encoding` is kept so the caller can decode the stream
/// (unless the status forbids a body).
fn split_head(status: http::StatusCode, headers: &http::HeaderMap) -> (u16, Vec<Header>) {
    let no_body = matches!(status.as_u16(), 101 | 204 | 205 | 304)
        || status.is_informational();
    let mut out = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let name = name.as_str();
        if name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
            || (no_body && name.eq_ignore_ascii_case("content-encoding"))
        {
            continue;
        }
        out.push(Header {
            name: name.to_string(),
            value: value.to_str().unwrap_or("").to_string(),
        });
    }
    (status.as_u16(), out)
}

fn connection_key(parsed: &ParsedUrl) -> String {
    let scheme = match parsed.scheme {
        UrlScheme::Http => "http",
        UrlScheme::Https => "https",
    };
    format!("{scheme}://{}", parsed.host)
}

#[allow(clippy::large_futures)]
async fn perform_http1<S>(
    mut stream: S,
    parsed: &ParsedUrl,
    handle: &WispHandle,
) -> Result<(Response, S)>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use crate::http1::send_request;

    let req = build_request(handle, parsed)?;

    let resp = send_request(&mut stream, &req, handle.general.max_response_size)
        .await
        .map_err(|e| Error::Internal(format!("http1: {e}")))?;

    // Decompress body if needed.
    let enc_header = resp
        .headers
        .get(http::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let final_body = match enc_header.as_deref() {
        Some(v) => crate::compression::decode_body(resp.body.as_ref(), Some(v))
            .await
            .map_err(|e| Error::Internal(format!("decompress: {e}")))?,
        None => resp.body,
    };

    let mut out_headers = Vec::with_capacity(resp.headers.len());
    for (name, value) in &resp.headers {
        // The body handed to the caller is decoded, so the encoding/length
        // headers that described the wire body no longer apply.
        let name_str = name.as_str();
        if name_str.eq_ignore_ascii_case("content-encoding")
            || name_str.eq_ignore_ascii_case("content-length")
            || name_str.eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        out_headers.push(Header {
            name: name_str.to_string(),
            value: value.to_str().unwrap_or("").to_string(),
        });
    }

    Ok((
        Response {
            status: resp.status.as_u16(),
            headers: out_headers,
            body: final_body.to_vec(),
            reusable: resp.reusable,
        },
        stream,
    ))
}

/// Build the wire request for one hop. Shared by the buffered and streaming
/// paths so both send identical headers.
fn build_request(handle: &WispHandle, parsed: &ParsedUrl) -> Result<crate::http1::Http1Request> {
    let mut headers = http::HeaderMap::new();
    let host_value = if (parsed.scheme == UrlScheme::Http && parsed.port == 80)
        || (parsed.scheme == UrlScheme::Https && parsed.port == 443)
    {
        parsed.host.clone()
    } else {
        format!("{}:{}", parsed.host, parsed.port)
    };
    headers.insert(
        http::header::HOST,
        http::HeaderValue::from_str(&host_value)
            .map_err(|e| Error::Config(format!("bad host header: {e}")))?,
    );
    for h in &handle.headers {
        let name = http::header::HeaderName::from_bytes(h.name.as_bytes())
            .map_err(|e| Error::Config(format!("bad header name {:?}: {e}", h.name)))?;
        // `Host` comes from the target URL below; connection tokens and the
        // framing headers are (re)computed for this hop. Forwarding the
        // caller's copies would duplicate `Host` or describe a body the origin
        // never receives.
        if is_connection_specific(&name) || name == http::header::CONTENT_LENGTH {
            continue;
        }
        let value = http::HeaderValue::from_str(&h.value)
            .map_err(|e| Error::Config(format!("bad header value: {e}")))?;
        headers.append(name, value);
    }
    if !headers.contains_key(http::header::USER_AGENT) {
        headers.insert(
            http::header::USER_AGENT,
            http::HeaderValue::from_str(&handle.general.user_agent)
                .map_err(|e| Error::Config(format!("bad user-agent: {e}")))?,
        );
    }
    if !headers.contains_key(http::header::ACCEPT_ENCODING) {
        if let Some(v) = crate::compression::accept_encoding_header(handle.general.compression) {
            headers.insert(http::header::ACCEPT_ENCODING, http::HeaderValue::from_static(v));
        }
    }
    if !headers.contains_key(http::header::CONNECTION) {
        headers.insert(
            http::header::CONNECTION,
            http::HeaderValue::from_static("keep-alive"),
        );
    }

    let method = http::Method::from_bytes(handle.method.as_str().as_bytes())
        .map_err(|e| Error::Config(format!("bad method {:?}: {e}", handle.method)))?;

    let body = match &handle.body {
        Body::Empty => bytes::Bytes::new(),
        Body::Bytes(v) => bytes::Bytes::copy_from_slice(v),
        Body::Text(s) => bytes::Bytes::copy_from_slice(s.as_bytes()),
    };

    // A body-less POST/PUT/PATCH still needs framing: some origins treat a
    // request without `Content-Length` as "read until close". `encode_request`
    // adds the header for non-empty bodies, this covers the empty case.
    if body.is_empty()
        && !headers.contains_key(http::header::CONTENT_LENGTH)
        && matches!(
            method,
            http::Method::POST | http::Method::PUT | http::Method::PATCH
        )
    {
        headers.insert(http::header::CONTENT_LENGTH, http::HeaderValue::from_static("0"));
    }

    Ok(crate::http1::Http1Request {
        method,
        path: parsed.path.clone(),
        headers,
        body,
    })
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

/// Build the h2 request for one hop.
///
/// h2 derives `:scheme`, `:authority` and `:path` from the request URI, and
/// forbids the HTTP/1.1 connection-specific headers, so this is not just
/// `build_request` with a different type.
#[cfg(feature = "http2")]
fn build_h2_request(
    handle: &WispHandle,
    parsed: &ParsedUrl,
) -> Result<http::Request<bytes::Bytes>> {
    let mut headers = http::HeaderMap::new();
    for h in &handle.headers {
        let name = http::header::HeaderName::from_bytes(h.name.as_bytes())
            .map_err(|e| Error::Config(format!("bad header name {:?}: {e}", h.name)))?;
        if is_connection_specific(&name) || name == http::header::CONTENT_LENGTH {
            continue;
        }
        let value = http::HeaderValue::from_str(&h.value)
            .map_err(|e| Error::Config(format!("bad header value: {e}")))?;
        headers.append(name, value);
    }
    if !headers.contains_key(http::header::USER_AGENT) {
        headers.insert(
            http::header::USER_AGENT,
            http::HeaderValue::from_str(&handle.general.user_agent)
                .map_err(|e| Error::Config(format!("bad user-agent: {e}")))?,
        );
    }
    if !headers.contains_key(http::header::ACCEPT_ENCODING) {
        if let Some(v) = crate::compression::accept_encoding_header(handle.general.compression) {
            headers.insert(
                http::header::ACCEPT_ENCODING,
                http::HeaderValue::from_static(v),
            );
        }
    }

    let default_port = match parsed.scheme {
        UrlScheme::Http => 80,
        UrlScheme::Https => 443,
    };
    let authority = if parsed.port == default_port {
        parsed.host.clone()
    } else {
        format!("{}:{}", parsed.host, parsed.port)
    };
    let scheme = match parsed.scheme {
        UrlScheme::Http => "http",
        UrlScheme::Https => "https",
    };
    let uri: http::Uri = format!("{scheme}://{authority}{}", parsed.path)
        .parse()
        .map_err(|e| Error::Config(format!("bad h2 uri: {e}")))?;

    let method = http::Method::from_bytes(handle.method.as_str().as_bytes())
        .map_err(|e| Error::Config(format!("bad method {:?}: {e}", handle.method)))?;

    let body = match &handle.body {
        Body::Empty => bytes::Bytes::new(),
        Body::Bytes(v) => bytes::Bytes::copy_from_slice(v),
        Body::Text(s) => bytes::Bytes::copy_from_slice(s.as_bytes()),
    };

    // h2 does not synthesize a content-length. Origins (and request
    // validators) that look for it need the exact length, and a request with
    // a body but no framing header is otherwise ambiguous.
    if !body.is_empty() && !headers.contains_key(http::header::CONTENT_LENGTH) {
        headers.insert(
            http::header::CONTENT_LENGTH,
            http::HeaderValue::from_str(&body.len().to_string())
                .map_err(|e| Error::Config(format!("bad content-length: {e}")))?,
        );
    }

    let mut builder = http::Request::builder()
        .method(method)
        .uri(uri)
        .version(http::Version::HTTP_2);
    if let Some(hs) = builder.headers_mut() {
        *hs = headers;
    }
    builder
        .body(body)
        .map_err(|e| Error::Config(format!("bad h2 request: {e}")))
}

/// Headers HTTP/2 forbids (RFC 9113 §8.2.2) plus `host`, which `:authority`
/// replaces. Also the headers HTTP/1.1 framing owns for this hop.
#[cfg_attr(not(feature = "http2"), allow(dead_code))]
fn is_connection_specific(name: &http::header::HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade" | "host"
    )
}

fn resolve_url(base: &str, location: &str) -> String {
    if location.starts_with("http://") || location.starts_with("https://") {
        location.to_string()
    } else if location.starts_with('/') {
        let base_no_path = base.split('/').take(3).collect::<Vec<_>>().join("/");
        format!("{base_no_path}{location}")
    } else {
        let base_dir = match base.rfind('/') {
            Some(i) if i > 8 => &base[..=i],
            _ => base,
        };
        format!("{base_dir}{location}")
    }
}

// ---------------------------------------------------------------------------
// URL parsing
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
enum UrlScheme {
    Http,
    Https,
}

struct ParsedUrl {
    scheme: UrlScheme,
    host: String,
    port: u16,
    path: String,
}

fn parse_url(s: &str) -> Result<ParsedUrl> {
    let (scheme_str, rest) = s
        .split_once("://")
        .ok_or_else(|| Error::Config(format!("URL missing scheme: {s}")))?;
    let scheme = match scheme_str {
        "http" => UrlScheme::Http,
        "https" => UrlScheme::Https,
        other => return Err(Error::Config(format!("unsupported scheme: {other}"))),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = if let Some((h, p)) = authority.rsplit_once(':') {
        let port: u16 = p
            .parse()
            .map_err(|_| Error::Config(format!("bad port: {p}")))?;
        (h.to_string(), port)
    } else {
        let default_port = match scheme {
            UrlScheme::Http => 80,
            UrlScheme::Https => 443,
        };
        (authority.to_string(), default_port)
    };
    if host.is_empty() {
        return Err(Error::Config(format!("empty host in URL: {s}")));
    }
    Ok(ParsedUrl {
        scheme,
        host,
        port,
        path: path.to_string(),
    })
}



#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_handle_has_no_url() {
        let h = WispHandle::new();
        assert!(h.url().is_none());
        assert_eq!(*h.method(), Method::Get);
        assert!(h.headers().is_empty());
        assert!(h.body().is_empty());
    }

    #[test]
    fn set_url_accepts_valid_url() {
        let mut h = WispHandle::new();
        h.set_url("https://example.com").unwrap();
        assert_eq!(h.url(), Some("https://example.com"));
    }

    #[test]
    fn set_url_rejects_missing_scheme() {
        let mut h = WispHandle::new();
        let err = h.set_url("example.com").unwrap_err();
        assert!(matches!(err, Error::Config(_)));
    }

    #[test]
    fn add_header_appends_and_preserves_duplicates() {
        let mut h = WispHandle::new();
        h.add_header("X-Foo", "a");
        h.add_header("X-Foo", "b");
        assert_eq!(h.headers().len(), 2);
        assert_eq!(h.headers()[0].value, "a");
        assert_eq!(h.headers()[1].value, "b");
    }

    #[test]
    fn set_method_updates() {
        let mut h = WispHandle::new();
        h.set_method(Method::Post);
        assert_eq!(*h.method(), Method::Post);

        h.set_method(Method::Custom("BREW".into()));
        assert_eq!(h.method().as_str(), "BREW");
    }

    #[test]
    fn set_body_variants() {
        let mut h = WispHandle::new();
        h.set_body(Body::Text("hi".into()));
        assert_eq!(h.body().len(), 2);
        h.set_body(Body::Bytes(vec![1, 2, 3]));
        assert_eq!(h.body().len(), 3);
        h.set_body(Body::Empty);
        assert!(h.body().is_empty());
    }

    #[test]
    fn option_group_setters_round_trip() {
        let mut h = WispHandle::new();
        let mut tls = TlsOptions::default();
        tls.verify_peer = false;
        h.set_tls_options(tls);
        assert!(!h.tls_options().verify_peer);
    }

    #[tokio::test]
    async fn perform_without_url_returns_config_error() {
        let mut h = WispHandle::new();
        let err = h.perform().await.unwrap_err();
        assert!(matches!(err, Error::Config(_)));
    }

    #[tokio::test]
    async fn perform_with_url_direct_tcp_succeeds() {
        let mut h = WispHandle::new();
        h.set_url("https://example.com").unwrap();
        let resp = h.perform().await.unwrap();
        assert_eq!(resp.status, 200);
    }

    #[test]
    fn set_option_bool_updates_tls_verify() {
        let mut h = WispHandle::new();
        h.set_option(Opt::TlsVerifyPeer, OptValue::Bool(false)).unwrap();
        assert!(!h.tls_options().verify_peer);
    }

    #[test]
    fn set_option_string_updates_user_agent() {
        let mut h = WispHandle::new();
        h.set_option(Opt::UserAgent, OptValue::String("my-ua/1.0".into()))
            .unwrap();
        assert_eq!(h.general_options().user_agent, "my-ua/1.0");
    }

    #[test]
    fn set_option_wrong_variant_returns_config_error() {
        let mut h = WispHandle::new();
        let err = h
            .set_option(Opt::TlsVerifyPeer, OptValue::String("yes".into()))
            .unwrap_err();
        assert!(matches!(err, Error::Config(_)));
    }

    #[test]
    fn set_option_timeout_total_none_clears() {
        let mut h = WispHandle::new();
        h.set_option(Opt::TimeoutTotal, OptValue::Duration(Duration::from_secs(30)))
            .unwrap();
        assert!(h.timeout_options().total.is_some());
        h.set_option(Opt::TimeoutTotal, OptValue::None).unwrap();
        assert!(h.timeout_options().total.is_none());
    }

    #[test]
    fn parse_url_variants() {
        let p = parse_url("http://example.com/").unwrap();
        assert_eq!(p.scheme, UrlScheme::Http);
        assert_eq!(p.host, "example.com");
        assert_eq!(p.port, 80);
        assert_eq!(p.path, "/");

        let p = parse_url("https://example.com:8443/x/y?q=1").unwrap();
        assert_eq!(p.scheme, UrlScheme::Https);
        assert_eq!(p.port, 8443);
        assert_eq!(p.path, "/x/y?q=1");

        assert!(parse_url("example.com").is_err(), "missing scheme");
        assert!(parse_url("ftp://example.com/").is_err(), "unsupported scheme");
        assert!(parse_url("http://:80/").is_err(), "empty host");
        assert!(parse_url("http://x:abc/").is_err(), "bad port");
    }
}

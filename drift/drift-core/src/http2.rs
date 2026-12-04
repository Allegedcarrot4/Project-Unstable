//! Minimal HTTP/2 client built on `h2`.
//!
//! One connection serves one request at a time (no multiplexing yet), but it
//! is returned to [`crate::pool::Http2Pool`] once the body has been drained,
//! so the TLS handshake and HPACK state are amortised the same way the
//! HTTP/1.1 keep-alive pool amortises its handshakes.

use std::pin::Pin;

use bytes::{Bytes, BytesMut};
use futures::future::{select, Either};
use futures::FutureExt;
use http::{Request, Response, Version};
use thiserror::Error;

use crate::handle::IoStream;

/// Receive window advertised for every HTTP/2 stream and connection.
///
/// The h2 default is 64 KiB, which makes a large download stall every few
/// frames until a WINDOW_UPDATE makes the round trip through the Wisp relay.
/// A wide window keeps the origin sending and lets TCP/Wisp backpressure, not
/// HTTP/2 credit, set the pace.
const H2_WINDOW_SIZE: u32 = 8 * 1024 * 1024;

/// Largest frame we tell the origin it may send. The h2 default is 16 KiB;
/// bigger frames mean fewer frame headers and fewer pulls across the
/// wasm/JS boundary for the same number of bytes.
const H2_MAX_FRAME_SIZE: u32 = 64 * 1024;

/// HTTP/2 client errors.
#[derive(Debug, Error)]
pub enum Http2Error {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("h2 protocol error: {0}")]
    Protocol(String),
    #[error("h2 handshake failed: {0}")]
    Handshake(String),
    #[error("response body: {0}")]
    Body(String),
    #[error("response exceeded max size")]
    ResponseTooLarge,
    #[error("http type conversion: {0}")]
    Http(String),
}

impl From<h2::Error> for Http2Error {
    fn from(e: h2::Error) -> Self {
        Self::Protocol(e.to_string())
    }
}

type H2Connection = h2::client::Connection<Box<dyn IoStream>, Bytes>;

/// A live HTTP/2 connection plus the handle used to open streams on it.
pub struct H2Conn {
    client: h2::client::SendRequest<Bytes>,
    conn: Pin<Box<H2Connection>>,
}

impl H2Conn {
    /// Perform the h2 preface on an already TLS-negotiated stream.
    ///
    /// The caller is responsible for making sure ALPN selected `h2`.
    ///
    /// # Errors
    ///
    /// Returns [`Http2Error`] if the preface or the initial SETTINGS exchange
    /// fails.
    pub async fn connect(stream: Box<dyn IoStream>) -> Result<Self, Http2Error> {
        let (client, conn): (h2::client::SendRequest<Bytes>, H2Connection) =
            h2::client::Builder::new()
                .initial_window_size(H2_WINDOW_SIZE)
                .initial_connection_window_size(H2_WINDOW_SIZE)
                .max_frame_size(H2_MAX_FRAME_SIZE)
                .handshake(stream)
                .await
                .map_err(|e| Http2Error::Handshake(e.to_string()))?;
        let mut conn = Box::pin(conn);

        // Drive the connection until the server's SETTINGS have been applied
        // and a new stream can be opened. `ready()` consumes the handle and
        // hands it back once the connection is usable.
        let ready = client.ready();
        futures::pin_mut!(ready);
        let client = match select(ready, conn.as_mut()).await {
            Either::Left((res, _)) => res.map_err(|e| Http2Error::Handshake(e.to_string()))?,
            Either::Right((res, _)) => {
                res.map_err(|e| Http2Error::Handshake(e.to_string()))?;
                return Err(Http2Error::Handshake(
                    "connection closed during preface".into(),
                ));
            }
        };

        Ok(Self { client, conn })
    }

    /// Verify the connection is still usable after sitting in the pool.
    async fn ensure_ready(&mut self) -> Result<(), Http2Error> {
        let Self { client, conn } = self;
        let ready = futures::future::poll_fn(|cx| client.poll_ready(cx));
        futures::pin_mut!(ready);
        match select(ready, conn.as_mut()).await {
            Either::Left((res, _)) => res.map_err(|e| Http2Error::Handshake(e.to_string())),
            Either::Right((res, _)) => {
                res.map_err(|e| Http2Error::Handshake(e.to_string()))?;
                Err(Http2Error::Handshake("pooled connection closed".into()))
            }
        }
    }
}

/// A parsed HTTP/2 response head plus a pull-based body reader.
pub struct ResponseHead2 {
    pub status: http::StatusCode,
    pub headers: http::HeaderMap,
    pub body: Http2Body,
}

/// Pull-based HTTP/2 response body. Owns the connection so each chunk can be
/// raced against connection progress (WINDOW_UPDATE, PING, GOAWAY).
pub struct Http2Body {
    conn: Option<H2Conn>,
    recv: h2::RecvStream,
    max_bytes: Option<u64>,
    total: u64,
    done: bool,
    /// Cleared if the stream dies, which stops the connection being pooled.
    conn_ok: bool,
}

impl Http2Body {
    /// Return the next body bytes, or `None` at end of stream.
    ///
    /// # Errors
    ///
    /// Protocol errors or an oversized response.
    pub async fn next_chunk(&mut self, max: usize) -> Result<Option<Bytes>, Http2Error> {
        if self.done {
            return Ok(None);
        }
        let max = max.clamp(1, 1024 * 1024);

        let outcome = {
            let Some(conn) = self.conn.as_mut() else {
                return Ok(None);
            };
            let next = self.recv.data();
            futures::pin_mut!(next);
            match select(next, conn.conn.as_mut()).await {
                Either::Left((chunk, _)) => Ok(Some(chunk)),
                Either::Right((res, _)) => res.map(|()| None).map_err(Http2Error::from),
            }
        };

        let first = match outcome {
            Ok(None) | Ok(Some(None)) => {
                self.done = true;
                return Ok(None);
            }
            Ok(Some(Some(Ok(chunk)))) => chunk,
            Ok(Some(Some(Err(e)))) => {
                self.done = true;
                self.conn_ok = false;
                return Err(Http2Error::from(e));
            }
            Err(e) => {
                self.done = true;
                self.conn_ok = false;
                return Err(e);
            }
        };

        let mut out = BytesMut::with_capacity(first.len());
        self.account(first.len())?;
        // Return window credit as soon as bytes are consumed, so the origin
        // never waits on a credit round trip for space we already have.
        let _ = self.recv.flow_control().release_capacity(first.len());
        out.extend_from_slice(&first);

        // Coalesce frames the h2 layer has already buffered. `RecvStream::data`
        // is cancel safe, so polling once and dropping a pending future is
        // safe; never waiting here keeps latency intact.
        while out.len() < max {
            let next = self.recv.data().now_or_never();
            match next {
                Some(Some(Ok(chunk))) => {
                    self.account(chunk.len())?;
                    let _ = self.recv.flow_control().release_capacity(chunk.len());
                    out.extend_from_slice(&chunk);
                }
                Some(None) => {
                    self.done = true;
                    break;
                }
                Some(Some(Err(e))) => {
                    self.done = true;
                    self.conn_ok = false;
                    return Err(Http2Error::from(e));
                }
                None => break,
            }
        }

        Ok(Some(out.freeze()))
    }

    fn account(&mut self, len: usize) -> Result<(), Http2Error> {
        if let Some(max) = self.max_bytes {
            if self.total + len as u64 > max {
                self.done = true;
                self.conn_ok = false;
                return Err(Http2Error::ResponseTooLarge);
            }
        }
        self.total += len as u64;
        Ok(())
    }

    /// True while the underlying connection can still be reused.
    #[must_use]
    pub fn reusable(&self) -> bool {
        self.conn_ok
    }

    /// Hand the connection back to the pool after a clean EOF.
    #[must_use]
    pub fn into_conn(mut self) -> Option<H2Conn> {
        if self.conn_ok {
            self.conn.take()
        } else {
            None
        }
    }

    /// Abandon the body and close the connection.
    pub fn cancel(&mut self) {
        self.done = true;
        self.conn_ok = false;
        self.conn = None;
    }
}

/// Send an HTTP/2 request and return as soon as the response head arrives,
/// leaving the body to be pulled chunk by chunk.
///
/// # Errors
///
/// See [`Http2Error`] variants.
pub async fn send_request_stream(
    mut conn: H2Conn,
    req: Request<Bytes>,
    max_response_bytes: Option<u64>,
) -> Result<ResponseHead2, Http2Error> {
    conn.ensure_ready().await?;

    let (parts, body) = req.into_parts();
    let mut builder = Request::builder()
        .method(parts.method)
        .uri(parts.uri)
        .version(Version::HTTP_2);
    if let Some(headers) = builder.headers_mut() {
        *headers = parts.headers;
    }
    let hreq = builder
        .body(())
        .map_err(|e| Http2Error::Http(e.to_string()))?;

    let end_of_stream = body.is_empty();
    let (response_fut, mut send_stream) = conn
        .client
        .send_request(hreq, end_of_stream)
        .map_err(Http2Error::from)?;

    if !end_of_stream {
        send_body(&mut send_stream, &mut conn.conn, body).await?;
    }
    drop(send_stream);

    let resp = {
        let response_fut = response_fut;
        futures::pin_mut!(response_fut);
        match select(response_fut, conn.conn.as_mut()).await {
            Either::Left((res, _)) => res.map_err(Http2Error::from)?,
            Either::Right((res, _)) => {
                res.map_err(Http2Error::from)?;
                return Err(Http2Error::Protocol(
                    "connection closed before response".into(),
                ));
            }
        }
    };

    let (parts, recv) = resp.into_parts();

    Ok(ResponseHead2 {
        status: parts.status,
        headers: parts.headers,
        body: Http2Body {
            conn: Some(conn),
            recv,
            max_bytes: max_response_bytes,
            total: 0,
            done: false,
            conn_ok: true,
        },
    })
}

/// Write a request body, waiting for flow-control capacity and driving the
/// connection so WINDOW_UPDATE frames are processed.
async fn send_body(
    send: &mut h2::SendStream<Bytes>,
    conn: &mut Pin<Box<H2Connection>>,
    mut body: Bytes,
) -> Result<(), Http2Error> {
    while !body.is_empty() {
        send.reserve_capacity(body.len());
        let capacity = {
            let capacity = futures::future::poll_fn(|cx| send.poll_capacity(cx));
            futures::pin_mut!(capacity);
            match select(capacity, conn.as_mut()).await {
                Either::Left((cap, _)) => cap,
                Either::Right((res, _)) => {
                    res.map_err(Http2Error::from)?;
                    return Err(Http2Error::Protocol(
                        "connection closed while sending body".into(),
                    ));
                }
            }
        };

        match capacity {
            Some(Ok(0)) => {}
            Some(Ok(n)) => {
                let n = n.min(body.len());
                let chunk = body.split_to(n);
                let last = body.is_empty();
                send.send_data(chunk, last).map_err(Http2Error::from)?;
            }
            Some(Err(e)) => return Err(Http2Error::from(e)),
            None => return Err(Http2Error::Protocol("send stream closed".into())),
        }
    }
    Ok(())
}

/// Send a single HTTP/2 request over an already-established stream and read
/// the whole (decoded) response.
///
/// # Errors
///
/// See [`Http2Error`] variants.
pub async fn send_request(
    stream: Box<dyn IoStream>,
    req: Request<Bytes>,
    max_response_bytes: Option<u64>,
) -> Result<Response<Bytes>, Http2Error> {
    let conn = H2Conn::connect(stream).await?;
    let mut head = send_request_stream(conn, req, max_response_bytes).await?;

    let mut out = Vec::new();
    while let Some(chunk) = head.body.next_chunk(32 * 1024).await? {
        out.extend_from_slice(&chunk);
    }
    let out = Bytes::from(out);

    let enc = head
        .headers
        .get(http::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok());
    let decoded = crate::compression::decode_body(&out, enc)
        .await
        .map_err(|e| Http2Error::Body(e.to_string()))?;

    let mut response = Response::builder()
        .status(head.status)
        .version(Version::HTTP_2);
    if let Some(headers) = response.headers_mut() {
        *headers = head.headers;
    }
    response
        .body(decoded)
        .map_err(|e| Http2Error::Http(e.to_string()))
}

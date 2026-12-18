//! Loopback-only Live transport for tests/perf. The parent owns every access decision.
//! One private pipe in each direction. No tokens in command-line arguments or logs.
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch, Semaphore},
    time::{interval, timeout, Instant},
};
use tokio_tungstenite::{
    tungstenite::{
        handshake::server::create_response_with_body,
        protocol::{CloseFrame, Role, WebSocketConfig},
        Message, Utf8Bytes,
    },
    WebSocketStream,
};

const HANDSHAKE: Duration = Duration::from_secs(10);
const WRITE: Duration = Duration::from_secs(5);
const PIPE: usize = 4096;
const PENDING: usize = 64;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Input {
    Pulse { until: u64 },
    Accept { id: u64 },
    Barrier { id: u64, serial: u64 },
    Close { id: u64, code: u16, reason: String },
    Send { text: String, to: Vec<(u64, u64)> },
}
enum Frame {
    Accept,
    Barrier(u64),
    Send(Utf8Bytes, u64),
    Close(CloseFrame),
}
enum Output {
    Control(Value),
    Written(u64),
    Expired(u64),
}
struct Gateway {
    protocol: String,
    limit: usize,
    ping: Duration,
    next: AtomicU64,
    parent_until: AtomicU64,
    peers: Mutex<HashMap<u64, mpsc::Sender<Frame>>>,
    parent: mpsc::Sender<Output>,
}
impl Gateway {
    fn dispatch(&self, command: Input) {
        let mut peers = self.peers.lock().unwrap();
        // Never wait behind a stalled client. Removing its only sender tells
        // the socket task to discard all pending data and force recovery.
        let mut queue = |id, frame| {
            if let Some(tx) = peers.get(&id) {
                if tx.try_send(frame).is_err() {
                    peers.remove(&id);
                }
            }
        };
        match command {
            Input::Pulse { until } => self.parent_until.store(until, Ordering::Relaxed),
            Input::Accept { id } => queue(id, Frame::Accept),
            Input::Barrier { id, serial } => queue(id, Frame::Barrier(serial)),
            Input::Close { id, code, reason } => queue(
                id,
                Frame::Close(CloseFrame {
                    code: code.into(),
                    reason: reason.into(),
                }),
            ),
            Input::Send { text, to } => {
                let bytes = Utf8Bytes::from(text);
                for (id, until) in to {
                    queue(id, Frame::Send(bytes.clone(), until));
                }
            }
        }
    }
}

fn remaining(until: u64) -> Option<Duration> {
    if until == 0 {
        return Some(WRITE);
    } // Control frames carry no events.
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    Duration::from_millis(until)
        .checked_sub(now)
        .filter(|d| !d.is_zero())
        .map(|d| d.min(WRITE))
}

async fn upgrade(
    State(state): State<Arc<Gateway>>,
    mut request: Request,
) -> Result<Response, StatusCode> {
    let mut response =
        create_response_with_body(&request, Body::empty).map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut headers = HashMap::new();
    let permit = request
        .extensions_mut()
        .remove::<Arc<tokio::sync::OwnedSemaphorePermit>>()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    for name in [
        header::HOST,
        header::ORIGIN,
        header::COOKIE,
        header::AUTHORIZATION,
        header::SEC_WEBSOCKET_KEY,
        header::SEC_WEBSOCKET_PROTOCOL,
    ] {
        let mut values = request.headers().get_all(&name).iter();
        if let Some(value) = values.next() {
            if values.next().is_some() {
                return Err(StatusCode::BAD_REQUEST);
            }
            headers.insert(
                name.as_str().to_owned(),
                value
                    .to_str()
                    .map_err(|_| StatusCode::BAD_REQUEST)?
                    .to_owned(),
            );
        }
    }
    if headers
        .get("sec-websocket-protocol")
        .is_some_and(|v| v.split(',').any(|s| s.trim() == state.protocol))
    {
        response.headers_mut().insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            state
                .protocol
                .parse()
                .map_err(|_| StatusCode::BAD_REQUEST)?,
        );
    }
    let id = state.next.fetch_add(1, Ordering::Relaxed);
    let (tx, mut queue) = mpsc::channel(PENDING);
    state.peers.lock().unwrap().insert(id, tx);
    let (ready, accepted) = tokio::sync::oneshot::channel();
    let upgraded = hyper::upgrade::on(&mut request);
    // Keep the cleanup owner alive even if the HTTP client leaves while the
    // parent is authenticating it or acquiring a Redis subscription.
    tokio::spawn(async move {
        let _permit = permit;
        let start = async {
            state
                .parent
                .send(Output::Control(json!(["open", id, headers])))
                .await
                .ok()?;
            if !matches!(queue.recv().await, Some(Frame::Accept)) {
                return None;
            }
            ready.send(()).ok()?;
            upgraded.await.ok()
        };
        let reason = match timeout(HANDSHAKE, start).await {
            Ok(Some(stream)) => run(&state, id, stream, queue).await,
            _ => "handshake",
        };
        state.peers.lock().unwrap().remove(&id);
        let _ = state
            .parent
            .send(Output::Control(json!(["end", id, reason])))
            .await;
    });
    accepted
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(response)
}

// A room can report more probes than the shared parent pipe can hold.
// Pause this reader for capacity, with the same bound as a socket write.
async fn forward(parent: &mpsc::Sender<Output>, item: Output) -> bool {
    matches!(timeout(WRITE, parent.send(item)).await, Ok(Ok(())))
}

// Only a canonical, data-free liveness probe can bypass the parent. All
// other frames still enter the shared protocol validator. A first round trip
// through the hub also keeps the initial subscribe barrier intact.
fn local_probe(text: &str, ready: bool, until: u64) -> Option<u64> {
    if !ready || until == 0 || remaining(until).is_none() {
        return None;
    }
    probe(text)
}

fn probe(text: &str) -> Option<u64> {
    let digits = text
        .strip_prefix(r#"{"type":"ping","sequence":"#)?
        .strip_suffix('}')?;
    if digits.is_empty()
        || digits.len() > 16
        || (digits.len() > 1 && digits.starts_with('0'))
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    digits
        .parse::<u64>()
        .ok()
        .filter(|&n| n <= 9_007_199_254_740_991)
}

// Every parent-bound control invalidates earlier acknowledgements, even
// when clients reuse a sequence number or interleave subscription changes.
#[derive(Default)]
struct ProbeBarrier {
    sent: u64,
    confirmed: u64,
}

impl ProbeBarrier {
    fn forward(&mut self, text: &str) -> Option<u64> {
        self.sent += 1;
        probe(text).map(|_| self.sent)
    }

    fn ready(&self) -> bool {
        self.sent != 0 && self.sent == self.confirmed
    }
}

async fn run(
    state: &Gateway,
    id: u64,
    stream: hyper::upgrade::Upgraded,
    mut queue: mpsc::Receiver<Frame>,
) -> &'static str {
    let config = WebSocketConfig::default()
        .max_frame_size(Some(state.limit))
        .max_message_size(Some(state.limit))
        .read_buffer_size(4096)
        .write_buffer_size(0);
    let mut ws =
        WebSocketStream::from_raw_socket(TokioIo::new(stream), Role::Server, Some(config)).await;
    let mut ping = interval(state.ping);
    ping.tick().await;
    let mut answered = true;
    let mut barrier = ProbeBarrier::default();
    loop {
        let mut approved = false;
        let mut echoed = None;
        let (message, limit) = tokio::select! {
            frame=queue.recv()=> match frame {
                Some(Frame::Send(text,until)) => {
                    let Some(limit)=remaining(until) else {
                        // No byte entered the socket. The parent may repeat
                        // the policy check while preserving this peer's order.
                        if !forward(&state.parent, Output::Expired(id)).await {return "receipt-pipe";}
                        continue;
                    };
                    approved = until != 0;
                    (Message::Text(text), limit)
                }
                Some(Frame::Barrier(serial)) => {
                    barrier.confirmed = serial;
                    continue;
                }
                Some(Frame::Close(close)) => (Message::Close(Some(close)),WRITE),
                _=>return "peer-queue",
            },
            input=ws.next()=>match input {
                Some(Ok(Message::Text(text))) => {
                    if let Some(sequence) = local_probe(text.as_str(), barrier.ready(), state.parent_until.load(Ordering::Relaxed)) {
                        echoed = Some((sequence,Instant::now()));
                        (Message::Text(json!({"type":"pong","sequence":sequence}).to_string().into()), WRITE)
                    } else {
                        let serial = barrier.forward(text.as_str());
                        if !forward(&state.parent, Output::Control(json!(["text",id,text.as_str(),serial]))).await {return "control-pipe";}
                        continue;
                    }
                }
                Some(Ok(Message::Pong(_)))=>{answered=true;continue;}
                Some(Ok(Message::Ping(_)))=>{continue;}
                Some(Ok(Message::Close(_)))=>{let _=timeout(WRITE,ws.flush()).await;return "client-close";}
                Some(Ok(Message::Binary(_)))=>(Message::Close(Some(CloseFrame{code:1003.into(),reason:"Text expected".into()})),WRITE),
                _=>return "socket-read",
            },
            _=ping.tick()=> {
                if !answered {return "pong-timeout";}
                answered=false;
                (Message::Ping(Default::default()),WRITE)
            }
        };
        let close = message.is_close();
        let sent_ping = message.is_ping();
        if queue.is_closed() {
            return "peer-queue";
        }
        match timeout(limit, ws.send(message)).await {
            Err(_) => return "socket-timeout",
            Ok(Err(_)) => return "socket-write",
            Ok(Ok(())) if close => return "server-close",
            _ => {}
        }
        // A blocked receipt pipe can delay a scheduled ping. Start the pong
        // window at the actual write, never at a missed interval tick.
        if sent_ping {
            ping.reset();
        }
        if let Some((sequence, started)) = echoed {
            // Record the write after it completes. A slow parent cannot
            // delay this response or cause a second pong on this socket.
            let record = json!(["probe", id, sequence, started.elapsed().as_micros()]);
            if !forward(&state.parent, Output::Control(record)).await {
                return "control-pipe";
            }
        }
        if approved && !forward(&state.parent, Output::Written(id)).await {
            return "receipt-pipe";
        }
    }
}

fn write_output(queue: &mut mpsc::Receiver<Output>, mut out: impl Write) -> io::Result<()> {
    let mut written = Vec::new();
    let mut expired = Vec::new();
    while let Some(first) = queue.blocking_recv() {
        let receipts = |written: &mut Vec<u64>,
                        expired: &mut Vec<u64>,
                        out: &mut dyn Write|
         -> io::Result<()> {
            if !written.is_empty() || !expired.is_empty() {
                writeln!(out, "{}", json!(["receipts", written, expired]))?;
                written.clear();
                expired.clear();
            }
            Ok(())
        };
        for item in std::iter::once(first)
            .chain(std::iter::from_fn(|| queue.try_recv().ok()))
            .take(PIPE)
        {
            match item {
                Output::Written(id) => written.push(id),
                Output::Expired(id) => expired.push(id),
                Output::Control(value) => {
                    receipts(&mut written, &mut expired, &mut out)?;
                    writeln!(out, "{value}")?;
                }
            }
        }
        // Flush at the batch boundary, never once per probe.
        receipts(&mut written, &mut expired, &mut out)?;
        out.flush()?;
    }
    Ok(())
}

#[tokio::main(worker_threads = 2)]
async fn main() -> io::Result<()> {
    let mut args = std::env::args().skip(1);
    let route = args.next().expect("route");
    let (parent, mut output) = mpsc::channel(PIPE);
    let state = Arc::new(Gateway {
        protocol: args.next().expect("protocol"),
        limit: args.next().expect("limit").parse().expect("bytes"),
        ping: Duration::from_secs(args.next().expect("ping").parse().expect("seconds")),
        next: AtomicU64::new(1),
        parent_until: AtomicU64::new(0),
        peers: Mutex::new(HashMap::new()),
        parent,
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let router = Router::new()
        .route(&route, get(upgrade))
        .with_state(state.clone());
    let (stop, mut shutdown) = watch::channel(false);
    let writer = stop.clone();
    std::thread::spawn(move || {
        let _ = write_output(&mut output, io::BufWriter::new(io::stdout().lock()));
        let _ = writer.send(true);
    });
    state
        .parent
        .send(Output::Control(json!([
            "ready",
            listener.local_addr()?.port(),
            "pulse"
        ])))
        .await
        .unwrap();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else {
                break;
            };
            let Ok(command) = serde_json::from_str(&line) else {
                break;
            };
            state.dispatch(command);
        }
        let _ = stop.send(true);
    });
    let permits = Arc::new(Semaphore::new(16_384));
    loop {
        tokio::select! {
            _=shutdown.changed()=>break,
            result=listener.accept()=>{
                let (tcp,_)=result?;
                let Ok(guard)=permits.clone().try_acquire_owned() else{continue;};
                tcp.set_nodelay(true)?;
                let service=router.clone().layer(axum::Extension(Arc::new(guard)));
                let drain=shutdown.clone();
                tokio::spawn(async move{
                    let _=tokio::time::timeout_at(Instant::now()+HANDSHAKE,ows_network::serve(tcp,service,drain)).await;
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_earlier_probe_cannot_confirm_a_later_subscription() {
        let mut barrier = ProbeBarrier::default();
        let ping = r#"{"type":"ping","sequence":3}"#;
        assert!(!barrier.ready());
        let first = barrier.forward(ping).unwrap();
        assert_eq!(barrier.forward(r#"{"type":"subscribe"}"#), None);
        let next = barrier.forward(ping).unwrap();
        barrier.confirmed = first;
        assert!(!barrier.ready());
        barrier.confirmed = next;
        assert!(barrier.ready());
        barrier.forward(r#"{"type":"focus"}"#);
        assert!(!barrier.ready());
    }

    #[test]
    fn only_canonical_safe_probes_are_echoed() {
        let valid = r#"{"type":"ping","sequence":3}"#;
        assert_eq!(local_probe(valid, true, 0), None);
        assert_eq!(local_probe(valid, true, 1), None);
        assert_eq!(local_probe(valid, false, u64::MAX), None);
        assert_eq!(local_probe(valid, true, u64::MAX), Some(3));
        assert_eq!(probe(r#"{"type":"ping","sequence":0}"#), Some(0));
        assert_eq!(
            probe(r#"{"type":"ping","sequence":9007199254740991}"#),
            Some(9007199254740991)
        );
        for value in [
            "-1",
            "01",
            "9007199254740992",
            "1.0",
            "null",
            "1,\"extra\":1",
        ] {
            let input = format!(r#"{{"type":"ping","sequence":{value}}}"#);
            assert_eq!(probe(&input), None);
        }
        assert_eq!(probe(r#"{"type":"subscribe","sequence":5}"#), None);
    }

    #[tokio::test]
    async fn a_full_shared_pipe_applies_backpressure_without_losing_the_probe() {
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(Output::Written(1)).unwrap();
        let probe = json!(["text", 2, "probe"]);
        let (sent, first) = tokio::join!(biased;
            forward(&tx, Output::Control(probe.clone())), rx.recv());
        assert!(sent);
        assert!(matches!(first, Some(Output::Written(1))));
        assert!(matches!(rx.recv().await, Some(Output::Control(v)) if v == probe));
    }

    #[test]
    fn receipts_are_batched_without_crossing_a_disconnect() {
        let (tx, mut rx) = mpsc::channel(4);
        tx.try_send(Output::Written(1)).unwrap();
        tx.try_send(Output::Expired(2)).unwrap();
        tx.try_send(Output::Control(json!(["end", 2]))).unwrap();
        tx.try_send(Output::Written(3)).unwrap();
        drop(tx);
        let mut data = Vec::new();
        write_output(&mut rx, &mut data).unwrap();
        let lines: Vec<Value> = data
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        assert_eq!(
            lines,
            vec![
                json!(["receipts", [1], [2]]),
                json!(["end", 2]),
                json!(["receipts", [3], []])
            ]
        );
    }
    #[test]
    fn a_stale_delivery_never_enters_the_socket() {
        assert!(remaining(1).is_none());
        assert_eq!(remaining(0), Some(WRITE));
        assert_eq!(remaining(u64::MAX), Some(WRITE));
    }

    #[test]
    fn overflow_disconnects_only_the_slow_recipient() {
        let (parent, _out) = mpsc::channel(1);
        let (slow, waiting) = mpsc::channel(1);
        let (other, mut ready) = mpsc::channel(1);
        let gateway = Gateway {
            protocol: String::new(),
            limit: 1024,
            ping: WRITE,
            next: AtomicU64::new(3),
            parent_until: AtomicU64::new(0),
            peers: Mutex::new(HashMap::from([(1, slow), (2, other)])),
            parent,
        };
        gateway.dispatch(Input::Accept { id: 1 });
        gateway.dispatch(Input::Send {
            text: "payload".to_owned(),
            to: vec![(1, 1234), (2, 2345)],
        });
        assert!(waiting.is_closed());
        assert!(!ready.is_closed());
        assert!(matches!(ready.try_recv(), Ok(Frame::Send(_, 2345))));
    }
}

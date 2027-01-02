//! Shared test rig: a real mailbox process, a man in the middle, and homes that each
//! run `post` as their own process.
#![allow(dead_code)]

use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};

pub mod approval;

pub const BIN: &str = env!("CARGO_BIN_EXE_morndo-post");

#[cfg(feature = "test-clock")]
const FIXTURE: &str = env!("CARGO_BIN_EXE_morndo-post-test-fixture");
#[cfg(not(feature = "test-clock"))]
const FIXTURE: &str = BIN;

pub fn tmp(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "{tag}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// The mailbox as its own process; stopped by its own process id when dropped.
pub struct Mailbox {
    child: Child,
    pub url: String,
    pub store: PathBuf,
}

impl Mailbox {
    pub fn start() -> Mailbox {
        Self::with_origin(None)
    }

    pub fn with_origin(origin: Option<&str>) -> Mailbox {
        let store = tmp("store");
        let mut command = Command::new(FIXTURE);
        command
            .args(["mailbox", "serve", "--listen", "127.0.0.1:0", "--store"])
            .arg(&store);
        if let Some(origin) = origin {
            command.args(["--origin", origin]);
        }
        let mut child = command
            .env("MORNDO_POST_TEST_CLOCK", store.join("clock"))
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let Some(addr) = line.trim().strip_prefix("listening on ") else {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the mailbox did not start: {line:?}");
        };
        Mailbox {
            url: format!("http://{addr}"),
            child,
            store,
        }
    }
}

impl Mailbox {
    pub fn admin(&self, args: &[&str]) -> Ran {
        Ran::from(
            Command::new(FIXTURE)
                .arg("mailbox")
                .args(args)
                .arg("--store")
                .arg(&self.store)
                .output()
                .unwrap(),
        )
    }

    pub fn admit(&self, home: &Home, name: &str, url: &str, drafts: bool) {
        let line = home.key(name, drafts);
        self.admin(&["allow", &line]).ok();
        home.join(url);
    }
}

impl Drop for Mailbox {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Ran {
    pub code: Option<i32>,
    pub out: String,
    pub err: String,
}

impl Ran {
    fn from(o: Output) -> Ran {
        Ran {
            code: o.status.code(),
            out: String::from_utf8(o.stdout).unwrap(),
            err: String::from_utf8(o.stderr).unwrap(),
        }
    }
    pub fn all(&self) -> String {
        format!("{}{}", self.out, self.err)
    }
    #[track_caller]
    pub fn ok(self) -> Ran {
        assert_eq!(
            self.code,
            Some(0),
            "stdout: {}\nstderr: {}",
            self.out,
            self.err
        );
        self
    }
    /// The `post list` lines: id, sender, subject, size.
    pub fn lines(&self) -> Vec<Vec<String>> {
        self.out
            .lines()
            .map(|l| l.split('\t').map(str::to_owned).collect::<Vec<_>>())
            .filter(|f| f.len() >= 4)
            .collect()
    }
}

pub struct Home(pub PathBuf, approval::Signer);

impl Home {
    pub fn new() -> Home {
        Home(tmp("home").join("post"), approval::Signer::new())
    }
    pub fn cmd(&self, args: &[&str]) -> Command {
        let mut c = Command::new(FIXTURE);
        c.args(args)
            .env("MORNDO_POST_HOME", &self.0)
            .env("MORNDO_POST_TEST_CLOCK", self.0.with_extension("clock"))
            .env_remove("POST_CRASH_AT");
        c
    }
    pub fn run_raw(&self, args: &[&str]) -> Ran {
        Ran::from(self.cmd(args).stdin(Stdio::null()).output().unwrap())
    }
    pub fn run(&self, args: &[&str]) -> Ran {
        if args.first() == Some(&"send") && args.get(2).is_some_and(|arg| !arg.starts_with("--")) {
            let mut command = vec![args[0], args[1], "--message-json"];
            let mut subject = "";
            let mut rest = args[3..].iter();
            while let Some(&arg) = rest.next() {
                if arg == "--about" {
                    subject = rest.next().copied().unwrap();
                } else {
                    command.push(arg);
                }
            }
            return Ran::from(approval::pipe(
                self.cmd(&command),
                json!({ "subject": subject, "body": args[2] })
                    .to_string()
                    .as_bytes(),
            ));
        }
        self.run_raw(args)
    }
    pub fn crash(&self, point: &str, args: &[&str]) -> Ran {
        Ran::from(
            self.cmd(args)
                .env("POST_CRASH_AT", point)
                .stdin(Stdio::null())
                .output()
                .unwrap(),
        )
    }
    pub fn key(&self, name: &str, drafts: bool) -> String {
        let mut args = vec!["key", name];
        if drafts {
            args.push("--drafts");
        }
        let line = self.run(&args).ok().out.trim().to_owned();
        self.run(&["owner", self.owner_key()]).ok();
        line
    }
    pub fn join(&self, url: &str) -> Ran {
        self.run(&["join", "--mailbox", url]).ok()
    }
    pub fn line(&self) -> String {
        self.run(&["line"]).ok().out.trim().to_owned()
    }
    pub fn owner_key(&self) -> &str {
        &self.1.public
    }
    pub fn add(&self, other: &Home) {
        self.run(&["add", &other.line(), "--owner", other.owner_key()])
            .ok();
    }
    pub fn json(&self, args: &[&str]) -> Value {
        let mut args = args.to_vec();
        args.push("--json");
        serde_json::from_str(&self.run(&args).ok().out).unwrap()
    }
    pub fn clock(&self, now: u64) {
        fs::write(self.0.with_extension("clock"), now.to_string()).unwrap();
    }
    pub fn state(&self) -> Value {
        serde_json::from_slice(&fs::read(self.0.join("state.json")).unwrap()).unwrap()
    }
    pub fn proof(&self, id: &str) -> Value {
        let letter = self.json(&["approval", id]);
        let now = fs::read_to_string(self.0.with_extension("clock"))
            .ok()
            .and_then(|time| time.trim().parse::<u64>().ok())
            .unwrap_or_else(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_secs()
            })
            .max(self.state()["now"].as_u64().unwrap());
        self.1.sign(letter, &approval::nonce(), now + 3300)
    }
    pub fn release(&self, id: &str, proof: &Value) -> Ran {
        Ran::from(approval::pipe(
            self.cmd(&["release", id]),
            &serde_json::to_vec(proof).unwrap(),
        ))
    }
    pub fn release_latest(&self) -> Ran {
        let draft = self.json(&["drafts"]);
        let id = draft["letters"][0]["id"].as_str().unwrap();
        self.release(id, &self.proof(id))
    }
    pub fn crash_approved_release(&self, point: &str, id: &str, proof: &Value) -> Ran {
        let mut command = self.cmd(&["release", id]);
        command.env("POST_CRASH_AT", point);
        Ran::from(approval::pipe(command, &serde_json::to_vec(proof).unwrap()))
    }
    pub fn spawn_release(&self, args: &[&str], crash_at: Option<&str>) -> Child {
        let draft = self.run(args).ok();
        let id = draft.out.split_whitespace().nth(1).unwrap();
        let proof = self.proof(id);
        let mut command = self.cmd(&["release", id]);
        if let Some(point) = crash_at {
            command.env("POST_CRASH_AT", point);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&proof).unwrap())
            .unwrap();
        child
    }
    pub fn crash_release(&self, point: &str, args: &[&str]) -> Ran {
        Ran::from(
            self.spawn_release(args, Some(point))
                .wait_with_output()
                .unwrap(),
        )
    }
    pub fn transmit(&self, args: &[&str]) -> Ran {
        let draft = self.run(args);
        if draft.code != Some(0) {
            return draft;
        }
        let id = draft.out.split_whitespace().nth(1).unwrap();
        self.release(id, &self.proof(id))
    }
    pub fn send(&self, to: &str, text: &str) -> Ran {
        self.transmit(&["send", to, text]).ok()
    }
    /// Opens the oldest unread message and returns what was printed.
    pub fn read(&self) -> String {
        self.run(&["read"]).ok().out
    }
}

/// Changes a request (path, body) on its way in, or a response on its way out.
type Failure = Box<dyn FnMut(&str, &Value) -> Option<u16> + Send>;

pub type Hook = Box<dyn FnMut(&str, &mut Value) + Send>;

#[derive(Default)]
pub struct Tap {
    pub bytes: Vec<u8>,
    pub request: Option<Hook>,
    pub response: Option<Hook>,
    failure: Option<Failure>,
    pub fetch_bytes_per_second: Option<u64>,
}

struct Metered {
    bytes: io::Cursor<Vec<u8>>,
    rate: u64,
}

impl Read for Metered {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let n = output.len().min(4096);
        let sent = self.bytes.read(&mut output[..n])?;
        std::thread::sleep(std::time::Duration::from_secs_f64(
            sent as f64 / self.rate as f64,
        ));
        Ok(sent)
    }
}

/// A man in the middle that stands where the mailbox stands.
pub struct Proxy {
    pub url: String,
    pub tap: Arc<Mutex<Tap>>,
    server: Arc<tiny_http::Server>,
}

impl Proxy {
    pub fn start() -> (Mailbox, Proxy) {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let mailbox = Mailbox::with_origin(Some(&url));
        let upstream = &mailbox.url;
        let tap = Arc::new(Mutex::new(Tap::default()));
        let (s, t, upstream) = (server.clone(), tap.clone(), upstream.to_owned());
        std::thread::spawn(move || {
            for mut req in s.incoming_requests() {
                // A thread each: a long poll must not hold back the other calls.
                let (t, upstream) = (t.clone(), upstream.clone());
                std::thread::spawn(move || {
                    let path = req.url().to_owned();
                    let mut body = Vec::new();
                    req.as_reader().read_to_end(&mut body).unwrap();
                    let failure = {
                        let mut tap = t.lock().unwrap();
                        tap.bytes.extend_from_slice(path.as_bytes());
                        tap.bytes.extend_from_slice(&body);
                        tap.bytes.push(b'\n');
                        if let Some(hook) = tap.request.as_mut() {
                            let mut v: Value = serde_json::from_slice(&body).unwrap();
                            hook(&path, &mut v);
                            body = serde_json::to_vec(&v).unwrap();
                        }
                        tap.failure.as_mut().and_then(|hook| {
                            let value = serde_json::from_slice(&body).unwrap();
                            hook(&path, &value)
                        })
                    };
                    if let Some(status) = failure {
                        let _ = req.respond(
                            tiny_http::Response::from_string("{}").with_status_code(status),
                        );
                        return;
                    }
                    let (status, mut reply) = post(&format!("{upstream}{path}"), &body);
                    if status == 200 {
                        let mut tap = t.lock().unwrap();
                        if let Some(hook) = tap.response.as_mut() {
                            let mut v: Value = serde_json::from_slice(&reply).unwrap();
                            hook(&path, &mut v);
                            reply = serde_json::to_vec(&v).unwrap();
                        }
                    }
                    let rate = if path == "/fetch" && status == 200 {
                        t.lock().unwrap().fetch_bytes_per_second
                    } else {
                        None
                    };
                    let len = reply.len();
                    let reader = match rate {
                        Some(rate) => Box::new(Metered {
                            bytes: io::Cursor::new(reply),
                            rate,
                        }) as Box<dyn Read + Send>,
                        None => Box::new(io::Cursor::new(reply)),
                    };
                    let _ = req.respond(tiny_http::Response::new(
                        tiny_http::StatusCode(status),
                        Vec::new(),
                        reader,
                        Some(len),
                        None,
                    ));
                });
            }
        });
        (mailbox, Proxy { url, tap, server })
    }
    pub fn on_request(&self, hook: impl FnMut(&str, &mut Value) + Send + 'static) {
        self.tap.lock().unwrap().request = Some(Box::new(hook));
    }
    pub fn on_response(&self, hook: impl FnMut(&str, &mut Value) + Send + 'static) {
        self.tap.lock().unwrap().response = Some(Box::new(hook));
    }
    pub fn fail_requests(&self, hook: impl FnMut(&str, &Value) -> Option<u16> + Send + 'static) {
        self.tap.lock().unwrap().failure = Some(Box::new(hook));
    }
    pub fn honest(&self) {
        let mut tap = self.tap.lock().unwrap();
        tap.request = None;
        tap.response = None;
        tap.failure = None;
    }
    pub fn bytes(&self) -> Vec<u8> {
        self.tap.lock().unwrap().bytes.clone()
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

pub fn post(url: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .build()
        .into();
    let v: Value = serde_json::from_slice(body).unwrap();
    let mut request = agent.post(url);
    if url.ends_with("/join") {
        if let Some(origin) = v["origin"].as_str().and_then(|o| o.strip_prefix("http://")) {
            request = request.header("Host", origin);
        }
    } else if let Some(token) = v["token"].as_str() {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    let mut r = request.send(body).unwrap();
    (r.status().as_u16(), r.body_mut().read_to_vec().unwrap())
}

/// A mailbox, a man in the middle, and two joined homes: alice@lab and bob@lab.
pub struct Pair {
    pub a: Home,
    pub b: Home,
    pub proxy: Proxy,
    pub mail: Mailbox,
}

pub fn pair() -> Pair {
    let (mail, proxy) = Proxy::start();
    let (a, b) = (Home::new(), Home::new());
    mail.admit(&a, "alice@lab", &proxy.url, false);
    mail.admit(&b, "bob@lab", &proxy.url, false);
    a.add(&b);
    b.add(&a);
    Pair { a, b, proxy, mail }
}

/// Every byte of every file below `dir`.
pub fn all_files(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(all_files(&p));
        } else {
            out.push((p.clone(), fs::read(&p).unwrap()));
        }
    }
    out
}

/// Searches the bytes as they are and after decoding every base64 run in them, so a
/// marker cannot hide behind an encoding.
pub fn finds(haystack: &[u8], marker: &str) -> bool {
    let has = |h: &[u8]| h.windows(marker.len()).any(|w| w == marker.as_bytes());
    if has(haystack) {
        return true;
    }
    let is_b64 = |c: &u8| c.is_ascii_alphanumeric() || b"+/=".contains(c);
    haystack
        .split(|c| !is_b64(c))
        .filter(|run| run.len() >= 8)
        .any(|run| {
            BASE64_STANDARD.decode(run).is_ok_and(|d| has(&d))
                || base64::prelude::BASE64_STANDARD_NO_PAD
                    .decode(run)
                    .is_ok_and(|d| has(&d))
        })
}

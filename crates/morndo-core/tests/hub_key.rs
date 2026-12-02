//! The hub's identity key and the TLS keys it signs (S8 amendment, H50 and H52): with a pin, the core checks the key
//! before anything carries the token, and refuses a TLS key the pinned statement does not list, in the handshake. The
//! pin wraps an inner verifier the test gives (WebPKI with an in-memory test CA; in the app, the platform's), so these
//! run on any machine. An in-memory identity signer and a loopback TLS stand-in: no OS trust store, no keys on disk.
mod common;

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use morndo_core::{
    Backoff, HubAuthError, HubClient, HubError, HubPin, SessionRelayError, TokenExchangeError,
};
use rcgen::{CertificateParams, CertifiedIssuer, KeyPair, PKCS_ED25519, date_time_ymd};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::ServerCertVerifier;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::sign::Signer;
use rustls::{RootCertStore, ServerConfig, SignatureScheme, crypto::aws_lc_rs};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
use url::Url;

const IDENTITY: &str = "/api/cockpit/identity";
const TOKEN: &str = "fixture-device-bearer";

struct Identity {
    public: String,
    fingerprint: String,
    signer: Box<dyn Signer>,
}

impl Identity {
    fn new() -> Arc<Self> {
        let key = KeyPair::generate_for(&PKCS_ED25519).unwrap();
        let public = key.public_key_raw();
        let signing_key = aws_lc_rs::sign::any_supported_type(&PrivateKeyDer::Pkcs8(
            PrivatePkcs8KeyDer::from(key.serialize_der()),
        ))
        .unwrap();
        Arc::new(Self {
            public: URL_SAFE_NO_PAD.encode(public),
            fingerprint: Sha256::digest(public)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            signer: signing_key
                .choose_scheme(&[SignatureScheme::ED25519])
                .unwrap(),
        })
    }

    fn sign(&self, prefix: &[u8], bytes: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(self.signer.sign(&[prefix, bytes].concat()).unwrap())
    }
}

struct Proof {
    key: Arc<Identity>,
    statement_key: Arc<Identity>,
    nonce_wrong: bool,
    /// What the identity route answers instead of a proof: a status and a body.
    raw: Option<(u16, &'static str)>,
    bytes: Vec<u8>,
}

impl Proof {
    fn new(key: Arc<Identity>, origin: &str, version: u64, spki: Option<&str>) -> Self {
        Self::until(key, origin, version, spki, "2099-12-01T00:00:00Z")
    }

    fn until(
        key: Arc<Identity>,
        origin: &str,
        version: u64,
        spki: Option<&str>,
        until: &str,
    ) -> Self {
        let keys = spki
            .into_iter()
            .map(|hash| json!({ "spkiSha256": hash, "until": until }))
            .collect::<Vec<_>>();
        let bytes =
            serde_json::to_vec(&json!({ "origin": origin, "version": version, "keys": keys }))
                .unwrap();
        Self {
            statement_key: key.clone(),
            key,
            nonce_wrong: false,
            raw: None,
            bytes,
        }
    }

    fn pin(&self) -> HubPin {
        HubPin {
            public_key: self.key.public.clone(),
            fingerprint: self.key.fingerprint.clone(),
            statement: URL_SAFE_NO_PAD.encode(&self.bytes),
            statement_signature: self.key.sign(b"morndo-hub-tls-keys:", &self.bytes),
        }
    }

    fn answer(&self, nonce: &[u8]) -> Value {
        let proof = if self.nonce_wrong { &[7; 32] } else { nonce };
        json!({
            "publicKey": self.key.public, "fingerprint": self.key.fingerprint,
            "proof": self.key.sign(b"morndo-hub-identity:", proof),
            "statement": URL_SAFE_NO_PAD.encode(&self.bytes),
            "statementSignature": self.statement_key.sign(b"morndo-hub-tls-keys:", &self.bytes)
        })
    }
}

struct Certs(CertifiedIssuer<'static, KeyPair>);

impl Certs {
    fn new() -> Self {
        let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        ca.key_usages = vec![rcgen::KeyUsagePurpose::KeyCertSign];
        Self(CertifiedIssuer::self_signed(ca, KeyPair::generate().unwrap()).unwrap())
    }

    fn server(&self, key: &KeyPair, expired: bool) -> TlsAcceptor {
        let mut params = CertificateParams::new(vec!["127.0.0.1".into()]).unwrap();
        params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
        if expired {
            params.not_after = date_time_ymd(2000, 1, 1);
        }
        let cert = params.signed_by(key, &self.0).unwrap();
        TlsAcceptor::from(Arc::new(
            ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(
                    vec![cert.der().clone()],
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())),
                )
                .unwrap(),
        ))
    }

    fn verifier(&self) -> Arc<dyn ServerCertVerifier> {
        let mut roots = RootCertStore::empty();
        roots.add(self.0.der().clone()).unwrap();
        WebPkiServerVerifier::builder_with_provider(
            Arc::new(roots),
            Arc::new(aws_lc_rs::default_provider()),
        )
        .build()
        .unwrap()
    }
}

fn spki(key: &KeyPair) -> String {
    use rcgen::PublicKeyData;
    URL_SAFE_NO_PAD.encode(Sha256::digest(key.subject_public_key_info()))
}

#[derive(Clone, Debug)]
struct Request {
    url: Url,
    has_bearer: bool,
}

struct Rig {
    origin: String,
    proof: Arc<Mutex<Proof>>,
    acceptor: Arc<Mutex<Option<TlsAcceptor>>>,
    requests: Arc<Mutex<Vec<Request>>>,
    rejected: Arc<AtomicUsize>,
    feed_drop: Arc<tokio::sync::Notify>,
    task: JoinHandle<()>,
}

impl Rig {
    async fn start(key: Arc<Identity>, acceptor: Option<TlsAcceptor>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let protocol = if acceptor.is_some() { "https" } else { "http" };
        let origin = format!("{protocol}://{}", listener.local_addr().unwrap());
        let proof = Arc::new(Mutex::new(Proof::new(key, &origin, 0, None)));
        let acceptor = Arc::new(Mutex::new(acceptor));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let rejected = Arc::new(AtomicUsize::new(0));
        let feed_drop = Arc::new(tokio::sync::Notify::new());
        let task = {
            let (origin, proof, acceptor, requests, rejected, feed_drop) = (
                origin.clone(),
                proof.clone(),
                acceptor.clone(),
                requests.clone(),
                rejected.clone(),
                feed_drop.clone(),
            );
            tokio::spawn(async move {
                while let Ok((tcp, _)) = listener.accept().await {
                    let tls = acceptor.lock().unwrap().clone();
                    let (origin, proof, requests, rejected, feed_drop) = (
                        origin.clone(),
                        proof.clone(),
                        requests.clone(),
                        rejected.clone(),
                        feed_drop.clone(),
                    );
                    tokio::spawn(async move {
                        let socket: Box<dyn Stream> = match tls {
                            Some(tls) => match tls.accept(tcp).await {
                                Ok(stream) => Box::new(stream),
                                Err(_) => {
                                    rejected.fetch_add(1, Ordering::SeqCst);
                                    return;
                                }
                            },
                            None => Box::new(tcp),
                        };
                        let _ = serve(socket, &origin, proof, requests, feed_drop).await;
                    });
                }
            })
        };
        Self {
            origin,
            proof,
            acceptor,
            requests,
            rejected,
            feed_drop,
            task,
        }
    }

    fn unpinned(&self, certs: &Certs, token: bool) -> Arc<HubClient> {
        let client = self.bare(certs);
        if token {
            client.set_device_token(TOKEN.into()).unwrap();
        }
        client
    }

    fn bare(&self, certs: &Certs) -> Arc<HubClient> {
        HubClient::with_verifier(
            self.origin.clone(),
            None,
            Backoff {
                initial: Duration::from_millis(20),
                max: Duration::from_millis(40),
            },
            certs.verifier(),
        )
        .unwrap()
    }

    fn client(&self, certs: &Certs, pin: HubPin, token: bool) -> Arc<HubClient> {
        let client = self.bare(certs);
        client.set_hub_pin(pin).unwrap();
        if token {
            client.set_device_token(TOKEN.into()).unwrap();
        }
        client
    }

    fn requests(&self) -> Vec<Request> {
        self.requests.lock().unwrap().clone()
    }

    fn only_identity(&self) {
        assert!(
            self.requests()
                .iter()
                .all(|request| request.url.path() == IDENTITY && !request.has_bearer),
            "{:?}",
            self.requests()
        );
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.task.abort();
    }
}

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

async fn serve(
    mut socket: Box<dyn Stream>,
    origin: &str,
    proof: Arc<Mutex<Proof>>,
    requests: Arc<Mutex<Vec<Request>>>,
    feed_drop: Arc<tokio::sync::Notify>,
) -> io::Result<()> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await?);
    }
    let text = std::str::from_utf8(&head).unwrap();
    let target = text
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap();
    let url = Url::parse(origin).unwrap().join(target).unwrap();
    let has_bearer = text
        .lines()
        .any(|line| line.to_ascii_lowercase().starts_with("authorization:"));
    requests.lock().unwrap().push(Request {
        url: url.clone(),
        has_bearer,
    });
    if url.path() == "/api/cockpit/feed" {
        use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
        let key = text
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("sec-websocket-key")
                    .then(|| value.trim())
            })
            .unwrap();
        let accept = derive_accept_key(key.as_bytes());
        socket.write_all(format!(
            "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        ).as_bytes()).await?;
        feed_drop.notified().await;
        return Ok(());
    }
    let mut status = "200 OK";
    let body = if url.path() == IDENTITY {
        assert!(!has_bearer);
        let raw = proof.lock().unwrap().raw;
        if let Some((code, text)) = raw {
            status = match code {
                401 => "401 Unauthorized",
                _ => "500 Internal Server Error",
            };
            text.to_string()
        } else {
            let nonce = url.query_pairs().find(|(k, _)| k == "nonce").unwrap().1;
            let nonce = URL_SAFE_NO_PAD.decode(nonce.as_bytes()).unwrap();
            assert!((16..=64).contains(&nonce.len()));
            proof.lock().unwrap().answer(&nonce).to_string()
        }
    } else {
        "{}".into()
    };
    socket.write_all(format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()
    ).as_bytes()).await?;
    socket.shutdown().await
}

struct RelayListener;
impl morndo_core::SessionRelayListener for RelayListener {
    fn on_notification(&self, _: Vec<u8>) {}
    fn on_reset(&self, _: String, _: Vec<u8>) {}
    fn on_state(&self, _: morndo_core::ConnectionState) {}
}

#[tokio::test]
async fn another_tls_key_for_the_hubs_name_is_refused_in_the_handshake() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let b = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&b, false))).await;
    let pin = Proof::new(identity, &rig.origin, 0, Some(&spki(&a))).pin();

    let client = || rig.client(&certs, pin.clone(), true);
    assert!(matches!(
        client().get("/api/cockpit/brief".into()).await,
        Err(HubError::IdentityMismatch { .. })
    ));
    assert!(matches!(
        client()
            .act_keyed(b"{}".to_vec(), "fixture-action-key".into())
            .await,
        Err(HubError::IdentityMismatch { .. })
    ));
    assert!(matches!(
        client()
            .exchange_app_token_for_install(
                "fixture-code".into(),
                "fixture-verifier".into(),
                "Fixture Mac".into(),
                "fixture-install".into()
            )
            .await,
        Err(TokenExchangeError::IdentityMismatch { .. })
    ));
    for token in [true, false] {
        let feed = rig.client(&certs, pin.clone(), token);
        feed.subscribe(Arc::new(common::Recorder::default()));
        common::until("feed identity mismatch", || {
            matches!(
                feed.feed_auth_error(),
                Some(HubAuthError::IdentityMismatch { .. })
            )
        })
        .await;
        feed.close();
    }
    let relay = client()
        .open_session_relay(Arc::new(RelayListener))
        .unwrap();
    common::until("relay identity mismatch", || {
        matches!(
            relay.auth_error(),
            Some(HubAuthError::IdentityMismatch { .. })
        )
    })
    .await;
    assert!(matches!(
        relay
            .call("session.list".into(), b"{}".to_vec(), None)
            .await,
        Err(SessionRelayError::IdentityMismatch { .. })
    ));
    relay.close();
    assert!(rig.rejected.load(Ordering::SeqCst) >= 6);
    // What reached the stand-in: only the token-less fetches of the newest statement that a refused handshake makes
    // (H52), never a byte of the operations themselves.
    rig.only_identity();
}

#[tokio::test]
async fn the_pin_narrows_and_never_widens() {
    let certs = Certs::new();
    let key = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&key, false))).await;
    let pin = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&key)));
    let stored = pin.pin();
    *rig.proof.lock().unwrap() = pin;
    assert!(
        rig.client(&certs, stored.clone(), true)
            .get("/read".into())
            .await
            .is_ok()
    );

    *rig.acceptor.lock().unwrap() = Some(certs.server(&key, true));
    rig.requests.lock().unwrap().clear();
    assert!(matches!(
        rig.client(&certs, stored, true).get("/read".into()).await,
        Err(HubError::Network { .. })
    ));
    assert!(rig.requests().is_empty());

    let empty = Proof::new(identity, &rig.origin, 0, None);
    let stored = empty.pin();
    *rig.proof.lock().unwrap() = empty;
    assert!(matches!(
        rig.client(&certs, stored.clone(), true)
            .get("/read".into())
            .await,
        Err(HubError::Network { .. })
    ));
    *rig.acceptor.lock().unwrap() = Some(certs.server(&key, false));
    assert!(
        rig.client(&certs, stored, true)
            .get("/read".into())
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn the_token_waits_for_the_identity_check() {
    let certs = Certs::new();
    let key = Identity::new();
    let other = Identity::new();
    let rig = Rig::start(key.clone(), None).await;
    let good = || Proof::new(key.clone(), &rig.origin, 1, None);
    let pin = good().pin();
    *rig.proof.lock().unwrap() = good();

    let client = || rig.client(&certs, pin.clone(), true);
    for _ in 0..2 {
        assert!(client().get("/read".into()).await.is_ok());
    }
    let seen = rig.requests();
    assert_eq!(seen.len(), 4);
    assert_eq!(seen[0].url.path(), IDENTITY);
    assert_eq!(seen[2].url.path(), IDENTITY);
    assert_ne!(seen[0].url.query(), seen[2].url.query());
    assert!(!seen[0].has_bearer && seen[1].has_bearer);
    assert!(!seen[2].has_bearer && seen[3].has_bearer);

    for bad in [
        Proof::new(other.clone(), &rig.origin, 1, None),
        Proof {
            nonce_wrong: true,
            ..good()
        },
        Proof {
            statement_key: other.clone(),
            ..good()
        },
        // Another origin with keys listed: the statement's origin scopes its keys (an empty one is not stopped).
        Proof::new(
            key.clone(),
            "https://elsewhere.example.test",
            1,
            Some(&spki(&KeyPair::generate().unwrap())),
        ),
        Proof::new(key.clone(), &rig.origin, 0, None),
    ] {
        rig.requests.lock().unwrap().clear();
        let expected = bad.key.fingerprint.clone();
        *rig.proof.lock().unwrap() = bad;
        let error = client().get("/read".into()).await.unwrap_err();
        assert!(
            matches!(error, HubError::IdentityMismatch { pinned, presented } if pinned == key.fingerprint && presented == expected)
        );
        rig.only_identity();
    }

    *rig.proof.lock().unwrap() = good();
    rig.requests.lock().unwrap().clear();
    let feed = client();
    let recorder = Arc::new(common::Recorder::default());
    feed.subscribe(recorder.clone());
    common::until("first feed connected", || {
        recorder
            .states()
            .contains(&morndo_core::ConnectionState::Connected)
    })
    .await;
    *rig.proof.lock().unwrap() = Proof::new(other, &rig.origin, 1, None);
    rig.requests.lock().unwrap().clear();
    rig.feed_drop.notify_one();
    common::until("feed stopped", || {
        matches!(
            feed.feed_auth_error(),
            Some(HubAuthError::IdentityMismatch { .. })
        )
    })
    .await;
    rig.only_identity();
    assert_eq!(rig.requests().len(), 1);
    feed.close();
}

#[tokio::test]
async fn a_newer_statement_signed_by_the_pinned_key_admits_a_new_tls_key() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let b = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&a, false))).await;
    let old = || Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a)));
    let next = || Proof::new(identity.clone(), &rig.origin, 1, Some(&spki(&b)));
    let pin = old().pin();
    *rig.proof.lock().unwrap() = old();
    let client = rig.client(&certs, pin.clone(), true);
    client.get("/read".into()).await.unwrap();

    *rig.proof.lock().unwrap() = next();
    *rig.acceptor.lock().unwrap() = Some(certs.server(&b, false));
    rig.requests.lock().unwrap().clear();
    client.get("/read".into()).await.unwrap();
    common::until("one refused handshake", || {
        rig.rejected.load(Ordering::SeqCst) >= 1
    })
    .await;
    assert_eq!(rig.rejected.load(Ordering::SeqCst), 1);
    let seen = rig.requests();
    assert_eq!(seen.last().unwrap().url.path(), "/read");
    assert!(seen.last().unwrap().has_bearer);
    assert!(
        seen[..seen.len() - 1]
            .iter()
            .all(|request| request.url.path() == IDENTITY && !request.has_bearer)
    );
    assert!(!seen[..seen.len() - 1].is_empty());
    assert_eq!(client.hub_pin().unwrap().statement, next().pin().statement);

    *rig.proof.lock().unwrap() = Proof {
        statement_key: Identity::new(),
        ..next()
    };
    rig.requests.lock().unwrap().clear();
    assert!(matches!(
        rig.client(&certs, pin, true).get("/read".into()).await,
        Err(HubError::IdentityMismatch { .. })
    ));
    rig.only_identity();
}

#[tokio::test]
async fn a_refused_keys_server_failing_the_statement_fetch_is_an_identity_mismatch() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let b = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&b, false))).await;
    let pin = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a))).pin();
    for (status, body) in [
        (401, r#"{"error":"unauthorized"}"#),
        (500, "boom"),
        (200, "<html>not a statement</html>"),
    ] {
        let mut broken = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a)));
        broken.raw = Some((status, body));
        *rig.proof.lock().unwrap() = broken;
        rig.requests.lock().unwrap().clear();
        let client = || rig.client(&certs, pin.clone(), true);
        assert!(
            matches!(
                client().get("/api/cockpit/brief".into()).await,
                Err(HubError::IdentityMismatch { .. })
            ),
            "read, fetch answered {status}"
        );
        assert!(
            matches!(
                client()
                    .act_keyed(b"{}".to_vec(), "fixture-action-key".into())
                    .await,
                Err(HubError::IdentityMismatch { .. })
            ),
            "command, fetch answered {status}"
        );
        assert!(
            matches!(
                client()
                    .exchange_app_token_for_install(
                        "fixture-code".into(),
                        "fixture-verifier".into(),
                        "Fixture Mac".into(),
                        "fixture-install".into()
                    )
                    .await,
                Err(TokenExchangeError::IdentityMismatch { .. })
            ),
            "exchange, fetch answered {status}"
        );
        let feed = client();
        feed.subscribe(Arc::new(common::Recorder::default()));
        common::until("feed identity mismatch", || {
            matches!(
                feed.feed_auth_error(),
                Some(HubAuthError::IdentityMismatch { .. })
            )
        })
        .await;
        feed.close();
        let relay = client()
            .open_session_relay(Arc::new(RelayListener))
            .unwrap();
        common::until("relay identity mismatch", || {
            matches!(
                relay.auth_error(),
                Some(HubAuthError::IdentityMismatch { .. })
            )
        })
        .await;
        relay.close();
        rig.only_identity();
    }
}

#[tokio::test]
async fn a_statement_for_another_origin_stops_only_when_it_lists_keys() {
    let certs = Certs::new();
    let key = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), None).await;
    let alias = "https://alias.example.test";
    let empty = || Proof::new(identity.clone(), alias, 1, None);
    *rig.proof.lock().unwrap() = empty();
    // The identity proof is checked as before: the key proves itself, and the statement lists nothing to scope.
    let client = rig.client(&certs, empty().pin(), true);
    client.get("/read".into()).await.unwrap();
    assert!(
        rig.unpinned(&certs, true)
            .check_hub_identity()
            .await
            .is_ok()
    );

    let listed = || Proof::new(identity.clone(), alias, 1, Some(&spki(&key)));
    *rig.proof.lock().unwrap() = listed();
    assert!(matches!(
        rig.unpinned(&certs, true).check_hub_identity().await,
        Err(HubError::IdentityMismatch { .. })
    ));
    assert!(matches!(
        rig.bare(&certs).set_hub_pin(listed().pin()),
        Err(HubError::IdentityMismatch { .. })
    ));
}

#[tokio::test]
async fn a_listed_key_past_its_until_counts_as_not_listed() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&a, false))).await;
    let stale = || {
        Proof::until(
            identity.clone(),
            &rig.origin,
            0,
            Some(&spki(&a)),
            "2020-01-01T00:00:00Z",
        )
    };
    *rig.proof.lock().unwrap() = stale();
    // The only listed key is expired: it does not widen to "no key listed", so the handshake is refused.
    assert!(matches!(
        rig.client(&certs, stale().pin(), true)
            .get("/read".into())
            .await,
        Err(HubError::IdentityMismatch { .. } | HubError::Network { .. })
    ));
    assert!(rig.rejected.load(Ordering::SeqCst) >= 1);
    *rig.proof.lock().unwrap() = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a)));
    let before = rig.rejected.load(Ordering::SeqCst);
    let pin = Proof::new(identity, &rig.origin, 0, Some(&spki(&a))).pin();
    rig.client(&certs, pin, true)
        .get("/read".into())
        .await
        .unwrap();
    assert_eq!(rig.rejected.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn the_first_key_an_unpinned_client_proves_is_kept() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let other = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&a, false))).await;
    let proof = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a)));
    let expected = proof.pin();
    *rig.proof.lock().unwrap() = proof;

    // A token from before S8: the first read proves the key and keeps it.
    let client = rig.unpinned(&certs, true);
    assert!(client.hub_pin().is_none());
    client.get("/read".into()).await.unwrap();
    assert_eq!(client.hub_pin().unwrap(), expected);
    // The kept key is the pin from then on: another key now is a mismatch.
    *rig.proof.lock().unwrap() = Proof::new(other, &rig.origin, 0, Some(&spki(&a)));
    client.set_hub_pin(expected.clone()).unwrap();
    assert!(matches!(
        client.get("/read".into()).await,
        Err(HubError::IdentityMismatch { .. })
    ));

    // A fresh client's explicit check accepts the first key and answers it as the pin to keep.
    *rig.proof.lock().unwrap() = Proof::new(identity, &rig.origin, 0, Some(&spki(&a)));
    let fresh = rig.bare(&certs);
    assert_eq!(fresh.check_hub_identity().await.unwrap(), expected);
    assert_eq!(fresh.hub_pin().unwrap(), expected);
}

/// H52: an identity check that does not succeed is never the hub's answer to the request. A server at the hub's address
/// that answers the check with an error status (a hub from before S8, or not a hub) stops as an identity failure, so the
/// app keeps the token, and nothing carrying it was sent.
#[tokio::test]
async fn an_error_status_from_the_identity_check_is_an_identity_failure_not_the_requests_answer() {
    let certs = Certs::new();
    let a = KeyPair::generate().unwrap();
    let identity = Identity::new();
    let rig = Rig::start(identity.clone(), Some(certs.server(&a, false))).await;
    let pin = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a))).pin();
    for (status, body) in [(401, r#"{"code":"unauthorized"}"#), (500, "boom")] {
        let mut broken = Proof::new(identity.clone(), &rig.origin, 0, Some(&spki(&a)));
        broken.raw = Some((status, body));
        *rig.proof.lock().unwrap() = broken;
        rig.requests.lock().unwrap().clear();
        // A pinned client, and an unpinned one holding a token from before S8.
        for client in [
            rig.client(&certs, pin.clone(), true),
            rig.unpinned(&certs, true),
        ] {
            assert!(
                matches!(
                    client.get("/api/cockpit/brief".into()).await,
                    Err(HubError::IdentityMismatch { .. })
                ),
                "read, identity check answered {status}"
            );
            assert!(
                matches!(
                    client
                        .act_keyed(b"{}".to_vec(), "fixture-action-key".into())
                        .await,
                    Err(HubError::IdentityMismatch { .. })
                ),
                "command, identity check answered {status}"
            );
        }
        rig.only_identity();
    }
}

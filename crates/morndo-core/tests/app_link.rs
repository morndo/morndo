//! The Mac signs in by a link request (S8b, H23 as amended by H51): the core starts it (`POST /api/cockpit/auth/link`,
//! no token), shows the code and the QR address with a fresh `k=` in its fragment, and polls collect until a signed-in
//! device approves. The token is kept only if the approving device's HMAC of the fingerprint it pinned matches under that
//! key and the hub then proves that same key; it is handed to the caller and written nowhere. A loopback hub with an
//! in-memory identity key; no disk, no keyring, no OS trust store.
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use morndo_core::{Backoff, HubClient, HubPin, LinkError};
use rcgen::{CertificateParams, CertifiedIssuer, KeyPair, PKCS_ED25519};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::ServerCertVerifier;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::sign::Signer;
use rustls::{RootCertStore, ServerConfig, SignatureScheme};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;

const TOKEN: &str = "fixture-link-bearer-0123456789";
const SECRET: &str = "fixture-mac-secret";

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

    fn pin(&self, origin: &str, version: u64, spki: Option<&str>) -> HubPin {
        let keys: Vec<_> = spki
            .into_iter()
            .map(|hash| {
                json!({
                    "spkiSha256": hash, "until": "2099-01-01T00:00:00Z"
                })
            })
            .collect();
        let statement =
            serde_json::to_vec(&json!({ "origin": origin, "version": version, "keys": keys }))
                .unwrap();
        HubPin {
            public_key: self.public.clone(),
            fingerprint: self.fingerprint.clone(),
            statement: URL_SAFE_NO_PAD.encode(&statement),
            statement_signature: self.sign(b"morndo-hub-tls-keys:", &statement),
        }
    }
}

/// HMAC-SHA256 (RFC 2104), written out here so the test does not lean on the code it checks.
fn hmac(key: &[u8], message: &[u8]) -> Vec<u8> {
    let mut block = [0u8; 64];
    block[..key.len()].copy_from_slice(key);
    let pad = |byte: u8| block.iter().map(|b| b ^ byte).collect::<Vec<_>>();
    let inner = Sha256::digest([pad(0x36).as_slice(), message].concat());
    Sha256::digest([pad(0x5c).as_slice(), inner.as_slice()].concat()).to_vec()
}

#[test]
fn the_test_hmac_is_rfc_4231s() {
    let key = [0x0b; 20];
    let mac = hmac(&key, b"Hi There");
    let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        hex,
        "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
    );
}

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    target: String,
    authorization: bool,
    body: Value,
}

struct Hub {
    origin: String,
    identity: Arc<Identity>,
    collects: Arc<Mutex<Vec<Value>>>,
    seen: Arc<Mutex<Vec<Seen>>>,
    task: JoinHandle<()>,
}

fn tls() -> (TlsAcceptor, Arc<dyn ServerCertVerifier>) {
    let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca = CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap();
    let key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec!["127.0.0.1".into()])
        .unwrap()
        .signed_by(&key, &ca)
        .unwrap();
    let provider = Arc::new(aws_lc_rs::default_provider());
    let server = ServerConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())),
        )
        .unwrap();
    let mut roots = RootCertStore::empty();
    roots.add(ca.der().clone()).unwrap();
    let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
        .build()
        .unwrap();
    (TlsAcceptor::from(Arc::new(server)), verifier)
}

impl Hub {
    async fn start(identity: Arc<Identity>) -> Self {
        Self::listen(identity, None).await
    }

    async fn listen(identity: Arc<Identity>, tls: Option<TlsAcceptor>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let scheme = if tls.is_some() { "https" } else { "http" };
        let origin = format!("{scheme}://{}", listener.local_addr().unwrap());
        let collects = Arc::new(Mutex::new(vec![
            json!({ "state": "waiting", "token": null }),
        ]));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (origin, identity, collects, seen) = (
                origin.clone(),
                identity.clone(),
                collects.clone(),
                seen.clone(),
            );
            tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let tls = tls.clone();
                    let (origin, identity, collects, seen) = (
                        origin.clone(),
                        identity.clone(),
                        collects.clone(),
                        seen.clone(),
                    );
                    tokio::spawn(async move {
                        if let Some(tls) = tls {
                            if let Ok(mut socket) = tls.accept(socket).await {
                                let _ =
                                    serve(&mut socket, &origin, &identity, &collects, &seen).await;
                            }
                        } else {
                            let _ = serve(&mut socket, &origin, &identity, &collects, &seen).await;
                        }
                    });
                }
            })
        };
        Self {
            origin,
            identity,
            collects,
            seen,
            task,
        }
    }

    fn answer_collects(&self, answers: Vec<Value>) {
        *self.collects.lock().unwrap() = answers;
    }

    fn polls(&self) -> Vec<Seen> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.target.ends_with("/collect"))
            .cloned()
            .collect()
    }

    fn client(&self) -> Arc<HubClient> {
        HubClient::with_backoff(
            self.origin.clone(),
            None,
            Backoff {
                initial: Duration::from_millis(20),
                max: Duration::from_millis(40),
            },
        )
        .unwrap()
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve(
    socket: &mut (impl AsyncRead + AsyncWrite + Unpin),
    origin: &str,
    identity: &Identity,
    collects: &Mutex<Vec<Value>>,
    seen: &Mutex<Vec<Seen>>,
) -> io::Result<()> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await?);
    }
    let text = String::from_utf8(head).unwrap();
    let mut line = text.lines().next().unwrap().split_whitespace();
    let (method, target) = (line.next().unwrap(), line.next().unwrap());
    let length = text
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(|v| v.trim().parse::<usize>().unwrap())
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).await?;
    seen.lock().unwrap().push(Seen {
        method: method.into(),
        target: target.into(),
        authorization: text
            .lines()
            .any(|l| l.to_ascii_lowercase().starts_with("authorization:")),
        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
    });
    let path = target.split('?').next().unwrap();
    let answer = if path == "/api/cockpit/identity" {
        let nonce = target.split_once("nonce=").unwrap().1;
        let nonce = URL_SAFE_NO_PAD.decode(nonce).unwrap();
        let pin = identity.pin(origin, 0, None);
        json!({
            "publicKey": identity.public, "fingerprint": identity.fingerprint,
            "proof": identity.sign(b"morndo-hub-identity:", &nonce),
            "statement": pin.statement,
            "statementSignature": pin.statement_signature,
        })
    } else if path == "/api/cockpit/auth/link" {
        json!({
            "linkId": "link-1", "secret": SECRET, "code": "424242",
            "url": format!("{origin}/link#r=link-1"), "expiresAt": "2099-01-01T00:00:00Z",
        })
    } else if path == "/api/cockpit/auth/link/link-1/collect" {
        let mut answers = collects.lock().unwrap();
        if answers.len() > 1 {
            answers.remove(0)
        } else {
            answers[0].clone()
        }
    } else {
        json!({})
    };
    let body = answer.to_string();
    socket
        .write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await?;
    socket.shutdown().await
}

/// The key the Mac put in the QR's fragment, as the approving device reads it.
fn key_of(qr: &str) -> Vec<u8> {
    let url = url::Url::parse(qr).unwrap();
    let fragment: Vec<(String, String)> =
        url::form_urlencoded::parse(url.fragment().unwrap().as_bytes())
            .into_owned()
            .collect();
    assert_eq!(fragment[0], ("r".to_string(), "link-1".to_string()));
    assert_eq!(fragment[1].0, "k");
    URL_SAFE_NO_PAD.decode(&fragment[1].1).unwrap()
}

fn approved(proof: &str, fingerprint: &str) -> Value {
    json!({
        "state": "approved",
        "token": { "token": TOKEN, "endpointId": "endpoint-1", "policy": { "stay": "12h", "stepUp": "10m" } },
        "identity": { "fingerprint": fingerprint, "proof": proof },
    })
}

fn vouch(hub: &Hub, qr: &str) {
    let fingerprint = &hub.identity.fingerprint;
    let proof = URL_SAFE_NO_PAD.encode(hmac(&key_of(qr), fingerprint.as_bytes()));
    hub.answer_collects(vec![approved(&proof, fingerprint)]);
}

#[tokio::test]
async fn dropping_a_waiting_link_cancels_the_request_and_stops_polls() {
    let hub = Hub::start(Identity::new()).await;
    let link = hub
        .client()
        .start_link("North Annex Mac".into(), None)
        .await
        .unwrap();
    let waiting = {
        let link = link.clone();
        tokio::spawn(async move { link.collect_until_approved(20).await })
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while hub.polls().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the first poll reached the hub");
    waiting.abort();
    assert!(waiting.await.unwrap_err().is_cancelled());
    let cancelled = tokio::time::timeout(Duration::from_secs(2), async {
        while !hub
            .seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.target.ends_with("/cancel"))
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(
        cancelled.is_ok(),
        "dropping the waiting future never cancelled it, and {} polls reached the hub",
        hub.polls().len()
    );
    drop(link);
    tokio::time::sleep(Duration::from_millis(60)).await;
    let requests = hub.seen.lock().unwrap();
    let cancel = requests
        .iter()
        .position(|r| r.target.ends_with("/cancel"))
        .unwrap_or_else(|| {
            panic!(
                "dropping the link never cancelled it, and {} polls reached the hub",
                requests
                    .iter()
                    .filter(|r| r.target.ends_with("/collect"))
                    .count()
            )
        });
    assert_eq!(requests[cancel].body, json!({ "secret": SECRET }));
    assert!(!requests[cancel].authorization);
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.target.ends_with("/cancel"))
            .count(),
        1
    );
    assert!(
        requests[cancel + 1..]
            .iter()
            .all(|r| !r.target.ends_with("/collect"))
    );
}

#[tokio::test]
async fn dropping_a_link_before_polling_cancels_the_request() {
    let hub = Hub::start(Identity::new()).await;
    let link = hub
        .client()
        .start_link("North Annex Mac".into(), None)
        .await
        .unwrap();
    drop(link);
    tokio::time::timeout(Duration::from_secs(2), async {
        while !hub
            .seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.target.ends_with("/cancel"))
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("dropping the unpolled link reached the hub");
    assert!(hub.polls().is_empty());
}

#[tokio::test]
async fn cancelling_a_waiting_link_stops_polling_and_ends_the_request() {
    let hub = Hub::start(Identity::new()).await;
    let link = hub
        .client()
        .start_link("North Annex Mac".into(), None)
        .await
        .unwrap();
    let waiting = {
        let link = link.clone();
        tokio::spawn(async move { link.collect_until_approved(20).await })
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while hub.polls().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the first poll reached the hub");
    link.cancel().await.unwrap();
    link.cancel().await.unwrap();
    assert!(matches!(waiting.await.unwrap(), Err(LinkError::Cancelled)));
    assert!(matches!(
        link.collect_until_approved(20).await,
        Err(LinkError::Cancelled)
    ));
    tokio::time::sleep(Duration::from_millis(60)).await;
    let requests = hub.seen.lock().unwrap();
    let cancel = requests
        .iter()
        .filter(|r| r.target.ends_with("/cancel"))
        .collect::<Vec<_>>();
    assert_eq!(cancel.len(), 1);
    assert_eq!(cancel[0].body, json!({ "secret": SECRET }));
    assert!(!cancel[0].authorization);
    assert!(requests.last().unwrap().target.ends_with("/cancel"));
}

#[tokio::test]
async fn a_vouch_cannot_roll_back_the_same_identity_statement() {
    let hub = Hub::start(Identity::new()).await;
    let client = hub.client();
    let newer = hub.identity.pin(&hub.origin, 2, None);
    client.set_hub_pin(newer.clone()).unwrap();
    let link = client
        .start_link("North Annex Mac".into(), None)
        .await
        .unwrap();
    vouch(&hub, &link.qr_url());
    assert!(
        matches!(link.collect_until_approved(10).await,
        Err(LinkError::IdentityMismatch { pinned, presented })
            if pinned == hub.identity.fingerprint && presented == hub.identity.fingerprint),
        "the hub proved the right key but supplied an older statement"
    );
    assert_eq!(client.hub_pin(), Some(newer));
}

#[tokio::test]
async fn a_vouch_recovers_from_an_old_identity_and_tls_pin() {
    let (tls, verifier) = tls();
    let hub = Hub::listen(Identity::new(), Some(tls)).await;
    let client = HubClient::with_verifier(
        hub.origin.clone(),
        None,
        Backoff {
            initial: Duration::from_millis(20),
            max: Duration::from_millis(40),
        },
        verifier,
    )
    .unwrap();
    let stale_spki = URL_SAFE_NO_PAD.encode([7; 32]);
    let old = Identity::new().pin(&hub.origin, 2, Some(&stale_spki));
    client.set_hub_pin(old.clone()).unwrap();
    assert!(
        client.check_hub_identity().await.is_err(),
        "ordinary identity checks stop at the old pin"
    );
    assert_eq!(client.hub_pin(), Some(old));

    let link = client
        .start_link("North Annex Mac".into(), None)
        .await
        .expect("a link can start after a TLS and identity mismatch");
    vouch(&hub, &link.qr_url());
    let signed = link.collect_until_approved(10).await.unwrap();
    assert_eq!(signed.exchange().token(), TOKEN);
    assert_eq!(signed.pin(), hub.identity.pin(&hub.origin, 0, None));
    assert_eq!(client.hub_pin(), Some(signed.pin()));
    assert!(hub.seen.lock().unwrap().iter().all(|r| !r.authorization));
}

#[tokio::test]
async fn a_vouch_never_moves_the_old_bearer_to_the_new_key() {
    let hub = Hub::start(Identity::new()).await;
    let client = hub.client();
    let old = Identity::new().pin(&hub.origin, 2, None);
    client.set_hub_pin(old.clone()).unwrap();
    client
        .set_device_token("fixture-earlier-bearer".into())
        .unwrap();
    let link = client
        .start_link("North Annex Mac".into(), None)
        .await
        .unwrap();
    vouch(&hub, &link.qr_url());
    let signed = link.collect_until_approved(10).await.unwrap();
    assert_eq!(client.hub_pin(), Some(old));
    assert!(client.get("/api/cockpit/sidebar".into()).await.is_err());
    assert!(hub.seen.lock().unwrap().iter().all(|r| !r.authorization));

    let recovered = hub.client();
    recovered.set_hub_pin(signed.pin()).unwrap();
    recovered
        .set_device_token(signed.exchange().token())
        .unwrap();
    assert!(recovered.get("/api/cockpit/sidebar".into()).await.is_ok());
    assert!(hub.seen.lock().unwrap().last().unwrap().authorization);
}

#[tokio::test]
async fn start_and_collect_until_approved() {
    let hub = Hub::start(Identity::new()).await;
    let client = hub.client();
    let link = client
        .start_link("North Annex Mac".into(), Some("install-north-annex".into()))
        .await
        .unwrap();

    // What the Mac shows, and what it sent: no token, the name and the install id.
    assert_eq!(link.code(), "424242");
    assert_eq!(link.expires_at(), "2099-01-01T00:00:00Z");
    let qr = link.qr_url();
    assert!(
        qr.starts_with(&format!("{}/link#r=link-1&k=", hub.origin)),
        "{qr}"
    );
    let key = key_of(&qr);
    assert_eq!(key.len(), 16);
    assert_ne!(
        key_of(
            &client
                .start_link("Other".into(), None)
                .await
                .unwrap()
                .qr_url()
        ),
        key,
        "k is fresh each time"
    );
    let started = hub.seen.lock().unwrap()[0].clone();
    assert_eq!(
        (
            started.method.as_str(),
            started.target.as_str(),
            started.authorization,
            started.body
        ),
        (
            "POST",
            "/api/cockpit/auth/link",
            false,
            json!({ "deviceName": "North Annex Mac", "installId": "install-north-annex" })
        )
    );
    assert_eq!(
        hub.seen.lock().unwrap()[1].body,
        json!({ "deviceName": "Other" })
    );

    // Two waiting answers, then the approval the phone vouched for, under this key.
    let fingerprint = hub.identity.fingerprint.clone();
    let proof = URL_SAFE_NO_PAD.encode(hmac(&key, fingerprint.as_bytes()));
    hub.answer_collects(vec![
        json!({ "state": "waiting", "token": null }),
        json!({ "state": "waiting", "token": null }),
        approved(&proof, &fingerprint),
    ]);
    let signed = link.collect_until_approved(10).await.unwrap();

    assert_eq!(signed.exchange().token(), TOKEN);
    assert_eq!(signed.exchange().endpoint_id(), "endpoint-1");
    assert_eq!(signed.exchange().policy().step_up, "10m");
    let pin = signed.pin();
    assert_eq!(pin.fingerprint, fingerprint);
    assert_eq!(pin.public_key, hub.identity.public);
    let polls = hub.polls();
    assert_eq!(polls.len(), 3, "it asked until the third answer");
    assert!(
        polls
            .iter()
            .all(|p| !p.authorization && p.body == json!({ "secret": SECRET }))
    );
    // The identity was proved after the approval, before the token was kept, and no request carried the token.
    let order: Vec<String> = hub
        .seen
        .lock()
        .unwrap()
        .iter()
        .map(|s| s.target.split('?').next().unwrap().to_string())
        .collect();
    assert_eq!(order.last().unwrap(), "/api/cockpit/identity");
    assert!(hub.seen.lock().unwrap().iter().all(|s| !s.authorization));
    // In memory only: nothing prints it, and the client did not install it.
    let shown = format!("{signed:?} {link:?} {:?}", signed.exchange());
    assert!(!shown.contains(TOKEN) && !shown.contains(SECRET), "{shown}");
}

/// What the case is called, what the hub answers to the Mac's key, and the error that must come back.
type Case<'a> = (&'a str, Box<dyn Fn(&[u8]) -> Value + 'a>, &'a str);

#[tokio::test]
async fn a_vouch_that_fails_gives_no_token() {
    let hub = Hub::start(Identity::new()).await;
    let other = Identity::new();
    let fingerprint = hub.identity.fingerprint.clone();
    let cases: Vec<Case> = vec![
        (
            "a wrong HMAC",
            Box::new(|_| {
                approved(
                    &URL_SAFE_NO_PAD.encode([9u8; 32]),
                    &hub.identity.fingerprint,
                )
            }),
            "NotVouched",
        ),
        (
            "a proof over another key",
            {
                let fp = fingerprint.clone();
                Box::new(move |key| {
                    approved(
                        &URL_SAFE_NO_PAD.encode(hmac(&[key, b"x"].concat(), fp.as_bytes())),
                        &fp,
                    )
                })
            },
            "NotVouched",
        ),
        (
            "no identity at all",
            Box::new(
                |_| json!({ "state": "approved", "token": { "token": TOKEN, "endpointId": "endpoint-1", "policy": { "stay": "12h", "stepUp": "10m" } } }),
            ),
            "NotVouched",
        ),
        (
            "a fingerprint this hub does not prove",
            {
                let fp = other.fingerprint.clone();
                Box::new(move |key| {
                    approved(&URL_SAFE_NO_PAD.encode(hmac(key, fp.as_bytes())), &fp)
                })
            },
            "IdentityMismatch",
        ),
        (
            "denied",
            Box::new(|_| json!({ "state": "denied", "token": null })),
            "Denied",
        ),
        (
            "expired",
            Box::new(|_| json!({ "state": "expired", "token": null })),
            "Expired",
        ),
        (
            "cancelled",
            Box::new(|_| json!({ "state": "cancelled", "token": null })),
            "Cancelled",
        ),
        (
            "collected already",
            Box::new(|_| json!({ "state": "collected", "token": null })),
            "Collected",
        ),
    ];
    for (what, answer, expected) in cases {
        let link = hub
            .client()
            .start_link("North Annex Mac".into(), None)
            .await
            .unwrap();
        hub.answer_collects(vec![answer(&key_of(&link.qr_url()))]);
        let error = link
            .collect_until_approved(10)
            .await
            .err()
            .unwrap_or_else(|| panic!("{what} gave a token"));
        let name = match &error {
            LinkError::NotVouched => "NotVouched",
            LinkError::IdentityMismatch { pinned, presented } => {
                assert_eq!(
                    (pinned, presented),
                    (&other.fingerprint, &fingerprint),
                    "{what}"
                );
                "IdentityMismatch"
            }
            LinkError::Denied => "Denied",
            LinkError::Expired => "Expired",
            LinkError::Cancelled => "Cancelled",
            LinkError::Collected => "Collected",
            LinkError::Unavailable => "Unavailable",
        };
        assert_eq!(name, expected, "{what}");
        assert!(!format!("{error:?} {error}").contains(TOKEN), "{what}");
    }
}

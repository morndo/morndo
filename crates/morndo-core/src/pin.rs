//! The hub's identity key and the TLS keys it signs (S8 amendment, H50 and H52; ADR-0004 decision 2, ADR-0051
//! decision 7).
//!
//! A pin is the hub's Ed25519 identity key and the newest statement of the TLS keys that key signed for this origin.
//! The client proves the key (`GET /api/cockpit/identity` with a fresh nonce) before anything carries the token, a
//! registration or a code, and before each feed or relay connection (client.rs). Every TLS connection keeps the
//! platform's certificate check, then, when the statement lists keys, refuses a certificate whose key it does not
//! list, in the handshake (`PinVerifier`). A refused key is not the end: the client fetches the newest statement
//! without the token and keeps it when the pinned key signed a higher version that lists the key (H52).
//!
//! Ed25519 is checked with the crypto provider rustls already uses here (aws-lc-rs), so no other crypto crate is added.

use std::fmt;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{CertificateError, DigitallySignedStruct, DistinguishedName, SignatureScheme};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Origin;

/// Where the hub proves its key, under the cockpit's root.
pub(crate) const IDENTITY_PATH: &str = "/api/cockpit/identity";
const PROOF_PREFIX: &[u8] = b"morndo-hub-identity:";
const STATEMENT_PREFIX: &[u8] = b"morndo-hub-tls-keys:";

/// What the Mac keeps per hub origin, beside the token: the hub's identity key and the newest statement of TLS keys it
/// signed. Every field is as the hub sent it: the key, the statement's bytes and both signatures in base64url, the
/// fingerprint in lowercase hex (SHA-256 of the key, the console's fingerprint).
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HubPin {
    pub public_key: String,
    pub fingerprint: String,
    pub statement: String,
    pub statement_signature: String,
}

/// A pin whose signatures, fingerprint and origin were checked.
#[derive(Clone)]
pub(crate) struct Pinned {
    public_key: Vec<u8>,
    pub(crate) fingerprint: String,
    statement: Vec<u8>,
    signature: Vec<u8>,
    pub(crate) version: u64,
    /// (SPKI SHA-256 in base64url, until), sorted.
    keys: Vec<(String, String)>,
}

/// The hub showed another key than the pinned one, or could not prove it. `pinned` is the pinned fingerprint (empty
/// before any pin); `presented` the fingerprint the hub showed, or, for a TLS key the statement does not list, that
/// key's SPKI SHA-256 in base64url (empty when the answer named none).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Mismatch {
    pub pinned: String,
    pub presented: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    public_key: String,
    fingerprint: String,
    proof: String,
    statement: String,
    statement_signature: String,
}

#[derive(Deserialize)]
struct Statement {
    origin: String,
    version: u64,
    keys: Vec<Key>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Key {
    spki_sha256: String,
    until: String,
}

impl Pinned {
    /// A stored pin, checked as an answer is: its own signature, its fingerprint, and this client's origin.
    pub(crate) fn from_pin(pin: &HubPin, origin: &Origin) -> Result<Pinned, Mismatch> {
        let refused = || Mismatch {
            pinned: pin.fingerprint.clone(),
            presented: String::new(),
        };
        let public_key = decode(&pin.public_key)
            .filter(|key| key.len() == 32)
            .ok_or_else(refused)?;
        let fingerprint = fingerprint_of(&public_key);
        if fingerprint != pin.fingerprint {
            return Err(refused());
        }
        let statement = decode(&pin.statement).ok_or_else(refused)?;
        let signature = decode(&pin.statement_signature).ok_or_else(refused)?;
        Pinned::signed(public_key, fingerprint, statement, signature, origin).ok_or_else(refused)
    }

    /// The statement, if the key signed it for this origin.
    fn signed(
        public_key: Vec<u8>,
        fingerprint: String,
        statement: Vec<u8>,
        signature: Vec<u8>,
        origin: &Origin,
    ) -> Option<Pinned> {
        if !ed25519(
            &public_key,
            &[STATEMENT_PREFIX, &statement].concat(),
            &signature,
        ) {
            return None;
        }
        let parsed: Statement = serde_json::from_slice(&statement).ok()?;
        // The statement's origin scopes its TLS keys: a hub reached at another address (an alias, a second door) lists
        // none for it, and its identity proof is all the pin has to check there.
        if !parsed.keys.is_empty() && url::Url::parse(&parsed.origin).ok()?.origin() != *origin {
            return None;
        }
        let mut keys: Vec<(String, String)> = parsed
            .keys
            .into_iter()
            .map(|key| (key.spki_sha256, key.until))
            .collect();
        keys.sort();
        Some(Pinned {
            public_key,
            fingerprint,
            statement,
            signature,
            version: parsed.version,
            keys,
        })
    }

    pub(crate) fn hub_pin(&self) -> HubPin {
        HubPin {
            public_key: URL_SAFE_NO_PAD.encode(&self.public_key),
            fingerprint: self.fingerprint.clone(),
            statement: URL_SAFE_NO_PAD.encode(&self.statement),
            statement_signature: URL_SAFE_NO_PAD.encode(&self.signature),
        }
    }

    /// Whether the statement lists this TLS key (SPKI SHA-256, base64url) and the key is not past its `until`.
    pub(crate) fn lists(&self, spki: &str) -> bool {
        let now = now_seconds();
        self.keys
            .iter()
            .any(|(listed, until)| listed == spki && until_after(until, now))
    }
}

/// The hub's answer to an identity check with `nonce`, against the pin (or, with none yet, against itself: the pin a
/// first sign-in keeps). Another key, a proof over another nonce, a statement with another signer, for another origin
/// or of a lower version, or the same version with other keys: a mismatch. A higher version is the one to keep.
pub(crate) fn check_answer(
    body: &[u8],
    nonce: &[u8],
    pinned: Option<&Pinned>,
    origin: &Origin,
) -> Result<Pinned, Mismatch> {
    let mismatch = |presented: &str| Mismatch {
        pinned: pinned
            .map(|pin| pin.fingerprint.clone())
            .unwrap_or_default(),
        presented: presented.to_string(),
    };
    let answer: Answer = serde_json::from_slice(body).map_err(|_| mismatch(""))?;
    let public_key = decode(&answer.public_key)
        .filter(|key| key.len() == 32)
        .ok_or_else(|| mismatch(&answer.fingerprint))?;
    let fingerprint = fingerprint_of(&public_key);
    if answer.fingerprint != fingerprint || pinned.is_some_and(|pin| pin.fingerprint != fingerprint)
    {
        return Err(mismatch(&fingerprint));
    }
    let proof = decode(&answer.proof).ok_or_else(|| mismatch(&fingerprint))?;
    if !ed25519(&public_key, &[PROOF_PREFIX, nonce].concat(), &proof) {
        return Err(mismatch(&fingerprint));
    }
    let statement = decode(&answer.statement).ok_or_else(|| mismatch(&fingerprint))?;
    let signature = decode(&answer.statement_signature).ok_or_else(|| mismatch(&fingerprint))?;
    let next = Pinned::signed(
        public_key,
        fingerprint.clone(),
        statement,
        signature,
        origin,
    )
    .ok_or_else(|| mismatch(&fingerprint))?;
    match pinned {
        Some(pin) if next.version < pin.version => Err(mismatch(&fingerprint)),
        Some(pin) if next.version == pin.version && next.keys != pin.keys => {
            Err(mismatch(&fingerprint))
        }
        Some(pin) if next.version == pin.version => Ok(pin.clone()),
        _ => Ok(next),
    }
}

/// The pin a client and its TLS verifier share, and the last TLS key the verifier refused.
#[derive(Default)]
pub(crate) struct PinState {
    pinned: RwLock<Option<Pinned>>,
    /// How many handshakes the pin refused, and the last refused key's SPKI SHA-256.
    refused: Mutex<(u64, Option<String>)>,
}

impl PinState {
    pub(crate) fn current(&self) -> Option<Pinned> {
        self.pinned.read().expect("pin lock").clone()
    }

    /// Replaces the pin (the app hands over its stored one).
    pub(crate) fn set(&self, pinned: Pinned) {
        *self.pinned.write().expect("pin lock") = Some(pinned);
    }

    /// Keeps what an identity check proved: the first pin, or a higher version of the statement. Never another key or
    /// an older statement.
    pub(crate) fn keep(&self, next: Pinned) {
        let mut pinned = self.pinned.write().expect("pin lock");
        let newer = match pinned.as_ref() {
            None => true,
            Some(pin) => pin.fingerprint == next.fingerprint && next.version > pin.version,
        };
        if newer {
            *pinned = Some(next);
        }
    }

    /// The TLS keys still good, when the statement lists any: a statement whose keys are all past their `until` gives
    /// an empty list, which refuses every key, and never "no keys", which would let every key through.
    fn listed(&self) -> Option<Vec<String>> {
        let pinned = self.pinned.read().expect("pin lock");
        let keys = &pinned.as_ref()?.keys;
        let now = now_seconds();
        (!keys.is_empty()).then(|| {
            keys.iter()
                .filter(|(_, until)| until_after(until, now))
                .map(|(spki, _)| spki.clone())
                .collect()
        })
    }

    fn refuse(&self, spki: String) {
        let mut refused = self.refused.lock().expect("refusal lock");
        refused.0 += 1;
        refused.1 = Some(spki);
    }

    /// A mark to compare with after a request.
    pub(crate) fn refusals(&self) -> u64 {
        self.refused.lock().expect("refusal lock").0
    }

    /// The key the pin refused since `mark`, if it refused one.
    pub(crate) fn refused_since(&self, mark: u64) -> Option<String> {
        let refused = self.refused.lock().expect("refusal lock");
        if refused.0 > mark {
            refused.1.clone()
        } else {
            None
        }
    }
}

/// A certificate check that keeps the inner verifier's verdict (the platform's in the app), then refuses a key the
/// pinned statement does not list. It narrows and never widens: with no pin, or a statement that lists no key, the
/// inner verdict stands alone.
pub(crate) struct PinVerifier {
    inner: Arc<dyn ServerCertVerifier>,
    state: Arc<PinState>,
}

impl PinVerifier {
    pub(crate) fn new(inner: Arc<dyn ServerCertVerifier>, state: Arc<PinState>) -> Self {
        Self { inner, state }
    }
}

impl fmt::Debug for PinVerifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinVerifier")
            .field("inner", &self.inner)
            .finish_non_exhaustive()
    }
}

impl ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verified = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        let Some(listed) = self.state.listed() else {
            return Ok(verified);
        };
        let spki = ParsedCertificate::try_from(end_entity)?.subject_public_key_info();
        let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(spki.as_ref()));
        if listed.contains(&hash) {
            return Ok(verified);
        }
        self.state.refuse(hash);
        Err(rustls::Error::InvalidCertificate(
            CertificateError::ApplicationVerificationFailure,
        ))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }

    fn root_hint_subjects(&self) -> Option<&[DistinguishedName]> {
        self.inner.root_hint_subjects()
    }
}

/// The crypto provider reqwest falls back to here (aws-lc-rs).
pub(crate) fn provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    PROVIDER
        .get_or_init(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .clone()
}

/// Today's certificate check: the platform's (rustls-platform-verifier, as reqwest builds it by default).
pub(crate) fn platform_verifier() -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    Ok(Arc::new(rustls_platform_verifier::Verifier::new(
        provider(),
    )?))
}

/// A client TLS configuration around `verifier`, as reqwest builds its own (safe default versions, SNI on), with the
/// ALPN protocols the connection may speak.
pub(crate) fn tls_config(
    verifier: Arc<dyn ServerCertVerifier>,
    alpn: &[&[u8]],
) -> Result<rustls::ClientConfig, rustls::Error> {
    let mut config = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    config.alpn_protocols = alpn.iter().map(|protocol| protocol.to_vec()).collect();
    Ok(config)
}

fn ed25519(public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    provider()
        .signature_verification_algorithms
        .mapping
        .iter()
        .find(|(scheme, _)| *scheme == SignatureScheme::ED25519)
        .and_then(|(_, algorithms)| algorithms.first())
        .is_some_and(|algorithm| {
            algorithm
                .verify_signature(public_key, message, signature)
                .is_ok()
        })
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            i64::try_from(since.as_secs()).unwrap_or(i64::MAX)
        })
}

/// Whether the RFC 3339 time `until` is after `now` (seconds since the epoch). A time that cannot be read is past.
fn until_after(until: &str, now: i64) -> bool {
    epoch_seconds(until).is_some_and(|at| at > now)
}

/// Seconds since the epoch of an RFC 3339 time, "2099-12-01T00:00:00Z" (a fraction of a second and a numeric offset are
/// accepted; nothing else is).
fn epoch_seconds(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let number = |from: usize, to: usize| -> Option<i64> {
        let digits = text.get(from..to)?;
        digits
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| digits.parse().ok())?
    };
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut at = 19;
    if bytes[at] == b'.' {
        at += 1;
        let start = at;
        while bytes.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        if at == start {
            return None;
        }
    }
    let offset = match text.get(at..)? {
        "Z" | "z" => 0,
        rest if rest.len() == 6
            && matches!(rest.as_bytes()[0], b'+' | b'-')
            && rest.as_bytes()[3] == b':' =>
        {
            let minutes = number(at + 1, at + 3)? * 60 + number(at + 4, at + 6)?;
            if rest.starts_with('-') {
                -minutes
            } else {
                minutes
            }
        }
        _ => return None,
    };
    // Days from 1970-01-01 (Howard Hinnant's civil-date algorithm).
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second - offset * 60)
}

fn decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// SHA-256 of the raw key, in lowercase hex: the console's fingerprint (`apps/hub/src/adapters/identity.ts`).
fn fingerprint_of(public_key: &[u8]) -> String {
    Sha256::digest(public_key)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_signature_over_another_message_or_by_another_key_does_not_verify() {
        // RFC 8032 section 7.1, test 1: the empty message.
        let key = decode_hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        let signature = decode_hex(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        );
        assert!(ed25519(&key, b"", &signature));
        assert!(!ed25519(&key, b"x", &signature));
        let mut other = key.clone();
        other[0] ^= 1;
        assert!(!ed25519(&other, b"", &signature));
        assert!(!ed25519(&key[..31], b"", &signature));
    }

    #[test]
    fn rfc_3339_times_read_as_seconds_since_the_epoch() {
        assert_eq!(epoch_seconds("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(epoch_seconds("2000-03-01T00:00:00Z"), Some(951_868_800));
        assert_eq!(
            epoch_seconds("2026-12-02T01:02:03.456Z"),
            Some(1_796_173_323)
        );
        assert_eq!(
            epoch_seconds("2026-12-02T02:02:03+01:00"),
            Some(1_796_173_323)
        );
        for bad in [
            "",
            "2026-12-02",
            "2026-13-02T00:00:00Z",
            "2026-12-02T00:00:00",
            "soon",
        ] {
            assert_eq!(epoch_seconds(bad), None, "{bad}");
        }
        assert!(!until_after("garbage", 0));
    }

    fn decode_hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }
}

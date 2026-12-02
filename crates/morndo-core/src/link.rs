//! The Mac signs in by a link request (S8b, H23 as amended by H51): the core starts it with no token, hands the app the
//! code and the QR address to show (the address carries a fresh `k=` in its fragment, which no server sees), and polls
//! collect until a signed-in device approves. The approving device vouches for the hub identity it pinned, with an HMAC
//! of its fingerprint under `k`. The token is kept only if that HMAC matches and the hub then proves that same key; it
//! reaches the caller in memory and is written nowhere.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::AtomicI64;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::auth::TokenExchange;
use crate::client::Config;
use crate::error::HubError;
use crate::pin::HubPin;
use crate::runtime;

/// A link request lives ten minutes at the hub; the core stops asking a little after.
const LINK_LIFE: Duration = Duration::from_secs(11 * 60);
/// How often the identity proof is asked again when the network failed after the token was already handed over.
const PROOF_TRIES: u32 = 4;

/// Why a link sign-in ended without a token the Mac may keep.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum LinkError {
    /// The signed-in device refused, or typed a wrong code: the request ended.
    #[error("the sign-in was refused on the other device")]
    Denied,
    /// The request ran out, or the hub no longer knows it.
    #[error("the sign-in request ran out")]
    Expired,
    /// The request was cancelled.
    #[error("the sign-in request was cancelled")]
    Cancelled,
    /// The answer was already given once, to this or another asker.
    #[error("the sign-in was already collected")]
    Collected,
    /// The approval did not carry the hub identity the approving device vouched for under this Mac's key, so the token
    /// was not kept.
    #[error("the approving device did not vouch for the hub's identity")]
    NotVouched,
    /// The hub does not prove the identity key the approving device vouched for. `pinned` is that key's fingerprint,
    /// `presented` the one the hub showed (empty when it showed none): the token was not kept.
    #[error("the hub did not prove the identity key the approving device vouched for")]
    IdentityMismatch { pinned: String, presented: String },
    /// The hub could not be reached or answered something unreadable.
    #[error("the hub could not be reached for the sign-in")]
    Unavailable,
}

/// What the Mac holds while it waits: the secret and the key stay here, in memory.
pub(crate) struct Inner {
    pub(crate) config: Arc<Config>,
    pub(crate) offset: Arc<AtomicI64>,
    pub(crate) id: String,
    pub(crate) secret: String,
    pub(crate) key: [u8; 16],
    pub(crate) code: String,
    pub(crate) qr: String,
    pub(crate) expires_at: String,
}

/// A link sign-in that was started: show its code and QR address, then wait for the approval.
#[derive(uniffi::Object)]
pub struct LinkSignIn {
    request: Arc<Request>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Waiting,
    Polling,
    Finished,
    Cancelling,
    Cancelled(bool),
}

struct Request {
    inner: Inner,
    phase: watch::Sender<Phase>,
}

impl Request {
    fn transition(&self, from: Phase, to: Phase) -> bool {
        self.phase.send_if_modified(|phase| {
            if *phase != from {
                return false;
            }
            *phase = to;
            true
        })
    }

    fn cancel(self: &Arc<Self>) {
        if self.transition(Phase::Waiting, Phase::Cancelling)
            || self.transition(Phase::Polling, Phase::Cancelling)
        {
            let request = self.clone();
            runtime().spawn(async move {
                let inner = &request.inner;
                let sent = inner
                    .config
                    .send_link(
                        &format!("/api/cockpit/auth/link/{}/cancel", inner.id),
                        json!({ "secret": inner.secret }).to_string(),
                        inner.offset.clone(),
                    )
                    .await;
                let ended = matches!(
                    sent,
                    Ok(_)
                        | Err(HubError::Http {
                            status: 404 | 409,
                            ..
                        })
                );
                request.phase.send_replace(Phase::Cancelled(ended));
            });
        }
    }
}

impl LinkSignIn {
    pub(crate) fn new(inner: Inner) -> Self {
        Self {
            request: Arc::new(Request {
                inner,
                phase: watch::Sender::new(Phase::Waiting),
            }),
        }
    }
}

// The task on the core's runtime must stop even if the caller drops the future while retaining the link object.
struct CancelOnDrop(Arc<Request>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl Drop for LinkSignIn {
    fn drop(&mut self) {
        self.request.cancel();
    }
}

impl fmt::Debug for LinkSignIn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkSignIn").finish_non_exhaustive()
    }
}

#[uniffi::export]
impl LinkSignIn {
    /// Six digits the person types on the approving device.
    pub fn code(&self) -> String {
        self.request.inner.code.clone()
    }

    /// The address to draw as a QR: the hub's approve page, with this request's id and this Mac's key in its fragment.
    pub fn qr_url(&self) -> String {
        self.request.inner.qr.clone()
    }

    /// When the request stops working, as the hub said it.
    pub fn expires_at(&self) -> String {
        self.request.inner.expires_at.clone()
    }

    /// Stops polling and waits for the hub to end this request. A completed request needs no further cancel.
    pub async fn cancel(&self) -> Result<(), LinkError> {
        let mut phase = self.request.phase.subscribe();
        self.request.cancel();
        let ended = phase
            .wait_for(|p| matches!(p, Phase::Finished | Phase::Cancelled(_)))
            .await
            .map_err(|_| LinkError::Unavailable)?;
        match *ended {
            Phase::Cancelled(false) => Err(LinkError::Unavailable),
            _ => Ok(()),
        }
    }

    /// Asks the hub every `poll_millis` until the request is answered. On approval, the token is returned only if the
    /// approving device's HMAC under this Mac's key matches and the hub proves the key it vouched for; the pin to keep
    /// goes with it. A tokenless client also keeps the proved pin.
    pub async fn collect_until_approved(
        &self,
        poll_millis: u64,
    ) -> Result<Arc<LinkSignedIn>, LinkError> {
        let request = self.request.clone();
        if !request.transition(Phase::Waiting, Phase::Polling) {
            return Err(match *request.phase.borrow() {
                Phase::Cancelling | Phase::Cancelled(_) => LinkError::Cancelled,
                _ => LinkError::Collected,
            });
        }
        let _cancel_on_drop = CancelOnDrop(request.clone());
        runtime()
            .spawn(async move {
                let mut phase = request.phase.subscribe();
                let result = tokio::select! {
                    biased;
                    _ = phase.wait_for(|p| matches!(p, Phase::Cancelling | Phase::Cancelled(_))) => return Err(LinkError::Cancelled),
                    result = collect(&request, Duration::from_millis(poll_millis)) => result,
                };
                if matches!(result, Err(LinkError::Denied | LinkError::Expired | LinkError::Cancelled | LinkError::Collected)) {
                    if !request.transition(Phase::Polling, Phase::Finished) {
                        return Err(LinkError::Cancelled);
                    }
                } else if matches!(*request.phase.borrow(), Phase::Cancelling | Phase::Cancelled(_)) {
                    return Err(LinkError::Cancelled);
                }
                result
            })
            .await
            .map_err(|_| LinkError::Unavailable)?
    }
}

/// A Mac signed in by link request: the device token and the hub identity to keep with it.
#[derive(uniffi::Object)]
pub struct LinkSignedIn {
    exchange: Arc<TokenExchange>,
    pin: HubPin,
}

impl fmt::Debug for LinkSignedIn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkSignedIn").finish_non_exhaustive()
    }
}

#[uniffi::export]
impl LinkSignedIn {
    pub fn exchange(&self) -> Arc<TokenExchange> {
        self.exchange.clone()
    }

    pub fn pin(&self) -> HubPin {
        self.pin.clone()
    }
}

/// The hub's answer to collect.
#[derive(Deserialize)]
struct State {
    state: String,
    token: Option<Value>,
    identity: Option<Vouch>,
}

#[derive(Deserialize)]
struct Vouch {
    fingerprint: String,
    proof: String,
}

async fn collect(request: &Request, every: Duration) -> Result<Arc<LinkSignedIn>, LinkError> {
    let inner = &request.inner;
    let path = format!("/api/cockpit/auth/link/{}/collect", inner.id);
    let body = json!({ "secret": inner.secret }).to_string();
    let deadline = Instant::now() + LINK_LIFE;
    loop {
        if Instant::now() > deadline {
            return Err(LinkError::Expired);
        }
        match inner
            .config
            .send_link(&path, body.clone(), inner.offset.clone())
            .await
        {
            Ok(bytes) => {
                let answer: State =
                    serde_json::from_slice(&bytes).map_err(|_| LinkError::Unavailable)?;
                match answer.state.as_str() {
                    "approved" => return keep(request, answer, every).await,
                    "denied" => return Err(LinkError::Denied),
                    "expired" => return Err(LinkError::Expired),
                    "cancelled" => return Err(LinkError::Cancelled),
                    "collected" => return Err(LinkError::Collected),
                    // Waiting, or a state this build does not know: ask again.
                    _ => {}
                }
            }
            // The hub no longer knows the request, or this secret.
            Err(HubError::Http { status: 404, .. }) => return Err(LinkError::Expired),
            // Held for an update, limited, or not reachable: the person is still looking at the code.
            Err(HubError::Http {
                status: 429 | 500..=599,
                ..
            })
            | Err(HubError::Network { .. }) => {}
            Err(_) => return Err(LinkError::Unavailable),
        }
        tokio::time::sleep(every).await;
    }
}

/// The token came once. Keep it only if the approving device vouched for a key, under this Mac's `k`, and the hub proves
/// that key.
async fn keep(
    request: &Request,
    answer: State,
    every: Duration,
) -> Result<Arc<LinkSignedIn>, LinkError> {
    let inner = &request.inner;
    let (Some(token), Some(vouch)) = (answer.token, answer.identity) else {
        return Err(LinkError::NotVouched);
    };
    let well_formed = vouch.fingerprint.len() == 64
        && vouch
            .fingerprint
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let proof = URL_SAFE_NO_PAD.decode(&vouch.proof).unwrap_or_default();
    if !well_formed
        || !same(
            &proof,
            &hmac_sha256(&inner.key, vouch.fingerprint.as_bytes()),
        )
    {
        return Err(LinkError::NotVouched);
    }
    let exchange =
        TokenExchange::decode(&serde_json::to_vec(&token).map_err(|_| LinkError::Unavailable)?)
            .map_err(|_| LinkError::Unavailable)?;
    // The answer cannot be asked for again, so a failure to reach the hub here is tried again before it is given up.
    let mut tried = 0;
    loop {
        tried += 1;
        match inner
            .config
            .prove_vouched(&vouch.fingerprint, || {
                request.transition(Phase::Polling, Phase::Finished)
            })
            .await
        {
            Ok(Some(pinned)) => {
                return Ok(Arc::new(LinkSignedIn {
                    exchange,
                    pin: pinned.hub_pin(),
                }));
            }
            Ok(None) => return Err(LinkError::Cancelled),
            Err(HubError::IdentityMismatch { pinned, presented }) => {
                return Err(LinkError::IdentityMismatch { pinned, presented });
            }
            Err(_) if tried < PROOF_TRIES => tokio::time::sleep(every).await,
            Err(_) => return Err(LinkError::Unavailable),
        }
    }
}

/// HMAC-SHA256 (RFC 2104), with the key shorter than a block.
pub(crate) fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    debug_assert!(key.len() <= 64);
    let mut block = [0u8; 64];
    block[..key.len()].copy_from_slice(key);
    let pad = |byte: u8| block.iter().map(|b| b ^ byte).collect::<Vec<u8>>();
    let inner = Sha256::digest([pad(0x36).as_slice(), message].concat());
    Sha256::digest([pad(0x5c).as_slice(), inner.as_slice()].concat()).to_vec()
}

/// Equal bytes, compared without stopping at the first difference.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::hmac_sha256;

    #[test]
    fn hmac_matches_rfc_4231_case_two() {
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }
}

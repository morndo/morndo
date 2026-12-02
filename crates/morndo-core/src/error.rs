/// What a call to the hub can come back with.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum HubError {
    /// The hub answered with an error status. `problem` is the body it sent (the cockpit's problem JSON).
    #[error("the hub answered {status}")]
    Http { status: u16, problem: Vec<u8> },
    /// The hub could not be reached, or the connection broke.
    #[error("the hub cannot be reached: {message}")]
    Network { message: String },
    /// The address given for the hub is not an http or https address.
    #[error("not a hub address: {message}")]
    InvalidUrl { message: String },
    /// The hub could not prove the identity key this Mac pinned, or showed a TLS key that key did not sign: nothing that
    /// carries the token was sent. `pinned` is the pinned key's fingerprint (empty before any pin); `presented` the
    /// fingerprint the hub showed, or, for a TLS key the pinned statement does not list, that key's SPKI SHA-256 in
    /// base64url (empty when the answer named none).
    #[error("the hub did not prove the identity key this Mac pinned")]
    IdentityMismatch { pinned: String, presented: String },
}

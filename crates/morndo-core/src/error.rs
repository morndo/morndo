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
}

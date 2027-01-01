use std::fmt::{self, Display};

#[derive(Debug)]
pub struct Fail {
    pub code: u8,
    pub why: String,
    pub join_refused: bool,
    pub retry_at: Option<u64>,
}

impl Fail {
    pub fn new(code: u8, why: impl Into<String>) -> Self {
        Self {
            code,
            why: why.into(),
            join_refused: false,
            retry_at: None,
        }
    }

    pub fn limited(retry_at: u64) -> Self {
        let mut error = Self::new(
            77,
            format!("the mailbox's daily limit was reached; retry at Unix time {retry_at}"),
        );
        error.retry_at = Some(retry_at);
        error
    }

    pub fn input(why: &str) -> Self {
        Self::new(65, why)
    }

    pub fn missing(why: &str) -> Self {
        Self::new(66, why)
    }

    pub fn refused(why: &str) -> Self {
        Self::new(67, why)
    }

    pub fn stopped() -> Self {
        Self::new(70, "letters are stopped")
    }

    pub fn disk(why: &str) -> Self {
        Self::new(74, why)
    }
}

impl Display for Fail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.why)
    }
}

pub type Result<T> = std::result::Result<T, Fail>;

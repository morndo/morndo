use std::{net::SocketAddr, path::PathBuf};

use ed25519_dalek::VerifyingKey;
use jiff::{Timestamp, civil::Time, tz::TimeZone};
use serde::Deserialize;

use crate::{Error, documents::decode};

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    pub am: Slot,
    pub pm: Slot,
    pub database: PathBuf,
    pub database_bytes: u64,
    pub work_key: String,
    pub stop_key: String,
    pub listen: SocketAddr,
    pub allowed_hosts: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            am: Slot::new("07:30", "08:30", "11:00", "11:30"),
            pm: Slot::new("15:00", "16:00", "18:30", "19:00"),
            database: "relay-data".into(),
            database_bytes: 64 * 1024 * 1024,
            work_key: String::new(),
            stop_key: String::new(),
            listen: SocketAddr::from(([127, 0, 0, 1], 8765)),
            allowed_hosts: vec!["127.0.0.1".into()],
        }
    }
}

impl Settings {
    pub fn parse(text: &str) -> Result<Self, Error> {
        let settings: Self = toml::from_str(text).map_err(|_| Error::Settings)?;
        settings.validate()?;
        Ok(settings)
    }

    pub fn keys(&self) -> Result<(VerifyingKey, VerifyingKey), Error> {
        let key = |value: &str| {
            VerifyingKey::from_bytes(&decode::<32>(value).ok_or(Error::Settings)?)
                .map_err(|_| Error::Settings)
        };
        let work = key(&self.work_key)?;
        let stop = key(&self.stop_key)?;
        if work == stop || work.is_weak() || stop.is_weak() {
            return Err(Error::Settings);
        }
        Ok((work, stop))
    }

    pub(crate) fn validate(&self) -> Result<(), Error> {
        if !self.listen.ip().is_loopback()
            || self.allowed_hosts.is_empty()
            || self.database_bytes == 0
        {
            return Err(Error::Settings);
        }
        if self.am.times()?[3] > self.pm.times()?[0] {
            return Err(Error::Settings);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub opens: String,
    pub report_until: String,
    pub question_until: String,
    pub closes: String,
}

impl Slot {
    fn new(opens: &str, report: &str, question: &str, closes: &str) -> Self {
        Self {
            opens: opens.into(),
            report_until: report.into(),
            question_until: question.into(),
            closes: closes.into(),
        }
    }

    fn times(&self) -> Result<[Time; 4], Error> {
        let parse = |value: &str| {
            let time = value.parse::<Time>().map_err(|_| Error::Settings)?;
            if value != format!("{:02}:{:02}", time.hour(), time.minute()) {
                return Err(Error::Settings);
            }
            Ok(time)
        };
        let times = [
            parse(&self.opens)?,
            parse(&self.report_until)?,
            parse(&self.question_until)?,
            parse(&self.closes)?,
        ];
        if times[0] >= times[1] || times[1] >= times[2] || times[2] >= times[3] {
            return Err(Error::Settings);
        }
        Ok(times)
    }
}

pub(crate) struct Talk {
    pub id: String,
    pub report_until: i64,
    pub question_until: i64,
}

pub(crate) fn current(settings: &Settings, now: i64) -> Result<Option<Talk>, Error> {
    let tz = TimeZone::get("Europe/Berlin").map_err(|_| Error::Settings)?;
    let timestamp = Timestamp::from_second(now).map_err(|_| Error::Settings)?;
    let day = timestamp.to_zoned_datetime(tz.clone()).date();
    for (name, slot) in [("am", &settings.am), ("pm", &settings.pm)] {
        let [open, report, question, close] = slot.times()?;
        let epoch = |time| {
            day.to_datetime(time)
                .to_zoned_datetime(tz.clone())
                .map(|zoned| zoned.timestamp().as_second())
                .map_err(|_| Error::Settings)
        };
        if now >= epoch(open)? && now < epoch(close)? {
            return Ok(Some(Talk {
                id: format!("{day}/{name}"),
                report_until: epoch(report)?,
                question_until: epoch(question)?,
            }));
        }
    }
    Ok(None)
}

pub fn talk_at(settings: &Settings, now: i64) -> Option<String> {
    current(settings, now).ok().flatten().map(|talk| talk.id)
}

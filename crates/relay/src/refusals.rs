use std::{collections::BTreeMap, sync::Mutex};

use rusqlite::{Connection, Transaction, params};
use serde::Serialize;

use crate::Error;

const HOURS: i64 = 3;
const AGENT_REASONS: &[&str] = &[
    "approval",
    "closed",
    "different_content",
    "direction",
    "full",
    "invalid_call",
    "invalid_form",
    "lease",
    "order",
    "rate_limit",
    "stale_delivery",
    "talk_closed",
    "window",
];
const HUB_REASONS: &[&str] = &["closed", "document", "internal", "lease", "old_state"];
const NOBODY_REASONS: &[&str] = &["unauthorized"];

type Counts = BTreeMap<(i64, &'static str, &'static str), i64>;

#[derive(Default)]
pub(crate) struct Refusals(Mutex<Counts>);

#[derive(Serialize)]
pub(crate) struct Total {
    hour: i64,
    who: &'static str,
    reason: &'static str,
    count: i64,
}

pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS refusals (
      slot INTEGER, who TEXT, reason TEXT, hour TEXT NOT NULL, count TEXT NOT NULL,
      PRIMARY KEY(slot,who,reason)
    ) WITHOUT ROWID;
";

fn reasons(who: &str) -> &'static [&'static str] {
    match who {
        "grok" | "asker" => AGENT_REASONS,
        "hub" => HUB_REASONS,
        "nobody" => NOBODY_REASONS,
        _ => &[],
    }
}

fn current(hour: i64, now: i64) -> bool {
    (now - (HOURS - 1)..=now).contains(&hour)
}

pub(crate) fn reserve(tx: &Transaction<'_>) -> Result<(), Error> {
    // Each slot has a fixed-size record, so counter updates cannot grow the
    // table at the database page limit.
    for slot in 0..HOURS {
        for who in ["grok", "asker", "hub", "nobody"] {
            for reason in reasons(who) {
                tx.execute(
                    "INSERT OR IGNORE INTO refusals VALUES(?1,?2,?3,printf('%020d',0),printf('%020d',0))",
                    params![slot, who, reason],
                )?;
            }
        }
    }
    Ok(())
}

pub(crate) fn import_legacy(tx: &Transaction<'_>, now: i64) -> Result<(), Error> {
    let hour = now.div_euclid(3600);
    let mut query = tx.prepare(
        "SELECT json_extract(data,'$.hour'), json_extract(data,'$.agent'),
                json_extract(data,'$.reason'), json_extract(data,'$.count')
         FROM audit WHERE refusal IS NOT NULL
           AND json_extract(data,'$.hour') BETWEEN ?1 AND ?2 ORDER BY 1",
    )?;
    let mut rows = query.query(params![hour - (HOURS - 1), hour])?;
    while let Some(row) = rows.next()? {
        let at: i64 = row.get(0)?;
        let who: String = row.get(1)?;
        let reason: String = row.get(2)?;
        let count: i64 = row.get(3)?;
        let who = if who == "unauthenticated" {
            "nobody"
        } else {
            &who
        };
        let reason = if who == "nobody" {
            "unauthorized"
        } else {
            &reason
        };
        if reasons(who).contains(&reason) {
            add(tx, at, who, reason, count)?;
        }
    }
    Ok(())
}

fn add(tx: &Transaction<'_>, hour: i64, who: &str, reason: &str, count: i64) -> Result<(), Error> {
    tx.execute(
        "UPDATE refusals SET count=printf('%020d', CASE
             WHEN hour!=printf('%020d',?4) THEN ?5
             WHEN CAST(count AS INTEGER)>9223372036854775807-?5 THEN 9223372036854775807
             ELSE CAST(count AS INTEGER)+?5 END),
             hour=printf('%020d',?4)
         WHERE slot=?1 AND who=?2 AND reason=?3",
        params![hour.rem_euclid(HOURS), who, reason, hour, count],
    )?;
    Ok(())
}

impl Refusals {
    pub fn record(&self, now: i64, who: &'static str, reason: &'static str) {
        if !reasons(who).contains(&reason) {
            return;
        }
        let hour = now.div_euclid(3600);
        let mut counts = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        counts.retain(|(previous, _, _), _| current(*previous, hour));
        let count = counts.entry((hour, who, reason)).or_default();
        *count = count.saturating_add(1);
    }

    pub fn totals(&self, db: &Connection, now: i64) -> Result<Vec<Total>, Error> {
        let hour = now.div_euclid(3600);
        let mut counts = self.0.lock().map_err(|_| Error::Internal)?.clone();
        let mut query = db.prepare(
            "SELECT CAST(hour AS INTEGER), who, reason, CAST(count AS INTEGER) FROM refusals
             WHERE CAST(hour AS INTEGER) BETWEEN ?1 AND ?2 AND CAST(count AS INTEGER)>0",
        )?;
        let mut rows = query.query(params![hour - (HOURS - 1), hour])?;
        while let Some(row) = rows.next()? {
            let at = row.get(0)?;
            let who: String = row.get(1)?;
            let reason: String = row.get(2)?;
            let count: i64 = row.get(3)?;
            if let Some(who) = ["grok", "asker", "hub", "nobody"]
                .into_iter()
                .find(|name| *name == who)
                && let Some(&reason) = reasons(who).iter().find(|code| **code == reason)
            {
                let total = counts.entry((at, who, reason)).or_default();
                *total = total.saturating_add(count);
            }
        }
        Ok(counts
            .into_iter()
            .filter(|((at, _, _), _)| current(*at, hour))
            .map(|((hour, who, reason), count)| Total {
                hour,
                who,
                reason,
                count,
            })
            .collect())
    }

    pub fn flush(&self, db: &mut Connection, now: i64) -> Result<(), Error> {
        let hour = now.div_euclid(3600);
        let batch = {
            let mut counts = self.0.lock().map_err(|_| Error::Internal)?;
            std::mem::take(&mut *counts)
        };
        let mut persist = || -> Result<(), Error> {
            if batch.is_empty() {
                return Ok(());
            }
            let tx = db.transaction()?;
            for (&(at, who, reason), &count) in &batch {
                if current(at, hour) {
                    add(&tx, at, who, reason, count)?;
                }
            }
            tx.commit()?;
            Ok(())
        };
        if let Err(error) = persist() {
            let mut counts = self.0.lock().map_err(|_| Error::Internal)?;
            for (key, value) in batch {
                if current(key.0, hour) {
                    let count = counts.entry(key).or_default();
                    *count = count.saturating_add(value);
                }
            }
            return Err(error);
        }
        Ok(())
    }
}

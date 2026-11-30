//! Reading a record a later runtime may have written, after a rollback to this one: what this runtime knows is
//! taken, a part it cannot read is left at a starting value and named, so the session lives on (PLAN S30).

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

/// `stored` read as a `T`. A field whose stored value does not fit `T` (an enum value or a shape a later runtime
/// wrote) keeps `base`'s value and is named in the list; a field `T` does not have is ignored, as serde ignores it.
/// A record that is not an object at all is `base` whole, and the list names it as `*`.
pub fn lenient<T: Serialize + DeserializeOwned>(stored: &Value, base: T) -> (T, Vec<String>) {
    if let Ok(whole) = serde_json::from_value::<T>(stored.clone()) {
        return (whole, Vec::new());
    }
    let (Value::Object(parts), Ok(Value::Object(mut merged))) =
        (stored, serde_json::to_value(&base))
    else {
        return (base, vec!["*".to_owned()]);
    };
    let mut unknown = Vec::new();
    for (name, value) in parts {
        let mut trial = merged.clone();
        trial.insert(name.clone(), value.clone());
        if serde_json::from_value::<T>(Value::Object(trial)).is_ok() {
            merged.insert(name.clone(), value.clone());
        } else {
            unknown.push(name.clone());
        }
    }
    match serde_json::from_value::<T>(Value::Object(merged)) {
        Ok(read) => (read, unknown),
        Err(_) => (base, vec!["*".to_owned()]),
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::json;

    use super::*;

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    enum Mode {
        Calm,
        Busy,
    }

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Record {
        count: u32,
        mode: Mode,
        names: Vec<String>,
    }

    fn base() -> Record {
        Record {
            count: 0,
            mode: Mode::Calm,
            names: Vec::new(),
        }
    }

    #[test]
    fn a_known_record_is_read_whole() {
        let stored = json!({"count": 3, "mode": "busy", "names": ["a"]});
        assert_eq!(
            lenient(&stored, base()),
            (
                Record {
                    count: 3,
                    mode: Mode::Busy,
                    names: vec!["a".into()]
                },
                vec![]
            )
        );
    }

    #[test]
    fn a_part_a_later_runtime_wrote_keeps_its_starting_value_and_is_named() {
        let stored = json!({"count": 3, "mode": "dozing", "names": ["a"], "added": true});
        assert_eq!(
            lenient(&stored, base()),
            (
                Record {
                    count: 3,
                    mode: Mode::Calm,
                    names: vec!["a".into()]
                },
                vec!["mode".to_owned()]
            )
        );
    }

    #[test]
    fn a_record_that_is_not_an_object_is_the_base_whole() {
        assert_eq!(
            lenient(&json!([1, 2]), base()),
            (base(), vec!["*".to_owned()])
        );
    }
}

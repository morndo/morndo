//! What a stranger wrote, made safe to print.

use std::iter::Peekable;
use std::str::Chars;

use icu_properties::props::{DefaultIgnorableCodePoint, GeneralCategory};
use icu_properties::{CodePointMapData, CodePointSetData};

pub fn visible(s: &str, body: bool) -> bool {
    let ignorable = CodePointSetData::new::<DefaultIgnorableCodePoint>();
    let category = CodePointMapData::<GeneralCategory>::new();
    s.chars().all(|c| {
        (body && matches!(c, '\n' | '\t'))
            || (!ignorable.contains(c)
                && !matches!(
                    category.get(c),
                    GeneralCategory::Control
                        | GeneralCategory::Format
                        | GeneralCategory::PrivateUse
                        | GeneralCategory::LineSeparator
                        | GeneralCategory::ParagraphSeparator
                )
                // These blank glyphs are outside the default ignorable property.
                && !matches!(c, '\u{2800}' | '\u{1d159}'))
    })
}

/// Removes terminal codes, control characters and direction marks. In one line, a
/// newline or tab becomes a space.
pub fn clean(s: &str, keep_lines: bool) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\n' | '\t' => out.push(if keep_lines { c } else { ' ' }),
            '\u{1b}' => match it.peek() {
                Some('[') => {
                    it.next();
                    skip_csi(&mut it);
                }
                Some(']' | 'P' | 'X' | '^' | '_') => {
                    it.next();
                    skip_string(&mut it);
                }
                Some(' '..='~') => {
                    it.next();
                }
                _ => {}
            },
            '\u{9b}' => skip_csi(&mut it),
            '\u{90}' | '\u{98}' | '\u{9d}' | '\u{9e}' | '\u{9f}' => skip_string(&mut it),
            c if c.is_control() => {}
            '\u{061c}'
            | '\u{200b}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'
            | '\u{2066}'..='\u{2069}'
            | '\u{feff}' => {}
            c => out.push(c),
        }
    }
    out
}

/// Parameters and the final byte of a control sequence, only if it is complete.
fn skip_csi(it: &mut Peekable<Chars>) {
    let mut ahead = it.clone();
    while let Some(c) = ahead.next() {
        match c {
            ' '..='?' => {}
            '@'..='~' => {
                *it = ahead;
                return;
            }
            _ => return,
        }
    }
}

/// An operating system command and its like, up to its terminator. Without one, only
/// the introducer goes, so that it cannot swallow the rest of a message.
fn skip_string(it: &mut Peekable<Chars>) {
    let mut ahead = it.clone();
    while let Some(c) = ahead.next() {
        if c == '\u{7}' || c == '\u{9c}' || (c == '\u{1b}' && ahead.next_if_eq(&'\\').is_some()) {
            *it = ahead;
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn refuses_private_use_in_body_and_subject() {
        for ch in ['\u{e000}', '\u{f0000}', '\u{10fffd}'] {
            let text = format!("before{ch}after");
            assert!(!super::visible(&text, false));
            assert!(!super::visible(&text, true));
        }
    }

    #[test]
    fn security_refused_character_vector_matches_the_program_rule() {
        let mut ranges: Vec<[u32; 2]> = Vec::new();
        for scalar in 0..=0x10ffff {
            let Some(ch) = char::from_u32(scalar) else { continue };
            if super::visible(ch.encode_utf8(&mut [0; 4]), false) {
                continue;
            }
            if let Some(last) = ranges.last_mut().filter(|last| last[1] + 1 == scalar) {
                last[1] = scalar;
            } else {
                ranges.push([scalar, scalar]);
            }
        }
        let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/refused-characters.json");
        if std::env::var_os("POST_WRITE_REFUSED_CHARACTERS").is_some() {
            std::fs::write(fixture, format!("{}\n", serde_json::to_string_pretty(&ranges).unwrap())).unwrap();
        }
        let saved: Vec<[u32; 2]> = serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
        assert_eq!(saved, ranges);
    }
}

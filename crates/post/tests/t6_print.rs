//! Test 6: A sender's text with terminal codes prints clean.
mod common;
use common::*;

fn dirty(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}')
}

#[test]
fn terminal_codes_and_direction_marks_are_removed() {
    let p = pair();
    let text = "a\u{1b}[31mred\u{1b}[0m b\u{1b}]0;title\u{7}c \u{9b}2Jd\re\u{8}f \u{202e}gpj.exe\u{2066}x\u{200f}y";
    let subject = "s\u{1b}[2J\n0000000000000000\tfake@lab\tline\t1B\u{202e}";
    p.a.run(&["send", "bob@lab", text, "--about", subject]).ok();
    let listed = p.b.run(&["list"]).ok();
    assert_eq!(listed.out.lines().count(), 1, "{:?}", listed.out);
    assert_eq!(listed.lines()[0].len(), 4, "{:?}", listed.out);
    let opened = p.b.run(&["read"]).ok();
    for out in [&listed.out, &opened.out] {
        assert!(!out.chars().any(dirty), "{out:?}");
        assert!(
            !out.contains("[31m") && !out.contains("[2J") && !out.contains("]0;title"),
            "{out:?}"
        );
    }
    assert!(opened.out.contains("ared bc "), "{:?}", opened.out);
    assert!(opened.out.contains("gpj.exexy"), "{:?}", opened.out);
}

#[test]
fn counterpart_plain_text_is_left_as_it_is() {
    let p = pair();
    let text = "Grüße [31m] ~ 漢字 مرحبا \u{1f980}\n\tindented [2J";
    p.a.run(&["send", "bob@lab", text, "--about", "plain ]0; subject"])
        .ok();
    let opened = p.b.read();
    assert!(
        opened.contains("Grüße [31m] ~ 漢字 مرحبا 🦀\n> \tindented [2J"),
        "{opened:?}"
    );
    assert!(opened.contains("about:\n> plain ]0; subject"), "{opened:?}");
}

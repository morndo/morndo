//! Test 6: A sender's text with terminal codes prints clean.
mod common;
use common::*;

#[test]
fn terminal_codes_and_direction_marks_are_refused() {
    let p = pair();
    let text = "a\u{1b}[31mred\u{1b}[0m b\u{1b}]0;title\u{7}c \u{9b}2Jd\re\u{8}f \u{202e}gpj.exe\u{2066}x\u{200f}y";
    let subject = "s\u{1b}[2J\n0000000000000000\tfake@lab\tline\t1B\u{202e}";
    for (text, subject) in [(text, "plain"), ("plain", subject)] {
        let refused = p.a.run(&["send", "bob@lab", text, "--about", subject]);
        assert_eq!(refused.code, Some(65));
        assert!(!refused.all().contains("[31m"));
        assert!(!refused.all().contains("fake@lab"));
    }
    assert!(p.b.run(&["list"]).ok().lines().is_empty());
}

#[test]
fn counterpart_plain_text_is_left_as_it_is() {
    let p = pair();
    let text = "Grüße [31m] ~ 漢字 مرحبا \u{1f980}\n\tindented [2J";
    p.a.transmit(&["send", "bob@lab", text, "--about", "plain ]0; subject"])
        .ok();
    let opened = p.b.read();
    assert!(
        opened.contains("Grüße [31m] ~ 漢字 مرحبا 🦀\n> \tindented [2J"),
        "{opened:?}"
    );
    assert!(opened.contains("about:\n> plain ]0; subject"), "{opened:?}");
}

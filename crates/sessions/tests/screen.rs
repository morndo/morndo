//! The terminal screen model and its snapshot.

use base64::Engine as _;
use sessions::screen::Screen;

fn vt_of(snapshot: &session_api::ScreenSnapshot) -> String {
    String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(&snapshot.vt)
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn a_snapshot_redraws_colours_and_gives_plain_text() {
    let mut screen = Screen::new(24, 80);
    screen.feed(b"\x1b[31mred\x1b[0m plain \xe6\xbc\xa2\xe5\xad\x97\r\nsecond");
    let snapshot = screen.snapshot();
    assert_eq!((snapshot.cols, snapshot.rows), (80, 24));
    let vt = vt_of(&snapshot);
    assert!(vt.contains("red") && vt.contains("\x1b["), "vt: {vt:?}");
    assert!(snapshot.text.contains("red plain 漢字"));
    assert!(snapshot.text.contains("second"));
    assert_eq!(snapshot.cursor.row, 1);
    assert_eq!(snapshot.cursor.col, 6);
    assert!(!snapshot.alternate);
}

#[test]
fn replaying_a_snapshot_into_a_fresh_screen_gives_the_same_text() {
    let mut screen = Screen::new(10, 40);
    screen.feed(b"\x1b[1;32mgreen bold\x1b[0m\r\n\x1b[4munder\x1b[0m\r\nlast");
    let snapshot = screen.snapshot();
    let mut fresh = Screen::new(10, 40);
    fresh.feed(vt_of(&snapshot).as_bytes());
    assert_eq!(fresh.snapshot().text, snapshot.text);
    assert_eq!(fresh.snapshot().vt, snapshot.vt);
}

#[test]
fn the_alternate_screen_and_the_title_are_reported() {
    let mut screen = Screen::new(24, 80);
    screen.feed(b"\x1b]2;my title\x07\x1b[?1049h\x1b[2J\x1b[HFULLSCREEN");
    let snapshot = screen.snapshot();
    assert!(snapshot.alternate);
    assert!(snapshot.text.contains("FULLSCREEN"));
    assert_eq!(snapshot.title.as_deref(), Some("my title"));
}

#[test]
fn a_resize_changes_the_snapshot_size() {
    let mut screen = Screen::new(24, 80);
    screen.feed(b"hello");
    screen.resize(120, 40);
    let snapshot = screen.snapshot();
    assert_eq!((snapshot.cols, snapshot.rows), (120, 40));
    assert!(snapshot.text.contains("hello"));
}

#[test]
fn a_sequence_split_across_feeds_is_still_one_sequence() {
    let mut screen = Screen::new(5, 20);
    screen.feed(b"\x1b[3");
    screen.feed(b"1mred\x1b");
    screen.feed(b"[0m!");
    assert!(screen.snapshot().text.starts_with("red!"));
}

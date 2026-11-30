//! The screen model of a terminal session: what a client that attaches late needs to draw it.

use std::num::NonZeroU16;

use base64::Engine as _;
use session_api::{Cursor, ScreenSnapshot};

#[derive(Default)]
struct Title(Option<String>);

impl vt100::Callbacks for Title {
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.0 = Some(String::from_utf8_lossy(title).into_owned());
    }
}

/// The most columns a terminal session may have: the hub's own cap on `session.create` and `session.resize`. The
/// screen model allocates every cell at once, so this bounds what one terminal costs.
pub const MAX_COLS: u16 = 1000;
/// The most rows a terminal session may have, as [`MAX_COLS`].
pub const MAX_ROWS: u16 = 1000;

/// Whether a terminal of this size is one the runtime models: at least one cell, at most the caps.
pub fn size_fits(cols: u16, rows: u16) -> bool {
    (1..=MAX_COLS).contains(&cols) && (1..=MAX_ROWS).contains(&rows)
}

/// A terminal emulator state fed with a program's output.
pub struct Screen {
    parser: vt100::Parser<Title>,
}

fn side(value: u16, max: u16) -> NonZeroU16 {
    NonZeroU16::new(value.min(max)).unwrap_or(NonZeroU16::MIN)
}

impl Screen {
    /// An empty screen of `rows` by `cols`, each held to its cap.
    pub fn new(rows: u16, cols: u16) -> Self {
        Self {
            parser: vt100::Parser::new_with_callbacks(
                side(rows, MAX_ROWS),
                side(cols, MAX_COLS),
                0,
                Title::default(),
            ),
        }
    }

    /// Feeds output bytes; a sequence may be split across calls.
    pub fn feed(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    /// Resizes the screen. A size over the caps (one a log kept from before they were enforced) is held to them, so
    /// replaying it cannot allocate more than the largest terminal the runtime accepts.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.parser
            .set_size(side(rows, MAX_ROWS), side(cols, MAX_COLS));
    }

    /// The state of the screen: escape codes that redraw it, its text, the cursor, the alternate-screen
    /// flag and the title.
    pub fn snapshot(&self) -> ScreenSnapshot {
        let screen = self.parser.screen();
        let (rows, cols) = screen.size();
        let (row, col) = screen.cursor_position();
        ScreenSnapshot {
            cols: cols.get(),
            rows: rows.get(),
            vt: base64::engine::general_purpose::STANDARD
                .encode(screen.state_formatted().as_bytes()),
            text: screen.contents(),
            cursor: Cursor { row, col },
            alternate: screen.alternate_screen(),
            title: self.parser.callbacks().0.clone(),
        }
    }
}

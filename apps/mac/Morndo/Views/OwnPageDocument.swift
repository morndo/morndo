import Foundation

extension OwnPageBrowser {
    private static let policy = "default-src 'none'; img-src data:; font-src data:; media-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"

    // The browser sees this doctype, policy and style before it sees a single character from the hub.
    static let head = """
    <!doctype html><meta http-equiv="Content-Security-Policy" content="\(policy)">
    <style>\(style)</style>
    """

    private static let style: String = {
        let space = Tokens.Space.self
        let size = Tokens.FontSize.self
        let colours = Tokens.Color.self
        let font = Bundle.main.url(forResource: "SchibstedGrotesk", withExtension: "ttf", subdirectory: "Fonts")
            ?? Bundle.main.url(forResource: "SchibstedGrotesk", withExtension: "ttf")
        let face = font.flatMap { try? Data(contentsOf: $0) }.map {
            "@font-face { font-family: MorndoPage; font-weight: 400 900; src: url(data:font/ttf;base64,\($0.base64EncodedString())) format('truetype'); }"
        } ?? ""
        return """
        \(face)
        html, body { background: \(css(colours.bg)); overscroll-behavior: none; }
        html { color-scheme: dark; }
        body {
            color: \(css(colours.text)); font: \(size.fsMd)px/\(Tokens.LineHeight.lhBody) MorndoPage, system-ui, sans-serif;
            width: calc(100% - \(2 * DecisionLayout.side)px); max-width: \(DecisionLayout.column)px;
            margin: \(space.sp4)px auto \(space.sp8)px;
        }
        h1 { font-size: \(size.fs2xl)px; }
        h2 { font-size: \(size.fsXl)px; }
        h3 { font-size: \(size.fsTitle)px; }
        a { color: \(css(colours.text)); font-weight: 500; text-decoration: underline; text-underline-offset: 3px; }
        button {
            border: 0; background: none; color: \(css(colours.text2)); padding: 0;
            font: inherit; cursor: pointer; text-decoration: underline;
        }
        button[aria-label="Copied"] { color: \(css(colours.ok)); }
        img, video { max-width: 100%; }
        iframe, object, embed, frame { display: none !important; }
        table { border-collapse: collapse; }
        td img, th img, td, th { vertical-align: middle; }
        td, th { text-align: start; border-bottom: 1px solid \(css(colours.line)); padding: \(space.sp2)px \(space.sp3)px; }
        """
    }()

    private static func css(_ colour: RGBA) -> String {
        "rgba(\(Int(colour.red)), \(Int(colour.green)), \(Int(colour.blue)), \(colour.alpha))"
    }

    static let bridge = #"""
    function morndoCopyWords(button) {
        if (button.hasAttribute('data-copy')) return button.getAttribute('data-copy');
        const id = button.getAttribute('data-copy-from');
        const source = id ? document.getElementById(id) : null;
        if (!source) return null;
        return (source.innerText ?? '').trimEnd() || (source.textContent ?? '').trim();
    }
    (() => {
        const channel = window.webkit.messageHandlers.ownPage;
        const copied = new WeakMap();
        function stop(event) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
        for (const kind of ['contextmenu', 'dragenter', 'dragover', 'drop']) {
            addEventListener(kind, stop, true);
        }
        // The new document must not move keyboard focus away from the rest of the app.
        const removeAutofocus = () => document.querySelectorAll('[autofocus]').forEach(node => node.removeAttribute('autofocus'));
        const parser = new MutationObserver(removeAutofocus);
        parser.observe(document, {childList: true, subtree: true});
        addEventListener('DOMContentLoaded', () => {
            removeAutofocus();
            parser.disconnect();
            document.documentElement.style.setProperty('overscroll-behavior', 'none', 'important');
            document.body?.style.setProperty('overscroll-behavior', 'none', 'important');
        }, {once: true});
        addEventListener('click', event => {
            const target = event.target instanceof Element ? event.target : event.target?.parentElement;
            const click = target?.closest('button[data-copy], button[data-copy-from], a[href]');
            if (!click) return;
            stop(event);
            if (!event.isTrusted) return;
            if (click.matches('a[href]')) {
                channel.postMessage({kind: 'link', value: click.getAttribute('href')});
                return;
            }
            const value = morndoCopyWords(click);
            if (value === null) return;
            channel.postMessage({kind: 'copy', value});
            let saved = copied.get(click);
            if (saved) clearTimeout(saved.timer);
            else saved = { nodes: Array.from(click.childNodes), label: click.getAttribute('aria-label') };
            click.textContent = 'Copied';
            click.setAttribute('aria-label', 'Copied');
            saved.timer = setTimeout(() => {
                click.replaceChildren(...saved.nodes);
                if (saved.label === null) click.removeAttribute('aria-label');
                else click.setAttribute('aria-label', saved.label);
                copied.delete(click);
            }, 1500);
            copied.set(click, saved);
        }, true);
    })();
    """#
}

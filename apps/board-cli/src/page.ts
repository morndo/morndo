export const pageLink = (slug: string) => `morndo://page/${slug}`;

export function pageRefusal(error: unknown): string | undefined {
  switch (error) {
    case "bad_request": return "send one UTF-8 HTML document";
    case "bad_slug": return "use a slug of 1 to 64 lowercase letters, digits or hyphens, starting with a letter or digit";
    case "bad_title": return "give the page a one-line title of 1 to 120 characters";
    case "not_yours": return "that page belongs to another lane";
    case "not_allowed": return "this token isn't allowed to use pages";
    case "page_not_found": return "no such page";
    case "too_many_pages": return "the hub holds at most 100 pages, so remove a page before adding another";
    case "page_too_large": return "the page can hold at most 4 MiB of UTF-8 HTML";
    case "updating": return "the hub is applying an update, try again in a moment";
    case "no such route": return "This hub has no pages yet";
    default: return undefined;
  }
}

// These are hints about common markup. The app enforces its own rules when it opens any page.
export function pageNotes(html: string): string[] {
  const notes: string[] = [];
  if (/<script\b/i.test(html)) notes.push("Scripts do not run in the page view.");
  if (/<[a-z][^>]*\son[a-z][\w:-]*\s*=/i.test(html)) notes.push("Event handlers such as onclick do not run in the page view.");
  if (/<(?:img|source)\b[^>]*\s(?:src|srcset)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html.replace(/@import\s+[^;]+/gi, ""))) {
    notes.push("Network pictures do not load in the page view. Embed pictures as data: URLs.");
  }
  if (/<link\b(?=[^>]*\srel\s*=\s*["']?stylesheet\b)[^>]*\shref\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//i.test(html)) {
    notes.push("Network styles do not load in the page view. Put styles in the HTML.");
  }
  if (/<form\b/i.test(html)) notes.push("Forms cannot submit in the page view.");
  return notes;
}

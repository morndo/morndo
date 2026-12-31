// The agent door takes one JSON document with one UTF-8 HTML string.
export const AGENT_PAGES_PATH = "/api/agent/pages";
export const PAGE_HTML_MAX = 4 * 1024 * 1024;
export const PAGE_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

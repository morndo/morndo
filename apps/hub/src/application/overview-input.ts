import { fieldError, OVERVIEW_MAX_BYTES, pointerSegment, type FieldError, type OverviewPut } from "@morndo/cockpit-api";
import { zonedClock } from "@morndo/domain";
import { redactViewValue } from "@morndo/protocol";

const html = /<\/?[a-z][\w:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/i;
// A data URL has a comma between its metadata and payload. "Data:3 rows" is a label.
const links = /:\/\/|(?<![a-z0-9+.-])(?:(?:mailto|tel|sms|file|ftp|https?|javascript|vbscript|news):\S|data:[^\s,]*,)/i;
const controls = /\p{Cc}/u;

function badText(value: unknown, path = ""): FieldError | null {
  if (typeof value === "string") {
    if (!value.isWellFormed()) return { path, message: "Use well-formed Unicode text." };
    if (controls.test(value)) return { path, message: "Leave control characters out of the overview." };
    if (html.test(value)) return { path, message: "Leave HTML tags out of the overview." };
    if (links.test(value)) return { path, message: "Leave URLs with a scheme out of the overview." };
    if (redactViewValue(value) !== value) return { path, message: "Leave credentials out of the overview." };
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const error = badText(child, `${path}/${pointerSegment(key)}`);
      if (error) return error;
    }
  }
  return null;
}

// Compare zoned timestamps at full fractional precision, including a leap second.
function instant(value: string) {
  const match = /^(.*:)([0-9]{2})(?:\.([0-9]+))?(Z|[+-][0-9]{2}:[0-9]{2})$/.exec(value)!;
  const leap = Number(match[2] === "60");
  const second = Date.parse(`${match[1]}${leap ? "59" : match[2]}${match[4]}`);
  const fraction = match[3] ?? "";
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") end--;
  return { second, leap, fraction: fraction.slice(0, end) };
}

function before(at: string, since: ReturnType<typeof instant>): boolean {
  const row = instant(at);
  if (row.second !== since.second) return row.second < since.second;
  if (row.leap !== since.leap) return row.leap < since.leap;
  return row.fraction < since.fraction;
}

type OverviewInput = { status: 413 } | { status: 422; error: FieldError } | { status: 200; expectedVersion: number; json: string; sheet: OverviewPut["sheet"] };

export function overviewInput(input: unknown): OverviewInput {
  const shapeError = fieldError("OverviewPut", input);
  if (shapeError) return { status: 422, error: shapeError };
  const { expectedVersion, sheet } = input as OverviewPut;
  const json = JSON.stringify(sheet);
  if (Buffer.byteLength(json) > OVERVIEW_MAX_BYTES) return { status: 413 };
  const refuse = (path: string, message: string): OverviewInput => ({ status: 422, error: { path: `/sheet${path}`, message } });
  if (sheet.lede && /[\r\n]/.test(sheet.lede)) return refuse("/lede", "Use one sentence on one line.");
  const textError = badText(sheet, "/sheet");
  if (textError) return { status: 422, error: textError };

  const ids = new Set<string>();
  for (const [index, project] of sheet.projects.entries()) {
    if (ids.has(project.id)) return refuse(`/projects/${index}/id`, "Use a unique project ID.");
    ids.add(project.id);
    const total = project.strip.reduce((sum, segment) => sum + segment.share, 0);
    // Allow for rounding when adding decimal shares at the tolerance boundary.
    if (total - 1.005 > Number.EPSILON * project.strip.length) {
      return refuse(`/projects/${index}/strip`, "The total share must be at most 1.005.");
    }
    for (const [part, { step }] of project.parts.entries()) {
      if (step > project.steps.length) return refuse(`/projects/${index}/parts/${part}/step`, "Step must be between zero and the number of project steps.");
    }
  }
  for (const key of ["burns", "shipped"] as const) {
    for (const [index, row] of sheet[key].entries()) {
      if (!ids.has(row.project)) return refuse(`/${key}/${index}/project`, "Use a project ID from this sheet.");
    }
  }
  const since = instant(sheet.shippedSince);
  for (const [index, row] of sheet.shipped.entries()) {
    if (before(row.at, since)) return refuse(`/shipped/${index}/at`, "Use a timestamp at or after shippedSince.");
  }
  let local: ReturnType<typeof zonedClock>;
  if (!/[a-z]/i.test(sheet.work.zone)) return refuse("/work/zone", "Use an IANA time zone.");
  try {
    local = zonedClock(instant(sheet.at).second, sheet.work.zone);
  } catch {
    return refuse("/work/zone", "Use an IANA time zone.");
  }
  const localDate = [String(local.year).padStart(4, "0"), String(local.month).padStart(2, "0"), String(local.day).padStart(2, "0")].join("-");
  for (const [providerIndex, provider] of sheet.work.providers.entries()) {
    for (const [dayIndex, { date, hours }] of provider.days.entries()) {
      if (hours === null || date < localDate) continue;
      const lastKnownSlot = date === localDate ? local.hour : -1;
      const future = hours.findIndex((value, hour) => hour > lastKnownSlot && value !== null);
      if (future >= 0) {
        return refuse(`/work/providers/${providerIndex}/days/${dayIndex}/hours/${future}`, "Use null for a future hour.");
      }
    }
  }
  // Compare the same values readers will get from storage (JSON writes -0 as 0).
  return { status: 200, expectedVersion, json, sheet: JSON.parse(json) as OverviewPut["sheet"] };
}

export const shortDateFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

export const weekdayDateFmt = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});

export const hmsTimeFmt = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

// fleetlight: date + time formats and the density rule below (not upstream).
export const shortDateTimeFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export const weekdayDateTimeFmt = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const HOUR_MS = 3600 * 1000;

/**
 * fleetlight: label formats for a time series by its density. Upstream always
 * prints days, which hides the time of day of live metrics and of 15-minute
 * buckets. `label` feeds the axis / date pill, `title` the tooltip heading.
 * Dense = under 3 h per point; a dense series spanning under 36 h shows clock
 * time, a longer one date + time; anything sparser (daily data) dates only.
 */
export function pickTimeFormats(
  spanMs: number,
  count: number
): { label: Intl.DateTimeFormat; title: Intl.DateTimeFormat } {
  const step = count > 1 ? spanMs / (count - 1) : 0;
  if (spanMs > 0 && step < 3 * HOUR_MS) {
    return spanMs < 36 * HOUR_MS
      ? { label: hmsTimeFmt, title: hmsTimeFmt }
      : { label: shortDateTimeFmt, title: weekdayDateTimeFmt };
  }
  return { label: shortDateFmt, title: weekdayDateFmt };
}

// `Intl.NumberFormat.prototype.format` is a bound getter — safe to extract.
export const intFmt = new Intl.NumberFormat("en-US").format;
export const valueLabelFmt = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
}).format;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Tooltip value for a `<Band>` row: `"low – high"` (ordered), the value itself
 * when both edges read the same key, or `null` when either edge is missing
 * (e.g. Bollinger warm-up rows).
 */
export function formatBandRange(
  point: Record<string, unknown>,
  upperKey: string,
  lowerKey: string,
  format: (value: number) => string = intFmt
): string | number | null {
  const upper = point[upperKey];
  const lower = point[lowerKey];
  if (!(isFiniteNumber(upper) && isFiniteNumber(lower))) {
    return null;
  }
  if (upperKey === lowerKey) {
    return upper;
  }
  return `${format(Math.min(lower, upper))} – ${format(Math.max(lower, upper))}`;
}

/** Below this many rows labels are formatted up front (cheap, no proxy). */
const EAGER_LABEL_LIMIT = 64;

/** `prop` as an array index below `length`, or -1. */
function toArrayIndex(prop: string | symbol, length: number): number {
  if (typeof prop !== "string" || prop.length === 0) {
    return -1;
  }
  const first = prop.charCodeAt(0);
  if (first < 48 || first > 57) {
    return -1;
  }
  const index = Number(prop);
  return Number.isInteger(index) && index < length && String(index) === prop
    ? index
    : -1;
}

/**
 * A `string[]` of per-row labels formatted on first read. Charts expose one
 * label per row (date pill, axis ticks) but usually read only a handful, and
 * `Intl.DateTimeFormat#format` costs ~1 µs per call, so formatting 10k rows up
 * front would add ~10 ms to every mount and data update. Behaves like a
 * regular array (length, indexing, iteration, `map`, `Array.isArray`).
 */
export function lazyLabels(
  length: number,
  format: (index: number) => string
): string[] {
  if (length <= EAGER_LABEL_LIMIT) {
    return Array.from({ length }, (_, index) => format(index));
  }
  const cache: string[] = new Array(length);
  return new Proxy(cache, {
    get(target, prop, receiver) {
      const index = toArrayIndex(prop, length);
      if (index === -1) {
        return Reflect.get(target, prop, receiver);
      }
      let label = target[index];
      if (label === undefined) {
        label = format(index);
        target[index] = label;
      }
      return label;
    },
    has(target, prop) {
      return toArrayIndex(prop, length) !== -1 || Reflect.has(target, prop);
    },
  });
}

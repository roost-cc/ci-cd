// The length of one day in milliseconds, for ages given in days.
export const DAY_MS = 86_400_000;

/**
 * `seconds` rounded to tenths, as gate.json and the run log keep seconds.
 * @param {number} seconds
 */
export const tenths = (seconds) => Math.round(seconds * 10) / 10;

/**
 * The seconds since `started` (Date.now()), in tenths.
 * @param {number} started
 */
export const secondsSince = (started) => tenths((Date.now() - started) / 1000);

/**
 * Whether `text`, which has the shape of the schemas' time, names a real
 * instant: the shape alone also takes a month 19 or February 31.
 * @param {string} text
 */
export function isInstant(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}

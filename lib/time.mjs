// The length of one day in milliseconds, for ages given in days.
export const DAY_MS = 86_400_000;

/**
 * Whether `text`, which has the shape of the schemas' time, names a real
 * instant: the shape alone also takes a month 19 or February 31.
 * @param {string} text
 */
export function isInstant(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}

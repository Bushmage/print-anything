// What every kind of scanner has in common. Sizes are in hundredths of a millimetre.
import { PlainError } from '../errors.js';

/**
 * @typedef {{width: number, height: number, dpis: number[], colors: ('color'|'gray')[], duplex?: boolean}} Source
 * @typedef {{glass?: Source, feeder?: Source, senses?: boolean}} ScanCaps   `senses`: it can tell whether its feeder has paper in it
 * @typedef {{source: 'glass'|'feeder', duplex: boolean, color: 'color'|'gray', dpi: number, width: number, height: number, photo: boolean}} Want
 */

/** The smallest resolution that's sharp enough, or the best there is. */
export const nearestDpi = (dpis, wanted) => { const s = [...dpis].sort((a, b) => a - b); return s.find((d) => d >= wanted) ?? s.at(-1) ?? wanted; };

/** Scanners offer dozens of resolutions; people need a handful. */
export function usefulDpis(dpis) {
  const offered = [75, 100, 150, 200, 300, 600, 1200, 2400].filter((d) => dpis.includes(d));
  return offered.length ? offered : [...new Set(dpis)].sort((a, b) => a - b);
}
/** Resolutions given as a range. */
export const dpiRange = (min, max) => [75, 100, 150, 200, 300, 600, 1200, 2400].filter((d) => d >= min && d <= max);

export const trouble = {
  empty: () => new PlainError('There’s no paper in the feeder. Put the pages in, or scan from the glass.', 'feeder-empty'),
  jam: () => new PlainError('The paper is jammed in the feeder. Clear it, then scan the rest.', 'jam'),
  open: () => new PlainError('The scanner’s cover is open. Close it and try again.', 'open'),
  busy: () => new PlainError('The scanner is busy, or waiting for someone at its screen. Try again in a moment.', 'busy'),
  failed: (cause) => new PlainError('The scanner stopped before finishing. Check its screen, then try again.', 'scan-failed', { cause }),
};

export const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const stop = () => { clearTimeout(t); reject(signal.reason); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

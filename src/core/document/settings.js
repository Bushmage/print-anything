// From "what the person asked for" and "what the printer can do" to exact numbers.
import { parseMedia, toPixels } from '../media.js';

export const DEFAULT_SETTINGS = { copies: 1, color: true, duplex: 'off', media: null, scale: 'fit', pages: '', quality: 'normal', perSheet: 1, tone: 0, paperType: 'plain' };

export function chooseDpi(dpis, { color, quality }) {
  const sorted = [...new Set(dpis?.length ? dpis : [300])].sort((a, b) => a - b);
  if (quality === 'draft') return sorted[0];
  // 600 keeps small black text crisp; colour at 300 is where the eye stops noticing.
  const target = quality === 'best' || !color ? 600 : 300;
  return sorted.filter((d) => d <= target).pop() ?? sorted[0];
}

/** Resolve settings against a printer's abilities. */
export function resolveJob(settings, caps) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const color = Boolean(s.color && caps.color);
  const media = parseMedia(s.media && caps.media.includes(s.media) ? s.media : caps.defaultMedia) ?? parseMedia('iso_a4_210x297mm');
  return {
    copies: Math.min(999, Math.max(1, Math.trunc(s.copies) || 1)),
    color, channels: color ? 3 : 1,
    duplex: caps.duplex && caps.kind === 'page' ? s.duplex : 'off',
    media, scale: s.scale, pages: s.pages, quality: s.quality, paperType: caps.types?.[s.paperType] ? s.paperType : 'plain',
    perSheet: caps.kind === 'page' && [2, 4, 6, 9].includes(Number(s.perSheet)) ? Number(s.perSheet) : 1, tone: Math.max(-2, Math.min(2, Math.round(s.tone) || 0)),
    dpi: chooseDpi(caps.dpis, { color, quality: s.quality }),
  };
}

export function sheetFor(job, caps, dpi = job.dpi) {
  const px = (v) => toPixels(v, dpi);
  const m = caps.mediaMargins?.[job.media.name] ?? caps.margins ?? {};
  // Print heads work in whole bytes, so keep thermal widths a multiple of eight.
  const width = caps.kind === 'page' || caps.driver ? px(job.media.width) : Math.floor((px(job.media.width) + 1) / 8) * 8;
  return {
    width, height: px(job.media.height), dpi, channels: job.channels, kind: caps.kind, scale: job.scale, perSheet: job.perSheet, tone: job.tone,
    margins: { top: px(m.top ?? 0), right: px(m.right ?? 0), bottom: px(m.bottom ?? 0), left: px(m.left ?? 0) },
  };
}

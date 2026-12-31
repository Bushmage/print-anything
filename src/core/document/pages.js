import { PlainError } from '../errors.js';

/** "1-3, 5, 8-" → zero-based page numbers. Empty means every page. */
export function parsePages(text, count) {
  const clean = String(text ?? '').replace(/\s/g, '');
  if (!clean) return Array.from({ length: count }, (_, i) => i);
  const out = [];
  for (const part of clean.split(/[,;]/).filter(Boolean)) {
    const m = /^(\d+)?([-–])?(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new PlainError('Write pages like 1-3, 5.', 'pages');
    const from = m[1] ? Number(m[1]) : 1;
    const to = m[2] ? (m[3] ? Number(m[3]) : count) : from;
    if (from < 1 || from > to) throw new PlainError('Write pages like 1-3, 5.', 'pages');
    for (let i = from; i <= Math.min(to, count); i++) out.push(i - 1);
  }
  if (!out.length) throw new PlainError(`This document has ${count} page${count === 1 ? '' : 's'}.`, 'pages');
  return out;
}

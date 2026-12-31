// eSCL, also called AirScan or Mopria Scan: what nearly every network scanner since about 2012 speaks.
// The allowances for particular models were worked out by the sane-airscan project.
import { dpiRange, nearestDpi, pause, trouble, usefulDpis } from './common.js';
import { request } from './http.js';
import { all, number, one, parseXml, say } from './xml.js';

const UNIT = 2540 / 300; // sizes travel in 300ths of an inch
const COLORS = { RGB24: 'color', Grayscale8: 'gray' };

function readSource(node) {
  if (!node) return undefined;
  const dpis = all(node, 'DiscreteResolution').map((r) => number(r, 'XResolution')).filter((x) => x > 0);
  for (const r of all(node, 'XResolutionRange')) dpis.push(...dpiRange(number(r, 'Min'), number(r, 'Max')));
  const colors = [...new Set(all(node, 'ColorMode').map((c) => COLORS[c.text]).filter(Boolean))];
  const width = Math.round(number(node, 'MaxWidth') * UNIT);
  const height = Math.round(number(node, 'MaxHeight') * UNIT);
  if (!(width > 0 && height > 0)) return undefined;
  return { width, height, dpis: usefulDpis(dpis.length ? dpis : [300]), colors: colors.length ? colors : ['color'], ext: all(node, 'DocumentFormatExt').length > 0 };
}

/** Ask a scanner what it can do. @param {string} base like http://192.168.1.20/eSCL/ */
export async function esclCaps(base, options) {
  const r = await request(`${base}ScannerCapabilities`, options);
  if (r.status !== 200) throw Object.assign(new Error(`HTTP ${r.status}`), { http: r.status });
  const x = parseXml(r.body);
  const root = one(x, 'ScannerCapabilities');
  if (!root) throw new Error('Not a scanner');
  const model = say(root, 'MakeAndModel');
  const maker = say(root, 'Manufacturer');
  const caps = { senses: Boolean(one(root, 'Adf')) };
  const glass = readSource(one(root, 'PlatenInputCaps'));
  const feeder = readSource(one(root, 'AdfSimplexInputCaps') ?? one(root, 'AdfDuplexInputCaps'));
  if (glass) caps.glass = glass;
  if (feeder) caps.feeder = { ...feeder, duplex: Boolean(one(root, 'AdfDuplexInputCaps')) };
  if (!glass && !feeder) throw new Error('It lists nowhere to scan from');
  const compression = one(root, 'CompressionFactorSupport');
  caps.quirks = {
    localhost: /^HP (LaserJet MFP M630|Color LaserJet FlowMFP M578)$/.test(model) || r.headers.server === 'HP_Compact_Server',
    askFirst: /^(MF410 Series|WorkCentre 3345)$/.test(model), wakeJob: /^RICOH/.test(model), portInHost: /^EPSON/i.test(model) || /^EPSON$/i.test(maker),
    unhurried: /^Brother/i.test(model), retryGone: /^(B205|B215|WorkCentre 3345)$/.test(model), noCleanup: /^(B205|B215)$/.test(model),
    ...(compression ? { compression: number(compression, 'Min') } : {}),
  };
  return { model, uuid: say(root, 'UUID').toLowerCase().replace(/^urn:uuid:/, ''), caps };
}

async function status(base, options) {
  const r = await request(`${base}ScannerStatus`, { timeout: 8000, ...options });
  if (r.status !== 200) return { state: '', feeder: '' };
  const x = parseXml(r.body);
  const root = one(x, 'ScannerStatus');
  return { state: root?.kids.find((k) => k.name === 'State')?.text ?? '', feeder: say(root, 'AdfState') };
}

/** Is there paper in the feeder? null when it won't say. */
export async function esclFeederLoaded(base) {
  const { feeder } = await status(base).catch(() => ({ feeder: '' }));
  return feeder === 'ScannerAdfLoaded' ? true : feeder === 'ScannerAdfEmpty' ? false : null;
}

function settings(want, src, quirks) {
  const px = (v) => Math.floor(v / UNIT);
  const width = Math.min(px(want.width), px(src.width) + 1);
  const height = Math.min(px(want.height), px(src.height) + 1);
  const format = 'image/jpeg';
  return `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03">
<pwg:Version>2.0</pwg:Version>
<scan:Intent>${want.photo ? 'Photo' : 'Document'}</scan:Intent>
<pwg:ScanRegions><pwg:ScanRegion><pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits><pwg:XOffset>0</pwg:XOffset><pwg:YOffset>0</pwg:YOffset><pwg:Width>${width}</pwg:Width><pwg:Height>${height}</pwg:Height></pwg:ScanRegion></pwg:ScanRegions>
<pwg:InputSource>${want.source === 'feeder' ? 'Feeder' : 'Platen'}</pwg:InputSource>
${quirks.compression !== undefined ? `<scan:CompressionFactor>${quirks.compression}</scan:CompressionFactor>\n` : ''}<scan:ColorMode>${want.color === 'gray' ? 'Grayscale8' : 'RGB24'}</scan:ColorMode>
<pwg:DocumentFormat>${format}</pwg:DocumentFormat>
${src.ext ? `<scan:DocumentFormatExt>${format}</scan:DocumentFormatExt>\n` : ''}<scan:XResolution>${want.dpi}</scan:XResolution><scan:YResolution>${want.dpi}</scan:YResolution>
${want.source === 'feeder' ? `<scan:Duplex>${Boolean(want.duplex)}</scan:Duplex>\n` : ''}</scan:ScanSettings>`;
}

/** Scan, one picture per side of paper. @yields {{bytes: Buffer, dpi: number}} */
export async function* esclScan(base, caps, want, { signal } = {}) {
  const src = caps[want.source];
  const quirks = caps.quirks ?? {};
  const root = new URL(base);
  const host = quirks.localhost ? 'localhost' : quirks.portInHost ? `${root.hostname}:${root.port || (root.protocol === 'https:' ? 443 : 80)}` : undefined;
  const feeding = want.source === 'feeder';
  const explain = async (fallback, http) => {
    const now = await status(base, { signal }).catch(() => ({ state: '', feeder: '' }));
    if (feeding && now.feeder === 'ScannerAdfEmpty') return trouble.empty();
    if (feeding && /Jam|Mispick|MultipickDetected/.test(now.feeder)) return trouble.jam();
    if (/DoorOpen|HatchOpen/.test(now.feeder)) return trouble.open();
    if (now.state === 'Processing' || http === 503 || http === 409) return trouble.busy();
    return fallback ?? trouble.failed(new Error(`HTTP ${http}`));
  };
  if (feeding && quirks.askFirst) {
    const { feeder } = await status(base, { signal });
    if (feeder === 'ScannerAdfEmpty') throw trouble.empty();
    if (feeder === 'ScannerAdfJam') throw trouble.jam();
  }

  const dpi = nearestDpi(src.dpis, want.dpi);
  const body = settings({ ...want, dpi, color: src.colors.includes(want.color) ? want.color : src.colors[0] }, src, quirks);
  let job;
  for (let tries = 0; ; tries++) {
    job = await request(`${base}ScanJobs`, { method: 'POST', body, host, signal, timeout: 60_000, headersOnly: true });
    if (job.status === 201 && job.headers.location) break;
    if (job.status !== 503 || tries >= 10) throw await explain(null, job.status);
    await pause(1000, signal); // warming up, or tidying away the last job
  }
  // Printers are often wrong about their own name, so keep only the path.
  const path = job.headers.location.replace(/^https?:\/\/[^/]*/i, '');
  const at = new URL(path, base).href.replace(/\/$/, '');
  let done = false;
  let pages = 0;
  try {
    if (quirks.wakeJob) await status(base, { signal }).catch(() => {});
    for (let tries = 0; ;) {
      const began = Date.now();
      let r;
      try { r = await request(`${at}/NextDocument`, { signal, host: quirks.portInHost ? host : undefined, timeout: pages && !feeding ? 10_000 : 180_000 }); } catch (e) {
        if (pages && !feeding && !signal?.aborted) break; // the glass holds one page and we have it
        throw e;
      }
      if (r.status === 200 && r.body.length) {
        pages++;
        tries = 0;
        yield { bytes: r.body, dpi };
        if (quirks.unhurried && feeding) await pause(Math.min(1000, (Date.now() - began) / 2), signal);
        continue;
      }
      if (pages && !feeding) break;
      const gone = r.status === 404 || r.status === 410;
      if ((r.status === 503 || (gone && quirks.retryGone)) && ++tries <= 30) { await pause(1000, signal); continue; }
      if (pages && (gone || r.status === 200 || r.status === 204)) break; // that was the last sheet
      const why = await explain(null, r.status);
      if (pages && why.code === 'feeder-empty') break;
      throw why;
    }
    done = true;
  } finally {
    // Tidy up, or stop the scan if we're leaving early.
    if (!done || !quirks.noCleanup) await request(at, { method: 'DELETE', host, timeout: 5000 }).catch(() => {});
  }
}

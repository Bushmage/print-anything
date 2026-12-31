// WS-Scan, Microsoft's older way of scanning over a network. Many printers from 2007 to 2012 speak only this.
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { nearestDpi, pause, trouble, usefulDpis } from './common.js';
import { multipart, request } from './http.js';
import { all, number, one, parseXml, say, xmlEscape } from './xml.js';

const SCAN = 'http://schemas.microsoft.com/windows/2006/08/wdp/scan';
const ADDRESSING = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const ANYONE = `${ADDRESSING}/role/anonymous`;
const FORMATS = ['exif', 'jfif', 'png', 'tiff-single-g4', 'tiff-single-g3mh', 'tiff-single-uncompressed', 'tiff-single-jpeg-tn2'];
const COLORS = { RGB24: 'color', Grayscale8: 'gray' };

const envelope = (action, to, body, extra = '') => `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="${ADDRESSING}"${extra}><soap:Header><wsa:MessageID>urn:uuid:${randomUUID()}</wsa:MessageID><wsa:To>${xmlEscape(to)}</wsa:To><wsa:ReplyTo><wsa:Address>${ANYONE}</wsa:Address></wsa:ReplyTo><wsa:Action>${action}</wsa:Action></soap:Header><soap:Body>${body}</soap:Body></soap:Envelope>`;

/** Call out to every device on the local network. Calls back with {address, urls, host}. */
export function wsdSearch(addresses, onDevice, { wait = 3000, target = { host: '239.255.255.250', port: 3702 } } = {}) {
  const probe = Buffer.from(`<?xml version="1.0"?><soap:Envelope xmlns:wsa="${ADDRESSING}" xmlns:wsd="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:wsdp="http://schemas.xmlsoap.org/ws/2006/02/devprof"><soap:Header><wsa:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</wsa:Action><wsa:MessageID>urn:uuid:${randomUUID()}</wsa:MessageID><wsa:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</wsa:To></soap:Header><soap:Body><wsd:Probe><wsd:Types>wsdp:Device</wsd:Types></wsd:Probe></soap:Body></soap:Envelope>`);
  const seen = new Set();
  return Promise.all(addresses.map((own) => new Promise((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => { try { socket.close(); } catch { /* never opened */ } resolve(); };
    socket.on('error', finish);
    socket.on('message', (data, from) => {
      try {
        for (const m of all(parseXml(data), 'ProbeMatch')) {
          const address = say(m, 'Address');
          if (!address || seen.has(address)) continue;
          seen.add(address);
          // It may list addresses for networks we're not on; the one it answered from is the one that works.
          const urls = say(m, 'XAddrs').split(/\s+/).filter((u) => /^https?:\/\//.test(u));
          const near = urls.filter((u) => u.includes(from.address));
          onDevice({ address, urls: near.length ? near : urls, host: from.address });
        }
      } catch { /* not for us */ }
    });
    socket.bind(0, own, () => {
      try { socket.setMulticastInterface(own); } catch { /* loopback */ }
      for (const at of [0, 400, 1200]) setTimeout(() => { try { socket.send(probe, target.port, target.host); } catch { /* closed */ } }, at).unref();
      setTimeout(finish, wait);
    });
  })));
}

/** Where a device's scanner service lives, if it has one. @returns {Promise<{model: string, url: string}|null>} */
export async function wsdDescribe({ address, urls, host }) {
  for (const at of urls) {
    const r = await request(at, { method: 'POST', type: 'application/soap+xml; charset=utf-8', body: envelope('http://schemas.xmlsoap.org/ws/2004/09/transfer/Get', address, ''), timeout: 6000 }).catch(() => null);
    if (r?.status !== 200) continue;
    const x = parseXml(r.body);
    const service = all(x, 'Hosted').find((h) => /ScannerServiceType/.test(say(h, 'Types')));
    if (!service) return null;
    const maker = say(x, 'Manufacturer');
    const model = say(x, 'ModelName') || say(x, 'FriendlyName') || 'Scanner';
    const links = all(service, 'Address').map((a) => a.text).filter((u) => /^https?:\/\//.test(u));
    const link = links.find((u) => u.includes(host)) ?? links[0];
    if (!link) return null;
    const url = new URL(link);
    url.hostname = new URL(at).hostname; // it answered there
    return { model: maker && !model.toLowerCase().startsWith(maker.toLowerCase()) ? `${maker} ${model}` : model, url: url.href };
  }
  return null;
}

/** Send one request. Failures come back as {fault: 'ClientErrorNoImagesAvailable'}. */
async function call(url, action, body, options = {}) {
  const r = await request(url, { method: 'POST', type: 'application/soap+xml; charset=utf-8', body: envelope(`${SCAN}/${action}`, url, body, ` xmlns:sca="${SCAN}"`), ...options });
  const parts = multipart(r);
  if (parts.length > 1) return { parts };
  const x = parseXml(parts[0] ?? r.body);
  const fault = one(x, 'Fault');
  if (fault || r.status !== 200) return { fault: (say(one(fault, 'Subcode'), 'Value') || `HTTP ${r.status}`).replace(/^.*:/, '') };
  return { x };
}

function readSource(node, prefix) {
  if (!node) return undefined;
  const most = one(node, `${prefix}MaximumSize`);
  // Some Kyoceras swap the two.
  const [w, h] = [number(most, 'Width'), number(most, 'Height')].sort((a, b) => a - b);
  if (!w) return undefined;
  const size = (name) => all(one(one(node, `${prefix}Resolutions`), name), name.slice(0, -1)).map((n) => Number(n.text)).filter((n) => n > 0);
  const heights = new Set(size('Heights'));
  const dpis = size('Widths').filter((d) => !heights.size || heights.has(d));
  const colors = [...new Set(all(one(node, `${prefix}Color`), 'ColorEntry').map((c) => COLORS[c.text]).filter(Boolean))];
  return { width: Math.round(w * 2.54), height: Math.round(h * 2.54), dpis: usefulDpis(dpis.length ? dpis : [300]), colors: colors.length ? colors : ['color'] };
}

export async function wsdCaps(url) {
  const { x, fault } = await call(url, 'GetScannerElements', '<sca:GetScannerElementsRequest><sca:RequestedElements><sca:Name>sca:ScannerConfiguration</sca:Name><sca:Name>sca:ScannerDescription</sca:Name></sca:RequestedElements></sca:GetScannerElementsRequest>');
  const conf = one(x, 'ScannerConfiguration');
  if (fault || !conf) throw new Error(`Scanner said ${fault ?? 'nothing useful'}`);
  const offered = all(conf, 'FormatValue').map((f) => f.text);
  const format = FORMATS.find((f) => offered.includes(f));
  if (!format) throw new Error(`No usable picture format in ${offered}`);
  const caps = { format };
  const glass = readSource(one(conf, 'Platen'), 'Platen');
  const adf = one(conf, 'ADF');
  const feeder = readSource(one(adf, 'ADFFront'), 'ADF');
  if (glass) caps.glass = glass;
  // Some Brothers say they can't do both sides, then describe the back.
  if (feeder) caps.feeder = { ...feeder, duplex: /^(1|true)$/.test(say(adf, 'ADFSupportsDuplex')) || Boolean(one(adf, 'ADFBack')) };
  if (!glass && !feeder) throw new Error('It lists nowhere to scan from');
  return caps;
}

function ticket(want, format, model) {
  const mil = (v) => Math.floor(v / 2.54);
  const size = [mil(want.width), mil(want.height)];
  const side = (name) => `<sca:${name}><sca:ColorProcessing>${want.color === 'gray' ? 'Grayscale8' : 'RGB24'}</sca:ColorProcessing><sca:Resolution><sca:Width>${want.dpi}</sca:Width><sca:Height>${want.dpi}</sca:Height></sca:Resolution><sca:ScanRegion><sca:ScanRegionXOffset>0</sca:ScanRegionXOffset><sca:ScanRegionYOffset>0</sca:ScanRegionYOffset><sca:ScanRegionWidth>${size[0]}</sca:ScanRegionWidth><sca:ScanRegionHeight>${size[1]}</sca:ScanRegionHeight></sca:ScanRegion></sca:${name}>`;
  const feeding = want.source === 'feeder';
  const both = feeding && want.duplex;
  const count = !feeding ? 1 : /Aficio MP 201/.test(model) ? 100 : 0; // 0 means "until it's empty"
  return `<sca:CreateScanJobRequest><sca:ScanTicket><sca:JobDescription><sca:JobName>Scan</sca:JobName><sca:JobOriginatingUserName>PrintAnything</sca:JobOriginatingUserName><sca:JobInformation>PrintAnything</sca:JobInformation></sca:JobDescription><sca:DocumentParameters><sca:Format>${format}</sca:Format><sca:ImagesToTransfer>${count}</sca:ImagesToTransfer><sca:InputSize><sca:InputMediaSize><sca:Width>${size[0]}</sca:Width><sca:Height>${size[1]}</sca:Height></sca:InputMediaSize></sca:InputSize><sca:InputSource>${both ? 'ADFDuplex' : feeding ? 'ADF' : 'Platen'}</sca:InputSource><sca:MediaSides>${side('MediaFront')}${both ? side('MediaBack') : ''}</sca:MediaSides></sca:DocumentParameters></sca:ScanTicket></sca:CreateScanJobRequest>`;
}

async function reason(url, fault, feeding, signal) {
  if (feeding && /NoImagesAvailable|JobIdNotFound/.test(fault)) return trouble.empty();
  const { x } = await call(url, 'GetScannerElements', '<sca:GetScannerElementsRequest><sca:RequestedElements><sca:Name>sca:ScannerStatus</sca:Name></sca:RequestedElements></sca:GetScannerElementsRequest>', { signal, timeout: 8000 }).catch(() => ({}));
  const why = all(x, 'ScannerStateReason').map((r) => r.text);
  const has = (...names) => names.some((n) => why.includes(n));
  if (has('MediaJam', 'MultipleFeedError')) return trouble.jam();
  if (has('CoverOpen', 'InterlockOpen')) return trouble.open();
  if (has('Calibrating', 'LampWarming')) return Object.assign(trouble.busy(), { soon: true });
  if (/NotAcceptingJobs/.test(fault)) return feeding && say(x, 'ScannerState') === 'Idle' ? trouble.empty() : trouble.busy();
  return trouble.failed(new Error(fault));
}

export async function* wsdScan(url, caps, want, { signal, model = '' } = {}) {
  const src = caps[want.source];
  const feeding = want.source === 'feeder';
  const asked = { ...want, dpi: nearestDpi(src.dpis, want.dpi), color: src.colors.includes(want.color) ? want.color : src.colors[0], width: Math.min(want.width, src.width), height: Math.min(want.height, src.height) };
  let made;
  for (let tries = 0; ; tries++) {
    made = await call(url, 'CreateScanJob', ticket(asked, caps.format, model), { signal, timeout: 60_000 });
    if (!made.fault) break;
    const why = await reason(url, made.fault, feeding, signal);
    if (!why.soon || tries >= 30) throw why;
    await pause(1000, signal);
  }
  const id = xmlEscape(say(made.x, 'JobId'));
  const token = xmlEscape(say(made.x, 'JobToken'));
  if (!id) throw trouble.failed(new Error('No job number'));
  let pages = 0;
  let done = false;
  try {
    do {
      const r = await call(url, 'RetrieveImage', `<sca:RetrieveImageRequest><sca:DocumentDescription><sca:DocumentName>IMAGE000.JPG</sca:DocumentName></sca:DocumentDescription><sca:JobId>${id}</sca:JobId><sca:JobToken>${token}</sca:JobToken></sca:RetrieveImageRequest>`, { signal, timeout: 180_000 });
      if (!r.parts?.[1]?.length) {
        const why = await reason(url, r.fault ?? 'NoImage', feeding, signal);
        if (pages && why.code === 'feeder-empty') break;
        throw why;
      }
      pages++;
      yield { bytes: r.parts[1], dpi: asked.dpi };
    } while (feeding);
    done = true;
  } finally {
    if (!done) await call(url, 'CancelJob', `<sca:CancelJobRequest><sca:JobId>${id}</sca:JobId></sca:CancelJobRequest>`, { timeout: 5000 }).catch(() => {});
  }
}

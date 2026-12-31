// Scanners that aren't there. Each "scans" a picture you give it, and is as strict about requests as the real ones.
import http from 'node:http';
import sharp from 'sharp';
import { all, number, one, parseXml, say } from '../src/core/scan/xml.js';

/** What the glass sees, at `dpi`, cut to the asked-for region (in inches). */
async function look(picture, { dpi, width, height, gray }) {
  const [w, h] = [Math.round(width * dpi), Math.round(height * dpi)];
  const meta = await sharp(picture).metadata();
  const scale = dpi / meta.density;
  let img = sharp(await sharp(picture).resize(Math.round(meta.width * scale), Math.round(meta.height * scale), { fit: 'fill' }).png({ compressionLevel: 0 }).toBuffer())
    .extract({ left: 0, top: 0, width: Math.min(w, Math.round(meta.width * scale)), height: Math.min(h, Math.round(meta.height * scale)) }).withMetadata({ density: dpi });
  if (gray) img = img.grayscale();
  return img.jpeg({ quality: 92 }).toBuffer();
}

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => Promise.resolve(handler(req, res, Buffer.concat(chunks).toString())).catch((e) => { res.writeHead(500); res.end(String(e.stack)); }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) }));
});

const esclSource = (name, w, h) => `<scan:${name}><scan:MinWidth>16</scan:MinWidth><scan:MaxWidth>${w}</scan:MaxWidth><scan:MinHeight>16</scan:MinHeight><scan:MaxHeight>${h}</scan:MaxHeight><scan:MaxScanRegions>1</scan:MaxScanRegions><scan:SettingProfiles><scan:SettingProfile><scan:ColorModes><scan:ColorMode>BlackAndWhite1</scan:ColorMode><scan:ColorMode>Grayscale8</scan:ColorMode><scan:ColorMode>RGB24</scan:ColorMode></scan:ColorModes><scan:DocumentFormats><pwg:DocumentFormat>application/pdf</pwg:DocumentFormat><pwg:DocumentFormat>image/jpeg</pwg:DocumentFormat><scan:DocumentFormatExt>image/jpeg</scan:DocumentFormatExt></scan:DocumentFormats><scan:SupportedResolutions><scan:DiscreteResolutions>${[100, 200, 300, 600].map((r) => `<scan:DiscreteResolution><scan:XResolution>${r}</scan:XResolution><scan:YResolution>${r}</scan:YResolution></scan:DiscreteResolution>`).join('')}</scan:DiscreteResolutions></scan:SupportedResolutions></scan:SettingProfile></scan:SettingProfiles></scan:${name}>`;

/** A modern scanner. `glass` is a picture; `feeder` an array of them, used up as they're scanned. */
export async function fakeEscl({ glass, feeder = [], model = 'Imaginary OfficeJet 9000', slow = 0, jamAfter = Infinity } = {}) {
  const jobs = new Map();
  const log = [];
  let next = 1;
  let jammed = false;
  const self = await listen(async (req, res, body) => {
    log.push(`${req.method} ${req.url}`);
    const xml = (status, s) => { res.writeHead(status, { 'Content-Type': 'text/xml' }); res.end(`<?xml version="1.0" encoding="UTF-8"?>${s}`); };
    const ns = 'xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03" xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm"';
    const job = jobs.get(/^\/eSCL\/ScanJobs\/(\d+)/.exec(req.url)?.[1]);
    if (req.url === '/eSCL/ScannerCapabilities') return xml(200, `<scan:ScannerCapabilities ${ns}><pwg:Version>2.63</pwg:Version><pwg:MakeAndModel>${model}</pwg:MakeAndModel><pwg:SerialNumber>1</pwg:SerialNumber><scan:UUID>1c852a4d-b800-1f08-abcd-${String(self.port).padStart(12, '0')}</scan:UUID><scan:Platen>${esclSource('PlatenInputCaps', 2550, 3508)}</scan:Platen><scan:Adf>${esclSource('AdfSimplexInputCaps', 2550, 4200)}${esclSource('AdfDuplexInputCaps', 2550, 4200)}<scan:FeederCapacity>35</scan:FeederCapacity><scan:AdfOptions><scan:AdfOption>DetectPaperLoaded</scan:AdfOption><scan:AdfOption>Duplex</scan:AdfOption></scan:AdfOptions></scan:Adf></scan:ScannerCapabilities>`);
    if (req.url === '/eSCL/ScannerStatus') return xml(200, `<scan:ScannerStatus ${ns}><pwg:Version>2.63</pwg:Version><pwg:State>${jobs.size ? 'Processing' : 'Idle'}</pwg:State><scan:AdfState>${jammed ? 'ScannerAdfJam' : feeder.length ? 'ScannerAdfLoaded' : 'ScannerAdfEmpty'}</scan:AdfState></scan:ScannerStatus>`);
    if (req.url === '/eSCL/ScanJobs' && req.method === 'POST') {
      const x = one(parseXml(body), 'ScanSettings');
      const want = { from: say(x, 'InputSource'), dpi: number(x, 'XResolution'), width: number(x, 'Width') / 300, height: number(x, 'Height') / 300, gray: say(x, 'ColorMode') === 'Grayscale8', duplex: say(x, 'Duplex') === 'true' };
      const ok = ['Platen', 'Feeder'].includes(want.from) && [100, 200, 300, 600].includes(want.dpi) && number(x, 'YResolution') === want.dpi && want.width <= 8.5 && want.height <= (want.from === 'Platen' ? 3508 / 300 : 14) && want.width > 0
        && ['RGB24', 'Grayscale8'].includes(say(x, 'ColorMode')) && say(x, 'DocumentFormat') === 'image/jpeg' && say(x, 'ContentRegionUnits') === 'escl:ThreeHundredthsOfInches' && all(x, 'ScanRegion').length === 1;
      if (!ok) { log.push(`refused ${body}`); res.writeHead(409); return res.end(); }
      if (jobs.size) { res.writeHead(503); return res.end(); }
      if (want.from === 'Feeder' && !feeder.length) { res.writeHead(409); return res.end(); }
      jobs.set(String(next), { ...want, sent: 0, waits: 1 });
      self.last = want;
      // Like the real thing, it's wrong about its own address.
      res.writeHead(201, { Location: `http://HP123456.local/eSCL/ScanJobs/${next++}` });
      return res.end();
    }
    if (!job) { res.writeHead(404); return res.end(); }
    if (req.method === 'DELETE') { jobs.clear(); res.writeHead(200); return res.end(); }
    if (job.waits-- > 0) { res.writeHead(503); return res.end(); }
    if (slow) await new Promise((r) => setTimeout(r, slow));
    if (job.sent >= jamAfter) { jammed = true; res.writeHead(500); return res.end(); }
    const picture = job.from === 'Feeder' ? feeder.shift() : job.sent ? null : glass;
    if (!picture) { jobs.clear(); res.writeHead(404); return res.end(); }
    job.sent++;
    const jpeg = await look(picture, job);
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Transfer-Encoding': 'chunked' });
    return res.end(jpeg);
  });
  return Object.assign(self, { log, url: `http://127.0.0.1:${self.port}/eSCL/`, feeder });
}

/** One from 2009 that only knows WS-Scan. */
export async function fakeWsd({ glass, feeder = [] } = {}) {
  const log = [];
  let job = null;
  let ids = 100;
  const SCA = 'http://schemas.microsoft.com/windows/2006/08/wdp/scan';
  const self = await listen(async (req, res, body) => {
    const x = parseXml(body);
    const [action, id] = [say(x, 'Action'), say(x, 'MessageID')];
    log.push(action.split('/').pop());
    const wrap = (s, reply = `${action}Response`) => `<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:wscn="${SCA}" xmlns:wsdp="http://schemas.xmlsoap.org/ws/2006/02/devprof" xmlns:mex="http://schemas.xmlsoap.org/ws/2004/09/mex"><SOAP-ENV:Header><wsa:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</wsa:To><wsa:Action>${reply}</wsa:Action><wsa:MessageID>urn:uuid:0</wsa:MessageID><wsa:RelatesTo>${id}</wsa:RelatesTo></SOAP-ENV:Header><SOAP-ENV:Body>${s}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
    const send = (s) => { res.writeHead(200, { 'Content-Type': 'application/soap+xml' }); res.end(s); };
    const fault = (code) => { res.writeHead(400, { 'Content-Type': 'application/soap+xml' }); res.end(wrap(`<SOAP-ENV:Fault><SOAP-ENV:Code><SOAP-ENV:Value>SOAP-ENV:Sender</SOAP-ENV:Value><SOAP-ENV:Subcode><SOAP-ENV:Value>wscn:${code}</SOAP-ENV:Value></SOAP-ENV:Subcode></SOAP-ENV:Code></SOAP-ENV:Fault>`, 'http://schemas.xmlsoap.org/ws/2004/08/addressing/fault')); };
    if (action.endsWith('transfer/Get')) {
      return send(wrap(`<mex:Metadata><mex:MetadataSection><wsdp:ThisModel><wsdp:Manufacturer>Imaginary</wsdp:Manufacturer><wsdp:ModelName>LaserJet M1530</wsdp:ModelName></wsdp:ThisModel></mex:MetadataSection><mex:MetadataSection><wsdp:Relationship><wsdp:Hosted><wsa:EndpointReference><wsa:Address>http://10.99.99.99/Print</wsa:Address></wsa:EndpointReference><wsdp:Types>wprt:PrinterServiceType</wsdp:Types></wsdp:Hosted><wsdp:Hosted><wsa:EndpointReference><wsa:Address>http://10.99.99.99:${self.port}/Scan</wsa:Address></wsa:EndpointReference><wsdp:Types>wscn:ScannerServiceType</wsdp:Types><wsdp:ServiceId>uri:1/WSDScanner</wsdp:ServiceId></wsdp:Hosted></wsdp:Relationship></mex:MetadataSection></mex:Metadata>`));
    }
    if (action === `${SCA}/GetScannerElements`) {
      const names = all(x, 'Name').map((n) => n.text.replace(/^.*:/, ''));
      const source = (p, w, h) => `<wscn:${p}OpticalResolution><wscn:Width>600</wscn:Width><wscn:Height>600</wscn:Height></wscn:${p}OpticalResolution><wscn:${p}Resolutions><wscn:Widths><wscn:Width>150</wscn:Width><wscn:Width>300</wscn:Width><wscn:Width>600</wscn:Width></wscn:Widths><wscn:Heights><wscn:Height>150</wscn:Height><wscn:Height>300</wscn:Height></wscn:Heights></wscn:${p}Resolutions><wscn:${p}Color><wscn:ColorEntry>BlackAndWhite1</wscn:ColorEntry><wscn:ColorEntry>Grayscale8</wscn:ColorEntry><wscn:ColorEntry>RGB24</wscn:ColorEntry></wscn:${p}Color><wscn:${p}MinimumSize><wscn:Width>100</wscn:Width><wscn:Height>100</wscn:Height></wscn:${p}MinimumSize><wscn:${p}MaximumSize><wscn:Width>${w}</wscn:Width><wscn:Height>${h}</wscn:Height></wscn:${p}MaximumSize>`;
      const parts = {
        ScannerConfiguration: `<wscn:ScannerConfiguration><wscn:DeviceSettings><wscn:FormatsSupported><wscn:FormatValue>dib</wscn:FormatValue><wscn:FormatValue>exif</wscn:FormatValue><wscn:FormatValue>pdf-a</wscn:FormatValue></wscn:FormatsSupported><wscn:ContentTypesSupported><wscn:ContentTypeValue>Auto</wscn:ContentTypeValue></wscn:ContentTypesSupported></wscn:DeviceSettings><wscn:Platen>${source('Platen', 8500, 11690)}</wscn:Platen><wscn:ADF><wscn:ADFSupportsDuplex>0</wscn:ADFSupportsDuplex><wscn:ADFFront>${source('ADF', 14000, 8500)}</wscn:ADFFront></wscn:ADF></wscn:ScannerConfiguration>`,
        ScannerStatus: `<wscn:ScannerStatus><wscn:ScannerCurrentTime>2009-01-01T00:00:00Z</wscn:ScannerCurrentTime><wscn:ScannerState>Idle</wscn:ScannerState><wscn:ScannerStateReasons><wscn:ScannerStateReason>None</wscn:ScannerStateReason></wscn:ScannerStateReasons></wscn:ScannerStatus>`,
      };
      return send(wrap(`<wscn:GetScannerElementsResponse><wscn:ScannerElements>${names.map((n) => `<wscn:ElementData Name="wscn:${n}" Valid="${Boolean(parts[n])}">${parts[n] ?? ''}</wscn:ElementData>`).join('')}</wscn:ScannerElements></wscn:GetScannerElementsResponse>`));
    }
    if (action === `${SCA}/CreateScanJob`) {
      const t = one(x, 'DocumentParameters');
      const front = one(t, 'MediaFront');
      const region = one(front, 'ScanRegion');
      const want = { from: say(t, 'InputSource'), dpi: number(one(front, 'Resolution'), 'Width'), width: number(region, 'ScanRegionWidth') / 1000, height: number(region, 'ScanRegionHeight') / 1000, gray: say(front, 'ColorProcessing') === 'Grayscale8' };
      self.last = want;
      if (!say(x, 'JobInformation') || say(t, 'Format') !== 'exif' || ![150, 300].includes(want.dpi) || want.width > 8.5 || want.height > 14) return fault('ClientErrorInvalidArgs');
      if (want.from === 'ADF' && !feeder.length) return fault('ClientErrorNoImagesAvailable');
      job = { ...want, id: ids++, token: 'a&b' };
      return send(wrap(`<wscn:CreateScanJobResponse><wscn:JobId>${job.id}</wscn:JobId><wscn:JobToken>a&amp;b</wscn:JobToken><wscn:ImageInformation/></wscn:CreateScanJobResponse>`));
    }
    if (action === `${SCA}/RetrieveImage`) {
      if (!job || number(x, 'JobId') !== job.id || say(x, 'JobToken') !== job.token) return fault('ClientErrorJobIdNotFound');
      const picture = job.from === 'ADF' ? feeder.shift() : glass;
      if (!picture) { job = null; return fault('ClientErrorNoImagesAvailable'); }
      const jpeg = await look(picture, job);
      const mark = 'uuid:4a0b';
      res.writeHead(200, { 'Content-Type': `multipart/related; boundary="${mark}"; type="application/xop+xml"` });
      return res.end(Buffer.concat([
        Buffer.from(`--${mark}\r\nContent-Type: application/xop+xml\r\nContent-ID: <0>\r\n\r\n${wrap('<wscn:RetrieveImageResponse><wscn:ScanData><xop:Include xmlns:xop="http://www.w3.org/2004/08/xop/include" href="cid:1"/></wscn:ScanData></wscn:RetrieveImageResponse>')}\r\n--${mark}\r\nContent-Type: image/jpeg\r\nContent-ID: <1>\r\n\r\n`),
        jpeg, Buffer.from(`\r\n--${mark}--\r\n`)]));
    }
    if (action === `${SCA}/CancelJob`) { job = null; return send(wrap('<wscn:CancelJobResponse/>')); }
    return fault('ClientErrorUnknown');
  });
  return Object.assign(self, { log, feeder, url: `http://127.0.0.1:${self.port}/Scan`, device: `http://127.0.0.1:${self.port}/` });
}

/** A test page of `width` × `height` inches with a number on it, as the scanner's glass would see it. */
export const sheet = (text, { width = 8.5, height = 11.69, dpi = 100 } = {}) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width * dpi}" height="${height * dpi}"><rect width="100%" height="100%" fill="#fdfdfb"/><rect x="60" y="60" width="200" height="90" fill="#c8324b"/><rect x="${width * dpi - 260}" y="${height * dpi - 150}" width="200" height="90" fill="#1d6fa5"/><text x="80" y="430" font-size="220" font-family="sans-serif">${text}</text></svg>`)).withMetadata({ density: dpi }).png().toBuffer();

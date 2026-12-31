import http from 'node:http';
import { decodeIpp, encodeIpp, OP } from '../src/core/ipp/codec.js';

/** An all-in-one with a fax line, answering at two addresses. */
export async function fakePrinter({ fax = true } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      const ask = decodeIpp(Buffer.concat(parts));
      seen.push({ url: req.url, code: ask.code, groups: ask.groups });
      const answer = (code, attrs = [], group = 'printer') => res.writeHead(200, { 'Content-Type': 'application/ipp' }).end(encodeIpp({ code, requestId: ask.requestId, groups: [['operation', [['charset', 'attributes-charset', 'utf-8'], ['language', 'attributes-natural-language', 'en']]], ...(attrs.length ? [[group, attrs]] : [])] }));
      if (ask.code === OP.getPrinterAttributes) {
        return answer(0, [['keyword', 'ipp-versions-supported', '2.0'], ['text', 'printer-make-and-model', 'Acme OfficeJet 1'], ['mimeType', 'document-format-supported', ['application/pdf', 'image/pwg-raster']], ['enum', 'printer-state', 3], ['keyword', 'printer-state-reasons', 'none'], ['keyword', 'media-supported', ['na_letter_8.5x11in', 'na_index-4x6_4x6in']], ['keyword', 'media-default', 'na_letter_8.5x11in'], ['boolean', 'color-supported', true], ['name', 'marker-names', ['Black', 'Cyan', 'Magenta', 'Yellow']], ['integer', 'marker-levels', [80, 35, 60, 90]], ['keyword', 'marker-types', ['ink-cartridge', 'ink-cartridge', 'ink-cartridge', 'ink-cartridge']],
          ['keyword', 'media-type-supported', ['stationery', 'photographic-glossy', 'envelope']], ['uri', 'printer-more-info', 'http://127.0.0.1/settings'], ['enum', 'operations-supported', [2, 4, 9, 10, 11, 0x3c]], ['keyword', 'job-creation-attributes-supported', ['copies', 'media', 'media-col', 'sides']],
          ...(fax && req.url === '/ipp/faxout' ? [['keyword', 'ipp-features-supported', 'faxout'], ['uriScheme', 'destination-uri-schemes-supported', 'tel']] : [])]);
      }
      if (ask.code === OP.printJob) return answer(0, [['integer', 'job-id', 7], ['uri', 'job-uri', `ipp://127.0.0.1${req.url}/7`], ['enum', 'job-state', 9]], 'job');
      return answer(0, [['integer', 'job-id', 7], ['enum', 'job-state', 9], ['keyword', 'job-state-reasons', 'job-completed-successfully']], 'job');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `ipp://127.0.0.1:${server.address().port}/ipp/print`, seen, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

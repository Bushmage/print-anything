// Working out which language a printer speaks from what it says about itself.

/** Parse an IEEE 1284 device ID: "MFG:HP;MDL:LaserJet 4;CMD:PCL,PJL,POSTSCRIPT;" */
export function parseDeviceId(id) {
  const out = {};
  for (const pair of String(id ?? '').split(';')) {
    const at = pair.indexOf(':');
    if (at > 0) out[pair.slice(0, at).trim().toUpperCase()] = pair.slice(at + 1).trim();
  }
  return {
    make: out.MFG ?? out.MANUFACTURER ?? '',
    model: out.MDL ?? out.MODEL ?? '',
    description: out.DES ?? out.DESCRIPTION ?? '',
    serial: out.SN ?? out.SERN ?? out.SERIALNUMBER ?? '',
    commands: (out['COMMAND SET'] ?? out.CMD ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  };
}

export function displayModel({ make, model, description }) {
  const m = (model || description || '').trim();
  if (!m) return make || '';
  const short = make.replace(/^Hewlett-Packard$/i, 'HP').replace(/\s+(technologies|electronics|corporation|corp|inc|co|ltd)\b.*$/i, '');
  return !short || m.toLowerCase().startsWith(short.toLowerCase()) ? m : `${short} ${m}`;
}

const byCommand = [
  // Label languages first: Zebra units often also claim others in emulation.
  [/^(ZPL|ZPLII)/, 'zpl'], [/^EPL/, 'epl'], [/^(TSPL|TSC)/, 'tspl'], [/^(ESC\/?POS|EPSON ESC\/POS)/, 'escpos'],
  [/^(PCLXL|PCL ?XL|PCL ?6)/, 'pclxl'], [/^(PCL5|PCL3GUI5|PCL$|PCL ?5|HPPCL|PCL ?4)/, 'pcl5'], [/^(POSTSCRIPT|PS$|PS3|PS2|POSTSCPT|BR-?SCRIPT|KPDL)/, 'postscript'],
];

/** Pick the most dependable language from a device's command set. */
export function languageFromCommands(commands) {
  const found = new Set();
  for (const c of commands) for (const [re, lang] of byCommand) if (re.test(c)) found.add(lang);
  // PCL 5 raster is the most uniformly implemented; XL only when it's the only PCL on offer.
  return ['zpl', 'epl', 'tspl', 'escpos', 'pcl5', 'postscript', 'pclxl'].find((l) => found.has(l)) ?? null;
}

const byModel = [
  [/\b(zebra|ztc|zd\d{3}|zt\d{3}|gk4\d{2}|gx4\d{2}|gc4\d{2}|lp ?28\d{2}|zp ?4\d{2}|zp ?5\d{2}|qln\d{3}|zq\d{3})/i, 'zpl'],
  [/\b(tsc|rollo|munbyn|polono|xprinter xp-?4\d{2}|idprt|hprt|gprinter|godex|phomemo|jadens|nelko)/i, 'tspl'],
  [/\b(tm-?[tmulh]\d{1,3}|tsp\d{3}|bixolon|srp-?\d{3}|star mc|mc-?print|pos-?(58|80)|xprinter|receipt|thermal|epson tm|ct-?s\d{3}|rp-?\d{3}\b)/i, 'escpos'],
  // Any network printer built for offices since the 90s: PCL 5 is the safe bet.
  [/\b(laserjet|officejet|designjet|business inkjet|hl-|mfc-|dcp-|docuprint|workcentre|phaser|versalink|altalink|imagerunner|aficio|bizhub|ecosys|taskalfa|kyocera|ricoh|lexmark|oki|sharp mx|e-?studio|jetdirect)/i, 'pcl5'],
];

export function languageFromModel(text) {
  for (const [re, lang] of byModel) if (re.test(text ?? '')) return lang;
  return null;
}

/** Host-based printers that only work with the maker's own driver. */
export function needsVendorDriver(commands, model) {
  if (commands.length && !languageFromCommands(commands)) {
    if (commands.some((c) => /(ZJS|ZJSTREAM|GDI|SPL|CAPT|UFR|HBPL|HIPERC|LAVA|QPDL|HBP|XQX|ACL)/.test(c))) return true;
  }
  return /laserjet (p1\d{3}|m110\d|pro p1\d{3}|10[012]\d\b)|\bLBP-?\d{3,4}\b.*capt/i.test(model ?? '') && !commands.length;
}

export const kindOf = (language) => (language === 'escpos' ? 'receipt' : ['zpl', 'tspl', 'epl'].includes(language) ? 'label' : 'page');

// The decision at the heart of setup: given what a printer says about itself, how do we talk to it?
import { languageFromCommands, languageFromModel } from '../device-id.js';
import { findPrinter } from './catalog.js';
import { load } from './data.js';

/** Bundled drivers worth using even if the printer also claims a standard language: inkjets call theirs "PCL" too. */
const OWN = /^(hp|escpr|splix|foo|brlaser|capt|carps|kodak|dymo|kpsl|foomatic|m2300w|sag):|^gp:(bjc|escp2|lexmark)/;
/** …except HP's drivers for printers that really do speak ordinary PCL. */
const plain = (ref) => ref.startsWith('hp:') && /hpPrinterLanguage:\s*"(ljmono|ljcolor|ljfastraster)"/.test(load('ppd-hp')[ref.slice(3)] ?? '');
const LANG = { postscript: 'postscript', pcl5: 'pcl5', pclxl: 'pclxl' };

/**
 * @param {{make?: string, model?: string, commands?: string[], usb?: string, about?: string}} id
 * @returns {{language: string, driver?: string, name?: string, similar?: boolean, firmware?: boolean}|null}
 */
export function matchPrinter({ make, model, commands = [], usb, about }) {
  const spoken = languageFromCommands(commands);
  const known = findPrinter({ make, model, usb });
  const own = known?.drivers.find((d) => OWN.test(d) && !(spoken && plain(d)));
  // A lookalike's driver is a guess; the printer's own word is better.
  if (own && (known.exact || !spoken)) return { language: 'driver', driver: own, name: known.name, similar: !known.exact, firmware: known.firmware };
  // Every Epson that says "ESCPR" takes the same commands, listed or not.
  if (!own && /epson/i.test(`${make} ${model}`) && commands.some((c) => /^ESCPR/.test(c))) return { language: 'driver', driver: 'escpr:Epson-ET-2720_Series-epson-escpr-en', name: model, similar: true };
  if (spoken) return { language: spoken };
  if (known) return fromDriver(known.drivers[0], known);
  const guess = languageFromModel(about ?? model);
  return guess ? { language: guess } : null;
}

export function fromDriver(ref, known) {
  if (ref.startsWith('lang:')) return { language: LANG[ref.slice(5)] ?? 'pcl5', name: known?.name };
  return { language: 'driver', driver: ref, name: known?.name, similar: known ? !known.exact : false, firmware: known?.firmware };
}

const FAMILIES = {
  hp: 'HP (HPLIP)', escpr: 'Epson ESC/P-R', splix: 'SpliX', foo: 'foo2zjs', brlaser: 'brlaser', capt: 'Canon CAPT', carps: 'Canon CARPS', kodak: 'Kodak ESP (c2esp)', dymo: 'DYMO', kpsl: 'Kyocera KPSL',
  foomatic: 'Foomatic', m2300w: 'm2300w', sag: 'SAG-GDI', gp: 'Gutenprint', cups: 'CUPS',
};
export const driverTitle = (ref) => FAMILIES[ref?.split(':')[0]] ?? 'bundled';

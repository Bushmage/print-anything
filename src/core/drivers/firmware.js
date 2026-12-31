// Some small HP LaserJets have no memory of their own: they forget how to print every time they're switched off, and
// expect the computer to send their start-up software again. HP doesn't allow anyone else to hand that file out,
// so the person supplies it once and PrintAnything takes care of it from then on.
import { PlainError } from '../errors.js';

/** Wrap a raw image the way the printer's loader wants it. Files that are already wrapped pass through. */
export function wrapFirmware(file) {
  const b = Buffer.from(file);
  const size = Buffer.alloc(4);
  if (b.length > 16 && b.length < 8e6) {
    if (b.subarray(0, 4).equals(Buffer.from([0xbe, 0xef, 0x41, 0x42])) || b.subarray(0, 4).toString('latin1') === '\x1b%-1') return b;
    if (b.subarray(0, 4).toString('latin1') === '\x7fELF' && b.length % 2 === 0) {
      size.writeUInt32BE(b.length + 16);
      const section = Buffer.from([0xc0, 0xde, ...Buffer.from('ABCDEFGH'), 0, 0]);
      const body = Buffer.concat([section, b]);
      let sum = 0;
      for (let i = 0; i < body.length; i += 2) sum += body.readUInt16LE(i);
      while (sum > 0xffff) sum = (sum & 0xffff) + Math.floor(sum / 65536);
      const tail = Buffer.from([0xff, 0xff, 0, 0]);
      tail.writeUInt16LE(~sum & 0xffff, 2);
      return Buffer.concat([Buffer.from([0xbe, 0xef]), Buffer.from('ABCDEFGH'), size, Buffer.alloc(3), body, tail]);
    }
    if (b.subarray(0, 2).toString('latin1') === '20') {
      size.writeUInt32BE(b.length - 8);
      return Buffer.concat([Buffer.from('\x1b%-12345X@PJL ENTER LANGUAGE=ACL\r\n'), Buffer.from([0x00, 0xac, 0xc0, 0xde]), size, b, Buffer.from('\x1b%-12345X')]);
    }
  }
  throw new PlainError('That isn’t a start-up file for this printer. Its name usually looks like sihp1020.dl or sihp1020.img.', 'firmware');
}

/** Once it's awake, the printer adds its firmware version to its description. */
export const needsFirmware = (deviceId) => Boolean(deviceId) && !/FWVER/i.test(deviceId);

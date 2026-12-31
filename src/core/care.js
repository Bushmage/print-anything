// Looking after a printer: the odd jobs its maker's own app would otherwise be needed for.

const REMOTE = Buffer.from('\x1b@\x1b(R\x08\0\0REMOTE1', 'latin1');
const EXIT = Buffer.from('\x1b\0\0\0\x1b\0\f\x1b\0\x1b\0', 'latin1');
// Newer Epsons wait in packet mode until told otherwise.
const WAKE = Buffer.from('\0\0\0\x1b\x01@EJL 1284.4\n@EJL     \n\x1b@', 'latin1');
const command = (name, ...args) => Buffer.from([...Buffer.from(name), args.length, 0, ...args]);

/** Epson's own housekeeping commands, the ones Gutenprint's escputil sends. */
const EPSON = {
  clean: Buffer.concat([WAKE, REMOTE, command('CH', 0, 0), EXIT]),
  check: Buffer.concat([WAKE, REMOTE, command('VI', 0, 0), command('NC', 0, 0x10), command('NC', 0, 0), EXIT]),
};

const isEpsonInkjet = (p) => p.language === 'driver' && /^(escpr:|gp:escp2-)/.test(p.caps.driver ?? '');

/** What PrintAnything can do for this printer itself. */
export const chores = (p) => (isEpsonInkjet(p) ? ['clean', 'check'] : []);
export const choreData = (p, chore) => (chores(p).includes(chore) ? EPSON[chore] : null);
export const CHORES = { clean: 'Clean print heads', check: 'Print head test' };

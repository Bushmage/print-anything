import { PlainError } from './errors.js';

/** Any failure, as something a person can act on. */
export function explain(e, printerName = 'the printer') {
  if (e instanceof PlainError) return e.message;
  const code = e?.code ?? e?.cause?.code;
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return `Can’t reach ${printerName}. Check that it’s switched on and on the same network as this computer.`;
  }
  if (['ECONNRESET', 'EPIPE'].includes(code)) return `${printerName} dropped the connection partway through. Try again.`;
  if (code === 'ENOENT' && e.path) return 'That file has been moved or deleted.';
  if (code === 'EACCES') return 'This computer won’t allow access to that. Check your permissions.';
  if (e?.status === 0x0507) return `${printerName} is busy.`;
  if (e?.status === 0x0506) return `${printerName} isn’t accepting jobs right now. Check its screen.`;
  if (e?.status === 0x040a) return `${printerName} couldn’t read the document.`;
  if (e?.status) return `${printerName} turned the job down (code ${e.status.toString(16)}).`;
  return `Something went wrong while printing. (${e?.message ?? 'unknown'})`;
}

export const isUnreachable = (e) => ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(e?.code);

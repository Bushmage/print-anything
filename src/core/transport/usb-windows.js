// Windows gives every USB printer a plain read-write pipe (usbprint.sys), whether or not a driver is installed.
// This finds those pipes and opens them.
import koffi from 'koffi';
import { PlainError } from '../errors.js';

const setup = koffi.load('setupapi.dll');
const kernel = koffi.load('kernel32.dll');

const GUID = koffi.struct('GUID', { a: 'uint32', b: 'uint16', c: 'uint16', d: koffi.array('uint8', 8) });
const Interface = koffi.struct('SP_DEVICE_INTERFACE_DATA', { cbSize: 'uint32', guid: GUID, flags: 'uint32', reserved: 'uintptr_t' });
const Overlapped = koffi.struct('OVERLAPPED', { internal: 'uintptr_t', internalHigh: 'uintptr_t', offset: 'uint32', offsetHigh: 'uint32', event: 'void *' });

const SetupDiGetClassDevsW = setup.func('void * __stdcall SetupDiGetClassDevsW(const GUID *guid, const void *enumerator, void *window, uint32 flags)');
const SetupDiEnumDeviceInterfaces = setup.func('bool __stdcall SetupDiEnumDeviceInterfaces(void *set, void *info, const GUID *guid, uint32 index, _Inout_ SP_DEVICE_INTERFACE_DATA *data)');
const SetupDiGetDeviceInterfaceDetailW = setup.func('bool __stdcall SetupDiGetDeviceInterfaceDetailW(void *set, const SP_DEVICE_INTERFACE_DATA *data, void *detail, uint32 size, _Out_ uint32 *needed, void *info)');
const SetupDiDestroyDeviceInfoList = setup.func('bool __stdcall SetupDiDestroyDeviceInfoList(void *set)');
const CreateFileW = kernel.func('void * __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *security, uint32 creation, uint32 flags, void *template)');
const CloseHandle = kernel.func('bool __stdcall CloseHandle(void *h)');
const CancelIoEx = kernel.func('bool __stdcall CancelIoEx(void *h, void *overlapped)');
const GetLastError = kernel.func('uint32 __stdcall GetLastError()');
const CreateEventW = kernel.func('void * __stdcall CreateEventW(void *security, bool manual, bool initial, void *name)');
const WriteFile = kernel.func('bool __stdcall WriteFile(void *h, const void *data, uint32 size, void *written, void *overlapped)');
const ReadFile = kernel.func('bool __stdcall ReadFile(void *h, void *data, uint32 size, void *read, void *overlapped)');
const DeviceIoControl = kernel.func('bool __stdcall DeviceIoControl(void *h, uint32 code, void *input, uint32 inputSize, void *output, uint32 outputSize, void *returned, void *overlapped)');
const GetOverlappedResult = kernel.func('bool __stdcall GetOverlappedResult(void *h, void *overlapped, _Out_ uint32 *count, bool wait)');

const USB_PRINTERS = { a: 0x28d78fad, b: 0x5a12, c: 0x11d1, d: [0xae, 0x5b, 0x00, 0x00, 0xf8, 0x03, 0xa8, 0xc2] };
const PRESENT_INTERFACES = 0x02 | 0x10;
const GET_1284_ID = 0x220034;
const PENDING = 997;
const invalid = (h) => !h || BigInt.asIntN(64, BigInt(koffi.address(h))) === -1n;

/** One read, write or question that finishes in its own time, without holding up the rest of the app. */
class Transfer {
  constructor(size) {
    this.memory = koffi.alloc('uint8', size);
    this.overlapped = koffi.alloc(Overlapped, 1);
    this.event = CreateEventW(null, true, false, null);
  }

  async run(handle, start) {
    koffi.encode(this.overlapped, Overlapped, { internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event: this.event });
    if (!start(this.memory, this.overlapped)) { const code = GetLastError(); if (code !== PENDING) throw failure(code); }
    const count = [0];
    const ok = await new Promise((resolve, reject) => { GetOverlappedResult.async(handle, this.overlapped, count, true, (e, r) => (e ? reject(e) : resolve(r))); });
    if (!ok) throw failure(GetLastError());
    return count[0];
  }

  free() { CloseHandle(this.event); koffi.free(this.memory); koffi.free(this.overlapped); }
}

function failure(code) {
  if ([2, 21, 22, 31, 433, 1167].includes(code)) return new PlainError('The printer was unplugged or switched off.', 'unplugged');
  if (code === 5 || code === 32) return new PlainError('Another program is using the printer. Close it, or remove the printer from Windows, then try again.', 'busy');
  return Object.assign(new Error(`Windows error ${code}`), { code: `WIN${code}` });
}

const openHandle = (path) => {
  const handle = CreateFileW(path, 0xc0000000, 0x3, null, 3, 0x40000000, null); // read and write, shared, existing, overlapped
  if (invalid(handle)) throw failure(GetLastError());
  return handle;
};

function paths() {
  const set = SetupDiGetClassDevsW(USB_PRINTERS, null, null, PRESENT_INTERFACES);
  if (invalid(set)) return [];
  const found = [];
  try {
    for (let i = 0; i < 64; i++) {
      const data = { cbSize: koffi.sizeof(Interface), guid: { a: 0, b: 0, c: 0, d: Array(8).fill(0) }, flags: 0, reserved: 0 };
      if (!SetupDiEnumDeviceInterfaces(set, null, USB_PRINTERS, i, data)) break;
      const detail = Buffer.alloc(2048);
      detail.writeUInt32LE(process.arch === 'ia32' ? 6 : 8, 0);
      if (SetupDiGetDeviceInterfaceDetailW(set, data, detail, detail.length, [0], null)) found.push(detail.toString('utf16le', 4).split('\0')[0]);
    }
  } finally { SetupDiDestroyDeviceInfoList(set); }
  return found;
}

async function askId(path) {
  let handle;
  try { handle = openHandle(path); } catch { return ''; }
  const t = new Transfer(1024);
  try {
    const n = await t.run(handle, (memory, overlapped) => DeviceIoControl(handle, GET_1284_ID, null, 0, memory, 1024, null, overlapped));
    return Buffer.from(koffi.decode(t.memory, koffi.array('uint8', n))).subarray(2).toString('latin1').replace(/\0.*$/s, '').trim(); // two bytes of length first
  } catch { return ''; } finally { t.free(); CloseHandle(handle); }
}

export async function list() {
  return Promise.all(paths().map(async (path) => ({ path, deviceId: await askId(path) })));
}

export async function open(path) {
  const handle = openHandle(path);
  const out = new Transfer(65536);
  const into = new Transfer(4096);
  let closing = null;
  let reading = null;
  let writing = null;
  return {
    async write(chunk) {
      for (let done = 0; done < chunk.length && !closing;) {
        const part = chunk.subarray(done, done + 65536);
        koffi.encode(out.memory, koffi.array('uint8', part.length), part);
        writing = out.run(handle, (memory, overlapped) => WriteFile(handle, memory, part.length, null, overlapped));
        try { done += await writing; } catch (e) { if (!closing) throw e; } finally { writing = null; }
      }
    },
    replies: (async function* () {
      while (!closing) {
        let n = 0;
        reading = into.run(handle, (memory, overlapped) => ReadFile(handle, memory, 4096, null, overlapped));
        try { n = await reading; } catch { return; } finally { reading = null; }
        if (n) yield Buffer.from(koffi.decode(into.memory, koffi.array('uint8', n))); else await new Promise((r) => setTimeout(r, 15));
      }
    })(),
    close() {
      closing ??= (async () => {
        CancelIoEx(handle, null);
        await Promise.allSettled([reading, writing]); // Windows owns the buffers until these return
        out.free(); into.free(); CloseHandle(handle);
      })();
      return closing;
    },
  };
}

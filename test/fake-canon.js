// A Canon LBP2900 as far as its USB port goes: answers every CAPT command and counts the pages it's told to print.
export function fakeCanon() {
  const waiting = [];
  let wake = () => {};
  let closed = false;
  let left = Buffer.alloc(0);
  const printer = { started: 0, printed: 0, data: 0, commands: [] };
  const say = (cmd, body) => {
    const b = Buffer.alloc(4 + body.length);
    b.writeUInt16LE(cmd, 0); b.writeUInt16LE(b.length, 2); body.copy(b, 4);
    waiting.push(b); wake();
  };
  const status = (size) => {
    const s = Buffer.alloc(size);
    s[1] = 0x01; s[4] = 0x0f; // "more to tell", plenty of buffer
    if (size > 20) { s.writeUInt16LE(printer.started, 14); for (const at of [16, 18, 20]) s.writeUInt16LE(printer.printed, at); s[10] = 1; }
    return s;
  };
  printer.write = (chunk) => {
    left = Buffer.concat([left, chunk]);
    while (left.length >= 4 && left.length >= left.readUInt16LE(2)) {
      const cmd = left.readUInt16LE(0); const size = left.readUInt16LE(2);
      const body = left.subarray(4, size);
      left = left.subarray(size);
      printer.commands.push(cmd);
      if (cmd === 0xd0a9) { printer.started++; continue; }
      if (cmd === 0xc0a0) { printer.data += body.length; continue; }
      if (cmd === 0xc0a4) continue;
      if (cmd === 0xe0a7) printer.printed = body.readUInt16LE(0);
      say(cmd, cmd === 0xa0a8 ? status(40) : cmd === 0xe0a0 ? status(6) : Buffer.alloc(12));
    }
  };
  printer.replies = (async function* () {
    while (!closed) { if (waiting.length) yield waiting.shift(); else await new Promise((r) => { wake = r; }); }
  })();
  printer.close = () => { closed = true; wake(); };
  return printer;
}

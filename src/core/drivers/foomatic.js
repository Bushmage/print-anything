// Works out a command line the way foomatic-rip does, from the tables in a printer description.

const unescape = (s) => s.replace(/&&\s*\n/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function parseFoomatic(ppd) {
  const options = {};
  const of = (n) => (options[n] ??= { settings: {}, spot: 'A', order: 100 });
  for (const [, name, type, , spot, order] of ppd.matchAll(/^\*FoomaticRIPOption (\S+): (\w+) (\w+) (\w)(?: ([\d.]+))?/gm)) Object.assign(of(name), { type, spot, order: Number(order ?? 100) });
  for (const [, name, value, text] of ppd.matchAll(/^\*FoomaticRIPOptionSetting ([^=:\s]+)(?:=([^:]+))?: "([^"]*)"/gm)) of(name).settings[value?.trim() ?? 'True'] = unescape(text);
  for (const [, name, value] of ppd.matchAll(/^\*Default(\w+): *(\S+)/gm)) if (options[name]) options[name].default = value;
  // Options with a single choice are left out of the visible lists and always apply.
  for (const o of Object.values(options)) if (!o.default && o.type === 'enum' && Object.keys(o.settings).length === 1) [o.default] = Object.keys(o.settings);
  const line = unescape(/^\*FoomaticRIPCommandLine: "([^"]*)"/m.exec(ppd)?.[1] ?? '');
  return { options, line };
}

/** @returns {Record<string, string>} what goes in each lettered spot of the command line */
export function foomaticArgs({ options }, chosen) {
  const value = {};
  for (const [n, o] of Object.entries(options)) value[n] = chosen[n] ?? o.default;
  // Composite options stand for settings of several others: "DriverResolution=600x600dpi GSResolution=600x600dpi".
  for (const [n, o] of Object.entries(options)) {
    const text = o.settings[value[n]];
    if (!text || !/^(\w+=\S+\s*)+$/.test(text)) continue;
    const parts = text.trim().split(/\s+/).map((t) => t.split('='));
    if (parts.every(([k]) => options[k])) { for (const [k, v] of parts) value[k] = v; o.composite = true; }
  }
  const spots = {};
  for (const [n, o] of Object.entries(options).sort((a, b) => a[1].order - b[1].order)) {
    if (o.composite) continue;
    const text = o.type === 'bool' ? (value[n] === 'True' ? o.settings.True : '') : o.settings[value[n]];
    if (text) spots[o.spot] = (spots[o.spot] ?? '') + text;
  }
  return spots;
}

export const words = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean);

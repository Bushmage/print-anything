#!/usr/bin/env python3
"""Asks the foo2* wrapper scripts, for every printer, paper and choice, how they would run their encoder.

The scripts hold years of per-model measurements (clipping, paper codes, page sizes in dots) as shell code. Rather
than retype them, run them with a stand-in Ghostscript and stand-in encoders that only write down their arguments.
Usage: foo-table.py FOO2ZJS_SOURCE OUTPUT.json"""
import concurrent.futures, glob, json, os, re, shutil, subprocess, sys, tempfile
src, target = map(os.path.abspath, sys.argv[1:3])
bin = tempfile.mkdtemp()
def script(name, text):
    with open(f'{bin}/{name}', 'w') as f: f.write('#!/bin/sh\n' + text)
    os.chmod(f'{bin}/{name}', 0o755)
script('gs', 'case "$1" in --version) echo 8.71; exit;; esac\nprintf "%s\\n" "$@" > "$REC.gs"\n')
script('foo2zjs-pstops', 'cat\n')
script('foo2zjs-icc2ps', 'exit 0\n')
for w in glob.glob(src + '/foo2*-wrapper.in'):
    name = os.path.basename(w)[:-3]
    with open(w) as f: text = f.read()
    text = text.replace('GSBIN=${GSBIN-gs}', 'GSBIN=gs')
    with open(f'{bin}/{name}', 'w') as f: f.write(text)
    os.chmod(f'{bin}/{name}', 0o755)
for x in 'foo2zjs foo2hp foo2qpdl foo2hbpl2 foo2hiperc foo2lava foo2xqx foo2slx foo2oak foo2ddst'.split():
    script(x, 'cat > /dev/null\nprintf "%s\\n" "$(basename "$0")" "$@" > "$REC.enc"\n')

def read(ppd):
    with open(ppd, errors='replace') as f: t = f.read()
    options = {}
    for m in re.finditer(r'^\*FoomaticRIPOptionSetting ([^=\s]+)=([^:]+): "([^"]*)"', t, re.M): options.setdefault(m[1], {})[m[2].strip()] = m[3].replace('&quot;', '"')
    defaults = dict(re.findall(r'^\*Default(\w+): *(\S+)', t, re.M))
    order = {m[1]: float(m[2] or 100) for m in re.finditer(r'^\*FoomaticRIPOption (\w+): \w+ \w+ \w+ ?(\d*)', t, re.M)}
    return options, defaults, order, re.search(r'^\*FoomaticRIPCommandLine: "([^"]+)"', t, re.M)[1]

def run(command):
    rec = tempfile.mktemp(dir=bin)
    env = {'PATH': f'{bin}:/usr/bin:/bin', 'REC': rec, 'HOME': bin}
    p = subprocess.run(['sh', '-c', command], env=env, input=b'', capture_output=True, cwd=bin, timeout=60)
    try:
        gs = open(rec + '.gs').read().split('\n'); enc = open(rec + '.enc').read().split('\n')[:-1]
        os.unlink(rec + '.gs'); os.unlink(rec + '.enc')
    except FileNotFoundError: return {'error': p.stderr.decode(errors='replace')[-200:]}
    dev = ' '.join(a for a in gs if re.match(r'-sDEVICE|-dcups', a))
    keep, i = [], 1
    while i < len(enc): # the job and user name are ours to fill in
        if enc[i] in ('-J', '-U'): i += 2; continue
        if not re.match(r'-D\d', enc[i]) and enc[i]: keep.append(enc[i])
        i += 1
    return {'program': enc[0], 'args': keep, 'device': dev}

def variants(options, defaults):
    color = [None]
    if 'ColorMode' in options:
        c = [k for k in options['ColorMode'] if k in ('Color', 'ICM')] or [k for k in options['ColorMode'] if not re.match('Mono|Gray|Grey|Default', k)]
        mono = [k for k in options['ColorMode'] if re.match('Mono', k)]
        color = [('gray', mono[0])] if mono else []
        if c: color.append(('color', c[0]))
    duplex = [('off', None)]
    if 'Duplex' in options:
        d = options['Duplex']; duplex = []
        for key, names in {'off': ['None'], 'long': ['DuplexNoTumble'], 'short': ['DuplexTumble']}.items():
            for n in names:
                if n in d: duplex.append((key, n))
    for c in color:
        for d in duplex:
            for q in (['normal', 'draft'] if 'draft' in options.get('Quality', {}) else ['normal']):
                yield (c[0] if c else 'gray'), c and c[1], d[0], d[1], q

jobs, table = {}, {}
for ppd in sorted(glob.glob(src + '/PPD/*.ppd')):
    options, defaults, order, line = read(ppd)
    name = os.path.basename(ppd)[:-4]
    table[name] = {}
    for size in options.get('PageSize', {}):
        if size == 'Custom': continue
        for color, cval, duplex, dval, q in variants(options, defaults):
            pick = {k: v for k, v in defaults.items() if k in options}
            pick.update({'PageSize': size, 'Quality': q})
            if cval: pick['ColorMode'] = cval
            if dval: pick['Duplex'] = dval
            text = ''.join(options[k].get(v, '') for k, v in sorted(pick.items(), key=lambda kv: order.get(kv[0], 100)) if k in options)
            command = line.replace('%A', text)
            jobs.setdefault(command, []).append((name, size, color, duplex, q))
with concurrent.futures.ThreadPoolExecutor(os.cpu_count() * 2) as pool: results = dict(zip(jobs, pool.map(run, jobs)))
errors = {}
for command, uses in jobs.items():
    r = results[command]
    for name, size, color, duplex, q in uses:
        if 'error' in r: errors.setdefault((name, size), r['error']); continue
        table[name].setdefault(size, {})[f'{color} {duplex} {q}'] = r
shutil.rmtree(bin)
print(f'{len(jobs)} commands, {len(errors)} printer/paper pairs the scripts refuse', file=sys.stderr)
for k, v in list(errors.items())[:12]: print(k, v.strip()[-120:], file=sys.stderr)
with open(target, 'w') as f: json.dump(table, f)

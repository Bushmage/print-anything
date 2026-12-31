#!/usr/bin/env python3
"""Joins every driver's own printer list, Foomatic's printer database and HP's model table into one catalog.
Usage: catalog.py SOURCES WORK → WORK/data/*.json"""
import collections, glob, json, os, re, sys, html
SRC, WORK = map(os.path.abspath, sys.argv[1:3])
OUT = WORK + '/data'
os.makedirs(OUT, exist_ok=True)
read = lambda p: open(p, encoding='utf-8', errors='replace').read()

MAKES = [(r'hewlett[- ]?packard|hp', 'hp'), (r'seiko epson|epson', 'epson'), (r'brother', 'brother'), (r'canon( inc)?', 'canon'), (r'samsung( electronics)?', 'samsung'),
         (r'eastman kodak( company)?|kodak', 'kodak'), (r'konica ?minolta|minolta( qms)?|qms', 'minolta'), (r'fuji ?xerox|xerox|fx', 'xerox'), (r'oki ?data( corp)?|oki', 'oki'),
         (r'kyocera( mita)?|mita', 'kyocera'), (r'lexmark( international)?', 'lexmark'), (r'dell', 'dell'), (r'ricoh', 'ricoh'), (r'dymo( corporation)?', 'dymo'), (r'toshiba( tec)?', 'toshiba')]
def split_make(text):
    t = re.sub(r'\s+', ' ', text.replace('_', ' ')).strip()
    for pattern, make in MAKES:
        m = re.match(rf'(?:{pattern})(?=$|[^a-z0-9])[,.]?\s*', t, re.I)
        if m: return make, t[m.end():]
    first, _, rest = t.partition(' ')
    return first.lower(), rest
def key(make, model):
    """Must stay the same as keyOf() in src/core/drivers/catalog.js."""
    mk, extra = split_make(f'{make} -')
    mo = re.sub(r'\s+', ' ', model.replace('_', ' ')).strip()
    m2, rest = split_make(mo)
    if m2 == mk or m2 in {v for _, v in MAKES} and m2 == mk: mo = rest
    mo = re.sub(r'\bprofessional\b', 'pro', mo.lower())
    mo = re.sub(r'\b(series|printers?|pixma|pixus|all-in-one|aio)\b', ' ', mo).replace('+', 'plus')
    mo = re.sub(r'[^a-z0-9]', '', mo)
    return f'{mk}|{mo}' if mo else None

names, refs, info = {}, collections.defaultdict(list), {}   # key → display name; key → [(rank, driver)]; driver → extra facts
alias = collections.defaultdict(set)                        # key → other keys for the same printer
def add(rank, ref, make, model, show=None):
    k = key(make, model)
    if not k: return None
    if (rank, ref) not in refs[k]: refs[k].append((rank, ref))
    if show or k not in names: names[k] = (show or f'{make} {model}').strip()
    return k
def link(a, b):
    if a and b and a != b: alias[a].add(b); alias[b].add(a)
def id1284(t):
    f = {k.strip().upper(): v.strip() for k, _, v in (p.partition(':') for p in t.split(';'))}
    return f.get('MFG') or f.get('MANUFACTURER') or '', f.get('MDL') or f.get('MODEL') or ''

# ——— Printer descriptions ———
def strip(t):
    t = re.sub(r'\r\n?', '\n', t)
    t = re.sub(r'^\*(?:[a-z]{2}|zh_[A-Z]{2}|pt_BR)\.[^\n]*\n', '', t, flags=re.M)
    t = re.sub(r'^\*%[^\n]*\n', '', t, flags=re.M)
    t = re.sub(r'^\*cupsLanguages[^\n]*\n', '', t, flags=re.M)
    return re.sub(r'\n{2,}', '\n', t)
packs = collections.defaultdict(dict)
def ppds(family, rank, folder=None, only=lambda n, t: True, names_from=None):
    for f in sorted(glob.glob(f'{WORK}/ppd/{folder or family}/**/*.ppd', recursive=True)):
        t = read(f); n = os.path.basename(f)[:-4]
        if not only(n, t): continue
        get = lambda k: (re.search(rf'^\*{k}:\s*"([^"]*)"', t, re.M) or [None, ''])[1].strip()
        ref = f'{family}:{n}'
        packs[family][n] = strip(t)
        r = rank(n, t) if callable(rank) else rank
        ks = []
        for full in (names_from(n, t) if names_from else [get('ModelName')]):
            make, model = split_make(full)
            ks.append(add(r, ref, make, model, full))
        make, model = id1284(get('1284DeviceID'))
        if model: ks.append(add(r, ref, make or split_make(get('ModelName'))[0], model))
        for k in ks[1:]: link(ks[0], k)
OFFICE = {'ljmono', 'ljcolor', 'ljfastraster'}  # plain PCL: PrintAnything speaks it itself
def hp_rank(n, t):
    lang = re.search(r'hpPrinterLanguage: "(\w+)"', t)[1]
    return 75 if lang in OFFICE else 40 if 'requires proprietary' in t else 30
ppds('hp', hp_rank)
ppds('escpr', 10)
ppds('splix', 15)
# Names printed on the box, where the driver only gives a family.
FAMILY = {'hp|laser10x': 'HP Laser 103a,107a,107r,107w,108a,108w', 'hp|lasermfp13x': 'HP Laser MFP 131a,133pn,135a,135ag,135r,135w,135wg,136a,136nw,136w,137fnw,138fnw,138p,138pn,138pnw',
          'hp|laser10031008': 'HP Laser 1003a,1003w,1008a,1008w', 'hp|lasermfp113611391188': 'HP Laser MFP 1136a,1136w,1139a,1188a,1188nw,1188w', 'samsung|m2020': 'Samsung M2020W,M2021,M2021W,M2022,M2022W,M2024,M2024W,M2026,M2026W',
          'samsung|m2070': 'Samsung M2070F,M2070FW,M2070W,M2071,M2071W,M2074FW', 'samsung|m262x282x': 'Samsung M2620,M2625,M2625D,M2820DW,M2820ND,M2825,M2825DW,M2825ND',
          'samsung|m267x287x': 'Samsung M2670,M2675F,M2675FN,M2870FD,M2870FW,M2875,M2875DW,M2875FD,M2875FW,M2875ND', 'samsung|m283x': 'Samsung M2830DW,M2835DW',
          'samsung|ml1860': 'Samsung ML-1861,ML-1864,ML-1866,ML-1866W', 'samsung|ml2160': 'Samsung ML-2161,ML-2162,ML-2164,ML-2164W,ML-2165,ML-2165W,ML-2168,ML-2168W', 'samsung|scx3400': 'Samsung SCX-3400F,SCX-3401,SCX-3405,SCX-3405F,SCX-3405FW,SCX-3405W,SCX-3406W',
          'xerox|phaser3020': 'Xerox Phaser 3020BI', 'xerox|workcentre3025': 'Xerox WorkCentre 3025BI,3025NI', 'minolta|magicolor2300w': 'Minolta magicolor 2300W'}
# Sold alongside a supported model and served by the same maker's driver, but not on any open driver's own list.
LIKELY = {'kyocera|fs1020mfp': 'Kyocera FS-1025MFP,FS-1040,FS-1060DN,FS-1120MFP,FS-1125MFP',
          'ricoh|sp112': 'Ricoh SP 100,100SF,100SU,111,111SF,111SU,112SF,112SU', 'ricoh|sp201nw': 'Ricoh SP 200,200N,200Nw,200S,201N,202SN,203S,203SF,203SFN,204SF,204SFN,204SFNw,204SN,210,210SF,210SU,211,211SF,211SU,212Nw,212SFNw,212SFw,212SNw,212SUw,212w,213Nw,213SFNw,213SFw,213SNw,213SUw,213w'}
ppds('sag', 25, names_from=lambda n, t: ['Ricoh Aficio SP' + n[3:].upper(), 'Ricoh SP' + n[3:].upper()])
ppds('foo', 20, names_from=lambda n, t: [n.replace('-', ' ', 1).replace('_', ' ')], only=lambda n, t: not n.startswith('Generic'))
clean = lambda n, t: [re.sub(r',? ?(v6|\d\.\d\.\d).*|foomatic.*', '', re.search(r'^\*ModelName:\s*"([^"]*)"', t, re.M)[1]).strip()]
ppds('brlaser', 25, names_from=clean, only=lambda n, t: 'Test Driver' not in t)
slashes = lambda n, t: [f'Canon {m}' for m in re.sub(r'Canon( Inc)?\.? |r\d\w', '', re.search(r'^\*ModelName:\s*"([^"]*)"', t, re.M)[1]).strip().split('/')]
ppds('capt', 25, names_from=slashes)
ppds('carps', 25)
ppds('kodak', 25, names_from=lambda n, t: ['Kodak ' + re.sub(r'(Eastman Kodak Company|KODAK) ?', '', re.search(r'^\*ModelName:\s*"([^"]*)"', t, re.M)[1], flags=re.I)])
ppds('dymo', 25)
ppds('kpsl', 25, names_from=lambda n, t: ['Kyocera FS-1020MFP'] + [f'Kyocera {m}' for m in ('FS-1025MFP', 'FS-1120MFP', 'FS-1125MFP')][:0])
ppds('foomatic', 25, names_from=lambda n, t: [n.replace('-', ' ', 1).replace('_', ' ')])
ppds('m2300w', 25, names_from=lambda n, t: ['Minolta ' + n.split('-')[0].replace('_', ' ')])
ppds('cups', 95, only=lambda n, t: n in ('epson9', 'epson24', 'okidata9', 'okidat24'), names_from=lambda n, t: [])

# ——— Gutenprint ———
for driver, name, family, ident in json.load(open(WORK + '/gutenprint-list.json')):
    if family in ('ps', 'raw', 'dyesub'): continue
    rank = 80 if family == 'pcl' else 60
    make, model = split_make(name)
    k = add(rank, f'gp:{driver}', make, model)
    m2, mo2 = id1284(ident)
    if mo2: link(k, add(rank, f'gp:{driver}', m2 or make, mo2))

# ——— HP's model table: every marketing name, USB ids, and who needs firmware ———
usb = {}
for block in re.split(r'^\[', read(f'{SRC}/hplip/data/models/models.dat'), flags=re.M)[1:]:
    section = block.split(']')[0]
    f = dict(re.findall(r'^([\w-]+)=(.*)$', block, re.M))
    ref = next((r for r in (f'hp-{section}', f'hp-{section.removeprefix("hp_")}', section.replace('_', '-', 1)) if r in packs['hp']), None)
    main = key('hp', section)
    if 'Postscript' in f.get('tech-class', ''): add(70, 'lang:postscript', 'hp', section.replace('_', ' '), 'HP ' + split_make(section)[1] if section.startswith('hp') else None)
    if ref: link(main, key('hp', ref[3:]))
    for n, v in f.items():
        if re.fullmatch(r'model\d+', n) and v.strip(): link(main, key('hp', v)); names.setdefault(key('hp', v), v.strip())
    if f.get('usb-pid') and f.get('usb-vid') == '3f0': usb[f'03f0:{int(f["usb-pid"], 16):04x}'] = main
    if f.get('fw-download') == 'True': info[main] = {'firmware': True}

likely = set()
for k, listing in [*FAMILY.items(), *LIKELY.items()]:
    first, *more = listing.split(',')
    stem = first[:re.search(r'\S+$', first).start()]
    for n in [first, *(stem + m for m in more)]:
        a = key(*split_make(n)); names.setdefault(a, n); link(k, a)
        if k in LIKELY and a not in refs: likely.add(a)

# ——— Foomatic: what each printer calls itself, and which office printers speak a standard language ———
LANG = {**dict.fromkeys(['Postscript', 'Postscript1', 'Postscript2'], 'postscript'), **dict.fromkeys(['pxlmono', 'pxlcolor'], 'pclxl'),
        **dict.fromkeys('ljet4 ljet4d lj4dith lj5gray hl1250 cljet5 ljet3 ljet3d ljet2p ljetplus laserjet hpijs-pcl5e hpijs-pcl5c'.split(), 'pcl5')}
FOOD = f'{SRC}/foomatic/db/source'
listed = collections.defaultdict(set)
for f in glob.glob(FOOD + '/driver/*.xml'):
    for p in re.findall(r'<id>printer/([^<]+)</id>', read(f)): listed[p.strip()].add(os.path.basename(f)[:-4])
count = 0
for f in sorted(glob.glob(FOOD + '/printer/*.xml')):
    t = read(f); count += 1
    pid = os.path.basename(f)[:-4]
    make = html.unescape(re.search(r'<make>(.*?)</make>', t, re.S)[1].strip()); model = html.unescape(re.search(r'<model>(.*?)</model>', t, re.S)[1].strip())
    if make == 'Generic': continue
    head = re.sub(r'<comments>.*?</comments>', '', t, flags=re.S)
    k = key(make, model); names.setdefault(k, f'{make} {model}')
    auto = re.search(r'<autodetect>(.*?)</autodetect>', t, re.S)
    if auto:
        a = html.unescape(auto[1])
        for mk, mo in zip(re.findall(r'<manufacturer>(.*?)</manufacturer>', a, re.S), re.findall(r'<model>(.*?)</model>', a, re.S)): link(k, key(mk.strip(), mo.strip()))
        for i in re.findall(r'<ieee1284>(.*?)</ieee1284>', a, re.S):
            mk, mo = id1284(i.replace('\n', ' '))
            if mo: link(k, key(mk or make, mo))
    best = (re.search(r'<driver>\s*([\w.+-]+)\s*</driver>', head) or [None, ''])[1]
    all_ = listed[pid] | set(re.findall(r'<id>([\w.+-]+)</id>', head)) | {best}
    langs = [LANG[d] for d in [best, *sorted(all_)] if d in LANG]
    text = re.search(r'<lang>(.*?)</lang>', head, re.S)
    if text and not langs:
        if '<postscript' in text[1]: langs = ['postscript']
        elif re.search(r'<pcl level="(4|5)', text[1]): langs = ['pcl5']
        elif '<pcl level="6' in text[1]: langs = ['pclxl']
    if langs: add(70, f'lang:{langs[0]}', make, model)

# ——— Spread what we know over all of a printer's names ———
final, seen = {}, set()
def pack_order(items): return [r for _, r in sorted(set(items), key=lambda x: (x[0], x[1]))]
for k in list(set(refs) | set(alias)):
    if k is None or k in seen: continue
    near = {k} | {a for a in alias[k] if a}      # one step only: names can chain into other printers
    items = list(refs.get(k, []))
    if min([r for r, _ in items], default=99) >= 60:  # nothing exact under this name; ask its other names
        for a in near: items += refs.get(a, [])
    if items: final[k] = pack_order(items)[:3]
firmware = sorted({a for k in info for a in {k, *alias[k]} if a in final})

table = json.load(open(WORK + '/foo.json'))
args, index = [], {}
def intern(v):
    s = json.dumps(v, sort_keys=True)
    if s not in index: index[s] = len(args); args.append(v)
    return index[s]
foo = {n: {s: {m: intern([r['program'], r['device'].replace('-sDEVICE=', ''), r['args']]) for m, r in modes.items()} for s, modes in sizes.items()} for n, sizes in table.items() if sizes}
for n in table:
    if not table[n]: # the wrapper refuses its own paper list; fall back to the next driver
        for k in final: final[k] = [r for r in final[k] if r != f'foo:{n}']
final = {k: v for k, v in final.items() if v}
drivers = sorted({r for v in final.values() for r in v}); at = {r: i for i, r in enumerate(drivers)}
json.dump({'drivers': drivers, 'printers': {k: [names.get(k, ''), *(at[r] for r in v)] for k, v in sorted(final.items())}, 'usb': {i: k for i, k in usb.items() if k in final}, 'firmware': firmware, 'likely': sorted(k for k in likely if k in final)}, open(OUT + '/catalog.json', 'w'), separators=(',', ':'))
json.dump({'args': args, 'printers': foo}, open(OUT + '/foo.json', 'w'), separators=(',', ':'))
for family, files in packs.items(): json.dump(files, open(f'{OUT}/ppd-{family}.json', 'w'), separators=(',', ':'))
c = collections.Counter(v[0].split(':')[0] for v in final.values())
print(f'{len(final)} printer names; first choice: {dict(c)}; {count} Foomatic printers; {len(usb)} USB ids; firmware: {len(firmware)}')

# PrintAnything

Print anything on any printer, and scan, copy and fax with it too. Open PrintAnything, click your printer, drop a file, print.

VLC plays any video because it carries its own decoders instead of relying on the system's. PrintAnything does the same for printing. It turns every document into pixels itself, then speaks whatever language your printer understands, over whatever connection it has. For printers that only understand their maker's private format, it carries 31 open-source driver programs, compiled so the same ones run on Windows, Mac and Linux.

It also works in the other direction. Any printer in PrintAnything can be shared as a modern AirPrint / IPP printer, so phones, tablets and other apps can use it even if it is decades old.

## Download it

Get it from this project's Releases page. Windows: `PrintAnything-Windows.exe`. Mac: `PrintAnything-Mac-arm64.dmg` (Apple chip) or `PrintAnything-Mac-x64.dmg` (Intel). Linux: `PrintAnything-Linux.deb` or `PrintAnything-Linux.AppImage`.

## Run it from the code

```sh
npm install
npm start
```

Needs Node 22.12 or later. To make an installer for the computer you're on: `npm run dist`. `.github/workflows/build.yml` builds Windows, Mac and Linux installers on GitHub, opens each one to check it, and publishes a release when you run it from the Actions tab with Publish ticked. Raise the version in `package.json` first. `docs/` is the download page.

## What it can print to

| Printer | How PrintAnything reaches it | What it sends |
|---|---|---|
| Nearly any network printer since about 2010 | Found by Bonjour, over IPP or encrypted IPP | AirPrint raster, PWG raster, PDF or JPEG |
| Older office printers | Port 9100 or LPD, identified by SNMP | PCL 5, PCL 6 or PostScript |
| Printers that need a driver (most cheap lasers, most USB inkjets) | USB, port 9100 or LPD | Their own format, through a bundled driver |
| Receipt printers | USB or port 9100 | ESC/POS |
| Label printers | USB or port 9100 | ZPL, TSPL or EPL |
| Anything already set up on the computer | CUPS on Mac and Linux, the installed driver on Windows | Finished pages |

### Bundled drivers

PrintAnything reads the printer's name and picks the driver. If the printer won't say what it is, you type the model once.

| Makers | Driver |
|---|---|
| HP DeskJet, OfficeJet, Photosmart, small LaserJets | HPLIP, foo2zjs |
| Epson inkjets | Epson's own open-source ESC/P-R driver, Gutenprint |
| Canon inkjets | Gutenprint |
| Canon LBP2900, 3000, 3010, 3018, 3050, 6000 (USB) | captdriver |
| Canon MF and L small lasers | carps-cups |
| Brother lasers | brlaser |
| Samsung, Xerox and Dell small lasers | SpliX, foo2zjs |
| Konica Minolta, Oki, Kyocera and Ricoh small lasers | foo2zjs, m2300w, min12xxw, rastertokpsl-re, rastertosag-gdi |
| Kodak ESP and Hero | c2esp |
| DYMO, Brother P-touch and QL labels | DYMO's open-source driver, ptouch-driver |
| Dot-matrix printers | CUPS |

### What still isn't covered

- **Printers whose format nobody has worked out in the open.** Mainly Canon's UFR II lasers, Canon LBP6030 and MF3010, some Pantum and Lexmark lasers, and most dye-sublimation photo printers. If the maker's driver is installed on the computer, PrintAnything prints through that.
- **LaserJet 1000, 1005, 1018, 1020, P1005–P1009, P1505, P1566–P1569** forget their software when switched off. PrintAnything sends it again by itself, but HP doesn't let others hand the file out, so you add it once in Printer settings.
- **Canon LBP (CAPT) printers on a Mac.** They need a two-way USB link, which PrintAnything has on Windows and Linux only.

## Everything else a printer does

- **Scan** from the glass or the feeder, one side or both, in color or gray. Pages appear as they're scanned. Turn, move or remove them, add more, then save, print or fax.
- **Scan photos.** Lay several on the glass and each comes out as its own picture, cut out and straightened.
- **Save** anything that's open as PDF, JPEG or PNG. Scanned pictures and photos keep their original quality.
- **Copy** in one step, with any number of copies, on one side or both.
- **Fax** from printers that take faxes over the network (IPP FaxOut). The tab only shows up for those.
- **Photo printing:** glossy, matte and other paper types the printer has, borderless, and several photos on a sheet.
- **Up to nine pages on a sheet**, and lighter or darker printing.
- **Upkeep:** ink levels, the printer's own settings page, making it blink to find it, and head cleaning and test patterns for Epson inkjets that print through a bundled driver.

### How scanners are reached

| Scanner | How |
|---|---|
| Most network all-in-ones since about 2012 | AirScan / eSCL |
| Older network all-in-ones | WS-Scan |
| USB, on Windows | The scanner's Windows driver (WIA) |
| USB, on Linux | SANE, if it's installed |

A photo with a white border, on a white scanner lid, may lose some of that border when it's cut out. Turn off "Save each photo separately" to keep the whole glass.

USB scanners on a Mac aren't covered yet. Neither are memory-card slots, which show up on the computer as a drive.

## What it can open

PDF (including locked ones), JPEG, PNG, HEIC, WebP, AVIF, TIFF, GIF, BMP, SVG, web pages, Markdown, text, CSV and Word (`.docx`). If LibreOffice is installed, PrintAnything uses it for Word, Excel, PowerPoint and OpenDocument files.

## How it's built

```
src/core/       The engine. Plain Node, no window needed.
  discover/     Finding printers: Bonjour, SNMP, USB, system queues, address probing
  document/     Opening files, laying pages on paper. Runs in its own process
  encode/       One file per family of printer languages
  drivers/      Bundled drivers: the catalog of models, the programs, and how to feed them
  scan/         Finding and driving scanners: eSCL, WS-Scan, WIA and SANE
  ipp/          The IPP protocol: a client, and the server that shares printers
  transport/    Port 9100, LPD and USB
  engine.js     Ties it together: printers, documents, jobs
src/main/       The desktop shell (Electron)
src/ui/         The window
drivers/        How the bundled drivers are built from source
```

**To add a printer language**, write an encoder in `src/core/encode/` that takes a stream of page bitmaps and yields bytes, list it in `encode/index.js` and `encode/names.js`, and teach `device-id.js` how to recognize it.

## Tests

```sh
npm test
```

The laser and PDF encoders are checked by interpreting their output with Ghostscript and comparing it to the intended page. PCL checks also need GhostPCL; point `GPCL6` at its binary, otherwise they are skipped.

Scanning is checked against scanners simulated in `test/fake-scanner.js`, which refuse requests a real one would. The simulators themselves were checked with sane-airscan.

## Privacy

Documents go from this computer to the printer and nowhere else. Scans you don't save are deleted when you close them. There is no account, cloud service or tracking. Sharing is off until you turn it on, and then only answers devices on the local network.

## License

GPL 2 or later. The bundled drivers are separate programs under their own licenses; see `licenses/THIRD-PARTY.txt`. If you pass PrintAnything on, you must pass on the source as well.

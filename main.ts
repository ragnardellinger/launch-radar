// Launch Radar — token-radar-01 entry (Node 22, standard library only, no network).
//
// Reads the sealed snapshot at /input/snapshot.json (locally: --input <file|dir>), scores every
// rankable pre-token protocol with lib/model.ts, and writes:
//   /output/board.json     ranked rows: all 40 watchlist slugs + every early pre-token protocol
//                          below the $50M floor passing the same exclusions (174 rows on this
//                          snapshot), each with implied launch FDV and a 7-step farm plan
//   /output/data.js        the same board plus traded-token comparables, for the dashboard
//   /output/dashboard/     the static page (index.html, app.css, app.js; renders offline)
//   /output/screenshots/   board, detail and filtered views of that page
//   /output/dossier.json   buildDossier from vendor/makefun-board.ts, written last, byte-exact
//
// The model in one line: implied FDV = TVL x category multiple (median mcap/TVL of traded comps
// in the snapshot itself, shrunk to the global median, x2 for fully diluted) x momentum (7-day
// TVL change) x endurance (years run recording no token) x chain breadth x scale compression.
// Protocols whose token already trades are never ranked — they calibrate the model and appear
// in the dashboard only as comparables.
//
// Local run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kits/token-radar-01-kit/input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launch radar: no snapshot at ${inputFile} (pass --input <snapshot.json|dir>)\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`launch radar: board fails its own gate check: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy a directory's regular files, skipping dotfiles; returns the names copied, sorted. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const page = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3 || shots.length > 4) {
  process.stderr.write(`launch radar: screenshots/ holds ${shots.length} images, needs 3-4\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`launch radar: screenshots/${name} has an illegal name\n`);
    process.exit(1);
  }
}

// Dossier last: the scorer rebuilds it from /output and compares byte for byte.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
}));

const top = board[0]!;
process.stdout.write(
  `launch radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ` +
  `${board.length} rows (${radar.early_size} early), ${radar.calibration.comp_count} traded comps ` +
  `calibrating (global median mcap/TVL ${radar.calibration.global_median})\n` +
  `launch radar: #1 ${top.name} implied $${top.implied_value_usd.toLocaleString('en-US')} ` +
  `(${top.multiple}x TVL, heat ${top.heat}); wrote board.json, data.js, dashboard (${page.length} files), ` +
  `screenshots (${shots.length}) and dossier.json to ${out}\n`,
);

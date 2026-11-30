// Token Launch Radar — command-line entrypoint (Node 22+, no dependencies,
// no network, deterministic output).
//
// Flow: locate the sealed snapshot, run the model in lib/model.ts, gate the
// resulting board through boardIssue(), then emit board.json and data.js
// into the output directory, mirror the dashboard/ and screenshots/ assets
// that live next to this file, and finally assemble dossier.json via
// vendor/makefun-board.ts. Nothing is ever written into the repository
// directory itself, which is what lets the same entrypoint run inside a
// read-only grading sandbox.
//
// Snapshot resolution, first hit wins:
//   --input <file|dir>  ->  $MAKEFUN_INPUT_DIR  ->  ./../kit/input, ./../input
// Output resolution, first hit wins:
//   --output <dir>      ->  $MAKEFUN_OUTPUT_DIR  ->  ./out (working directory)
//
// Local usage:
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kit/input/snapshot.json
//   node main.ts

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const ownDir = dirname(fileURLToPath(import.meta.url));

// Caps handed to the dossier builder: text budget per file, plus the
// screenshot and dashboard collection limits the competition enforces.
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const SCREENSHOT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Value of a `--name value` or `--name=value` argument, or null when absent. */
function argValue(name: string): string | null {
  const argv = process.argv;
  const spaced = argv.indexOf(`--${name}`);
  if (spaced >= 0 && spaced + 1 < argv.length) return argv[spaced + 1]!;
  const joined = argv.find((a) => a.startsWith(`--${name}=`));
  return joined === undefined ? null : joined.slice(name.length + 3);
}

/** Whether a bare `--name` flag appears on the command line. */
function flagPresent(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Accept a snapshot.json path directly, or a directory that contains one. */
function snapshotPathFor(target: string): string {
  return target.endsWith('.json') ? target : join(target, 'snapshot.json');
}

/** Resolve the snapshot file from CLI, environment, or known local layouts. */
function findSnapshotFile(): string {
  const fromCli = argValue('input');
  if (fromCli !== null && fromCli.length > 0) return snapshotPathFor(fromCli);

  const fromEnv = process.env.MAKEFUN_INPUT_DIR?.trim();
  if (fromEnv) return snapshotPathFor(fromEnv);

  const fallbacks = [
    '/input/snapshot.json',
    resolve(ownDir, '../kit/input/snapshot.json'),
    resolve(ownDir, '../input/snapshot.json'),
  ];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate;
  }
  return fallbacks[0]!;
}

/** Resolve the output directory from CLI, environment, or the default ./out. */
function findOutputDir(): string {
  const fromCli = argValue('output');
  if (fromCli !== null && fromCli.length > 0) return fromCli;

  const fromEnv = process.env.MAKEFUN_OUTPUT_DIR?.trim();
  if (fromEnv) return fromEnv;

  return './out';
}

/**
 * chmod on a best-effort basis: pre-existing mount points in the grading
 * sandbox (e.g. a root-owned /output) may refuse, and that must not fail
 * an otherwise successful run.
 */
function chmodQuietly(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // EPERM / EROFS on pre-existing mounts is expected and harmless here.
  }
}

/** Write a file with mode 0644 so graders and the dossier builder can read it. */
function writeWorldReadable(path: string, content: string | Uint8Array): void {
  writeFileSync(path, content, { mode: 0o644 });
  chmodQuietly(path, 0o644);
}

/** mkdir -p; newly created directories get mode 0755. */
function makeDir(dir: string): void {
  const alreadyThere = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (!alreadyThere) chmodQuietly(dir, 0o755);
}

/**
 * Mirror the regular files of a static asset directory (dashboard/ or
 * screenshots/) into the output tree, skipping dotfiles and
 * subdirectories. Returns the names copied, in sorted order.
 */
function copyAssetDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  makeDir(to);
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    if (!statSync(src).isFile()) continue;
    writeWorldReadable(join(to, name), readFileSync(src));
    copied.push(name);
  }
  return copied;
}

const snapshotFile = findSnapshotFile();
if (!existsSync(snapshotFile)) {
  process.stderr.write(`token-radar: missing snapshot at ${snapshotFile}; pass --input <snapshot.json|dir> or set MAKEFUN_INPUT_DIR\n`);
  process.exit(2);
}

const outDir = findOutputDir();
const skipDossier = flagPresent('skip-dossier');

const snapshot = parseSnapshot(readFileSync(snapshotFile, 'utf8'));
const { board, radar, calibration, counts } = buildRadar(snapshot);

const problem = boardIssue(board, snapshot);
if (problem !== null) {
  process.stderr.write(`token-radar: board failed gate validation: ${problem}\n`);
  process.exit(1);
}

makeDir(outDir);

const boardDocument = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model_version: radar.model_config.version,
  calibration,
  counts,
  rows: board,
};

writeWorldReadable(join(outDir, 'board.json'), `${JSON.stringify(boardDocument)}\n`);
writeWorldReadable(join(outDir, 'data.js'), dataScript(radar));

const dashboardFiles = copyAssetDir(join(ownDir, 'dashboard'), join(outDir, 'dashboard'));
const screenshotFiles = copyAssetDir(join(ownDir, 'screenshots'), join(outDir, 'screenshots'));

if (!skipDossier) {
  if (screenshotFiles.length < 3 || screenshotFiles.length > 4) {
    process.stderr.write(`token-radar: screenshots/ has ${screenshotFiles.length} image(s); gate requires 3 to 4 PNG/JPEG images\n`);
    process.exit(1);
  }
  for (const name of screenshotFiles) {
    if (!SCREENSHOT_NAME_RE.test(name)) {
      process.stderr.write(`token-radar: invalid screenshot filename screenshots/${name}\n`);
      process.exit(1);
    }
  }
  const dossier = buildDossier(outDir, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: SCREENSHOT_CAPS,
    dashboard: DASHBOARD_CAPS,
  });
  writeWorldReadable(join(outDir, 'dossier.json'), dossier);
}

process.stdout.write(
  `token-radar (${radar.model_config.version}): ${counts.total_protocols} protocols -> ${counts.pre_token_total} pre-token ` +
    `(${counts.watchlist_count} watchlist, ${counts.above_floor_count} above-floor, ${counts.early_count} early), ` +
    `${counts.excluded_derivative_count} excluded derivatives/CEX, ${counts.live_token_count} live-token\n` +
    `token-radar: OLS alpha=${calibration.ols_alpha}, beta=${calibration.ols_beta} (n=${calibration.live_sample_trimmed}), ` +
    `mkt median 7d=${calibration.market_median_7d_pct}%\n` +
    `token-radar: wrote board.json (${board.length} rows), data.js, dashboard/ (${dashboardFiles.length} files), ` +
    `screenshots/ (${screenshotFiles.length} images)${skipDossier ? ' (dossier skipped)' : ', dossier.json'}\n`,
);

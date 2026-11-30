// Token Launch Radar entrypoint (Node 22+, standard library only, fully offline and deterministic).
//
// Pipeline: resolve the sealed DefiLlama snapshot (--input <file|dir>, else
// $MAKEFUN_INPUT_DIR/snapshot.json, else local fallbacks), run lib/model.ts over it
// (classify -> calibrate -> score -> farmer economics), gate-check the board with
// boardIssue(), then write board.json and data.js into the output directory
// ($MAKEFUN_OUTPUT_DIR or ./out), copy dashboard/ and screenshots/ from this file's own
// directory, and build dossier.json with vendor/makefun-board.ts. The repository
// directory itself is never written to, so the same entrypoint runs unchanged inside
// the grader's read-only sandbox.
//
// Local usage:
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kit/input/snapshot.json
//   node main.ts

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = dirname(fileURLToPath(import.meta.url));

const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Read a `--name value` or `--name=value` CLI argument, or null when absent. */
function readOptionalArg(name: string): string | null {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? null : eq.slice(name.length + 3);
}

/** True when `--name` appears anywhere on the command line. */
function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Accept either a snapshot.json file path or a directory containing one. */
function toSnapshotPath(target: string): string {
  return target.endsWith('.json') ? target : join(target, 'snapshot.json');
}

/** Input resolution order: CLI, environment, then the known local layouts. */
function resolveInputFile(): string {
  const cliInput = readOptionalArg('input');
  if (cliInput !== null && cliInput.length > 0) return toSnapshotPath(cliInput);

  const envInputDir = process.env.MAKEFUN_INPUT_DIR?.trim();
  if (envInputDir) return toSnapshotPath(envInputDir);

  const candidates = [
    '/input/snapshot.json',
    resolve(here, '../kit/input/snapshot.json'),
    resolve(here, '../input/snapshot.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/** Output resolution order: CLI, environment, then ./out relative to the working directory. */
function resolveOutDir(): string {
  const cliOut = readOptionalArg('output');
  if (cliOut !== null && cliOut.length > 0) return cliOut;

  const envOut = process.env.MAKEFUN_OUTPUT_DIR?.trim();
  if (envOut) return envOut;

  return './out';
}

/** chmod that tolerates read-only mounts (the grader's /output may be root-owned). */
function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Ignore EPERM/EROFS on pre-existing mount points (e.g. root-owned /output in sandbox).
  }
}

/** Write a file world-readable (0644) so the dossier builder and judges can always read it. */
function writeReadableFile(path: string, content: string | Uint8Array): void {
  writeFileSync(path, content, { mode: 0o644 });
  tryChmod(path, 0o644);
}

/** mkdir -p with 0755 on newly created directories. */
function ensureDir(dir: string): void {
  const existed = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (!existed) tryChmod(dir, 0o755);
}

/** Copy the regular files of a static asset directory (dashboard/, screenshots/) to the output. */
function copyRegularFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  ensureDir(to);
  const names = readdirSync(from).sort();
  const copied: string[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    if (!statSync(src).isFile()) continue;
    const dst = join(to, name);
    writeReadableFile(dst, readFileSync(src));
    copied.push(name);
  }
  return copied;
}

const inputFile = resolveInputFile();
if (!existsSync(inputFile)) {
  process.stderr.write(`token-radar: missing snapshot at ${inputFile}; pass --input <snapshot.json|dir> or set MAKEFUN_INPUT_DIR\n`);
  process.exit(2);
}

const outDir = resolveOutDir();
const skipDossier = hasFlag('skip-dossier');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar, calibration, counts } = buildRadar(snapshot);

const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token-radar: board failed gate validation: ${issue}\n`);
  process.exit(1);
}

ensureDir(outDir);

const boardPayload = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model_version: radar.model_config.version,
  calibration,
  counts,
  rows: board,
};

writeReadableFile(join(outDir, 'board.json'), `${JSON.stringify(boardPayload)}\n`);
writeReadableFile(join(outDir, 'data.js'), dataScript(radar));

const dashFiles = copyRegularFiles(join(here, 'dashboard'), join(outDir, 'dashboard'));
const shotFiles = copyRegularFiles(join(here, 'screenshots'), join(outDir, 'screenshots'));

if (!skipDossier) {
  if (shotFiles.length < 3 || shotFiles.length > 4) {
    process.stderr.write(`token-radar: screenshots/ has ${shotFiles.length} image(s); gate requires 3 to 4 PNG/JPEG images\n`);
    process.exit(1);
  }
  for (const name of shotFiles) {
    if (!IMAGE_NAME.test(name)) {
      process.stderr.write(`token-radar: invalid screenshot filename screenshots/${name}\n`);
      process.exit(1);
    }
  }
  const dossierBytes = buildDossier(outDir, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: SCREENSHOT_CAPS,
    dashboard: DASHBOARD_CAPS,
  });
  writeReadableFile(join(outDir, 'dossier.json'), dossierBytes);
}

process.stdout.write(
  `token-radar (${radar.model_config.version}): ${counts.total_protocols} protocols -> ${counts.pre_token_total} pre-token ` +
    `(${counts.watchlist_count} watchlist, ${counts.above_floor_count} above-floor, ${counts.early_count} early), ` +
    `${counts.excluded_derivative_count} excluded derivatives/CEX, ${counts.live_token_count} live-token\n` +
    `token-radar: OLS alpha=${calibration.ols_alpha}, beta=${calibration.ols_beta} (n=${calibration.live_sample_trimmed}), ` +
    `mkt median 7d=${calibration.market_median_7d_pct}%\n` +
    `token-radar: wrote board.json (${board.length} rows), data.js, dashboard/ (${dashFiles.length} files), ` +
    `screenshots/ (${shotFiles.length} images)${skipDossier ? ' (dossier skipped)' : ', dossier.json'}\n`,
);

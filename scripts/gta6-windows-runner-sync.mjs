#!/usr/bin/env node
/**
 * scripts/gta6-windows-runner-sync.mjs
 *
 * Run on the Linux runner by .github/workflows/gta6-windows-runners.yml.
 *
 * Storage model
 * -------------
 * Every repository has its own GitHub Actions cache entry, driven from this
 * script with @actions/cache (installed at runtime by the workflow):
 *
 *   key  = gta6-repo-v1-<owner>__<name>-<cacheSha>
 *   path = .cache/good/<owner>__<name>
 *
 * `.cache/good/<name>` always holds the last ACCEPTED copy ("good copy").
 * Cache entries are immutable, so a new entry is written only when a new copy
 * is accepted; superseded entries are left to GitHub's LRU eviction (they are
 * never restored again, so they are the first to go when the 10 GB limit is
 * reached).
 *
 * The previous run's index/baselines/observation progress are read back from
 * the deployed https://wu-yijun.github.io/GTA-VI-Monitor/runners.json.
 *
 * Tracker
 * -------
 * The raw tracker.json is cached in the Actions cache
 * (gta6-tracker-v1-<content hash>) and used as a fallback when
 * portwatch-vi.xyz is unreachable. Entries that disappear from the tracker are
 * retained and marked "delisted" instead of being dropped; private efforts
 * (repo null) are shown as metadata-only rows with a "private" badge.
 *
 * PortWatch Lab
 * -------------
 * Since 2026-11-30 the site's headline and race come from
 * data/community.json (community test reports), not from tracker.json's
 * hand-set score. Rows that map to a Lab build use the Lab score for the best
 * RT mode that counts (25+ testers, every part measured); tracker.json's score
 * is kept for the watchlist and for rows without a Lab build. Nuked (DMCA)
 * builds are greyed and sorted last. Lab builds hosted outside GitHub (e.g.
 * codefloe.com) are shown as "external" rows: Lab score and a link only, no
 * clone or archive.
 *
 * Fallbacks:
 *   - cache entry missing  -> the copy is taken from the deployed
 *                             archives/<name>.zip (same tree, no .git);
 *   - site state missing   -> baselines are re-counted from the good copies
 *                             (only the observation streak is lost);
 *   - both missing         -> an accessible repository is re-cloned
 *                             (no shrink detection possible for that run).
 *
 * Large / stale copies
 * --------------------
 * A copy is still stored in the per-repository cache, but not published as a
 * Pages asset, when its zip exceeds 100 MB or the repository had no push for
 * five days: the row links to GitHub's own archive zip instead. This only
 * applies while the repository is accessible and not frozen; a frozen row
 * keeps serving its old copy.
 *
 * Diagnostics logs
 * ----------------
 * After the per-repository cache has been written, every directory named
 * diagnostics/ (at any depth) has its direct *.txt / *.gz children over 64 KB
 * replaced by a short ASCII note linking to the file on GitHub. Only
 * accessible repositories are trimmed (the link must work); the cache keeps
 * the full copy. The archive is built from a temporary git tree, so the
 * replacement reaches the zip without creating a commit.
 *
 * Media files
 * -----------
 * In the same pass each folder's media files (standard image / video / audio
 * extensions, confirmed with `file --mime-type`) are removed when a single file
 * is over 1 MB, or when it is over 64 KB and the folder holds more than 5 media
 * files. One ASCII MEDIA_REMOVED.txt per affected folder lists the files and
 * their GitHub links; the cache keeps the full copy as well.
 *
 * Renames
 * -------
 * GitHub redirects a renamed repository to its canonical name (the API reports
 * it as full_name). The previous state still holds the old name, so the old
 * row would be retained as "delisted" and duplicated. Once the tracker lists
 * the canonical name, the stale alias row is dropped and its copy removed.
 *
 * Effective code lines
 * --------------------
 * Only non-blank lines of whitelisted source extensions are counted; whole-line
 * comments are excluded with a small per-language lexer. Vendored/generated
 * code is excluded. The counting method is versioned (METRIC_VERSION): when it
 * changes, stale baselines are ignored and re-counted.
 *
 * Shrink / freeze policy
 * ----------------------
 *   freeze  : cur < 40% of baseline (the last accepted copy)
 *   dead    : cur < 5% of baseline; only disables the 3-growth recovery
 *   recover : cur >= baseline
 *             || cur >= 1.2 * prev && cur - prev >= 200
 *             || cur - prev >= 500
 *             || !dead && growth >= 3
 *   growth  : +1 only when cur - prev > 40 lines; reset when cur < 0.8 * prev;
 *             unchanged when flat, within a -20% move, or a smaller increase.
 * While frozen the old copy is served and nothing is overwritten.
 *
 * Page
 * ----
 * dist/index.html + dist/runners.json. The page has summary cards, search,
 * status / source / anomaly filters, sorting (also mirrored in the URL), a
 * responsive card layout, zip sizes and private / delisted / mirrored badges.
 * Lab builds are ranked first (by Lab score), tracker rows follow (by tracker
 * score), and nuked rows are greyed at the bottom.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// ---------------- configuration ----------------

const ROOT = process.cwd();
const TRACKER_URL = 'https://portwatch-vi.xyz/data/tracker.json';
const COMMUNITY_URL = 'https://portwatch-vi.xyz/data/community.json';
const SITE_URL = 'https://wu-yijun.github.io/GTA-VI-Monitor/';
const CACHE_ROOT = path.join(ROOT, '.cache');
const GOOD_ROOT = path.join(CACHE_ROOT, 'good');
const WORK_ROOT = path.join(CACHE_ROOT, 'work');
const TMP_ROOT = path.join(CACHE_ROOT, 'tmp');
const TRACKER_CACHE_DIR = path.join(CACHE_ROOT, 'tracker');
const TRACKER_KEY_PREFIX = 'gta6-tracker-v1-';
const DIST_DIR = path.join(ROOT, 'dist');
const ARCHIVES_DIR = path.join(DIST_DIR, 'archives');
const RUNNERS_JSON = path.join(DIST_DIR, 'runners.json');
const INDEX_HTML = path.join(DIST_DIR, 'index.html');

const CACHE_KEY_PREFIX = 'gta6-repo-v1-';
const METRIC_VERSION = 2;
const FREEZE_RATIO = 0.4;
const DEAD_RATIO = 0.05;
const JUMP_RATIO = 1.2;
const JUMP_MIN_LINES = 200;
const JUMP_ABS_LINES = 500;
const GROWTH_TARGET = 3;
const GROWTH_MIN_LINES = 40;
const GROWTH_RESET_RATIO = 0.8;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// A larger copy stays in the cache but is not uploaded to Pages (GitHub's zip
// is linked instead).
const ARCHIVE_SIZE_LIMIT = 100 * 1024 * 1024;
// A copy whose last push is this old is not packaged for the page either; the
// row links to GitHub's own zip instead (keeps the Pages artifact small).
const STALE_ARCHIVE_MS = 5 * 24 * 60 * 60 * 1000;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const isGithubRepo = (repo) => typeof repo === 'string' && GITHUB_REPO_RE.test(repo);
// Oversized diagnostics logs (*.txt, *.gz under any diagnostics/ directory) are
// replaced by a short pointer note before the archive is built.
const DIAGNOSTICS_FILE_LIMIT = 64 * 1024;
// Media files are removed when a single file is over 1 MB, or when it is over
// 128 KB and its folder holds more than 5 media files (any size).
const MEDIA_FILE_LIMIT = 128 * 1024;
const MEDIA_SINGLE_LIMIT = 1024 * 1024;
const MEDIA_FOLDER_MIN_COUNT = 6;
const MEDIA_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tga', '.tif', '.tiff', '.ico', '.avif', '.heic', '.heif',
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.mpg', '.mpeg', '.wmv', '.flv', '.3gp', '.m2ts',
  '.mp3', '.wav', '.flac', '.ogg', '.oga', '.m4a', '.aac', '.wma', '.opus', '.aiff',
]);

const ANOMALY_LABELS = {
  code_deleted: '代码大量删除',
  disappeared: '消失',
  frozen: '冻结',
  unrecoverable: '不可恢复',
  mirrored: '镜像',
  delisted: '已移出 portwatch 列表',
  private_now: '已转为私有',
  nuked: '已下架',
};
const MENTION = /windows|native|wine|translation|compat|runtime|layer|emulator|shim|hook|x64|rust/i;

// ---------------- small helpers ----------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

// ---------------- cache toolkit (installed at runtime by the workflow) ----------------

function makeCacheTools() {
  const depsDir = process.env.GTA6_CACHE_DEPS || path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'gta6-deps');
  const requireFromDeps = createRequire(path.join(depsDir, 'package.json'));

  let cache = null;
  try {
    cache = requireFromDeps('@actions/cache');
  } catch (error) {
    if (process.env.GTA6_REQUIRE_CACHE === '1') {
      console.error(`FATAL: @actions/cache could not be loaded from ${depsDir}: ${error.message}`);
      process.exit(1);
    }
    console.warn(`WARN: @actions/cache unavailable (${depsDir}); running without cache.`);
  }

  const serviceEnv = Boolean(
    process.env.ACTIONS_RUNTIME_TOKEN && (process.env.ACTIONS_CACHE_URL || process.env.ACTIONS_RESULTS_URL),
  );
  if (cache && !serviceEnv) {
    if (process.env.GTA6_REQUIRE_CACHE === '1') {
      console.error('FATAL: ACTIONS_RUNTIME_TOKEN / ACTIONS_CACHE_URL are missing; cannot use the cache service.');
      process.exit(1);
    }
    console.warn('WARN: cache service environment missing; running without cache.');
    cache = null;
  }

  return {
    enabled: Boolean(cache),
    async restore(dir, primaryKey, prefix) {
      if (!cache) return null;
      try {
        return (await cache.restoreCache([dir], primaryKey, [prefix])) ?? null;
      } catch (error) {
        console.warn(`  ! cache restore failed (${path.basename(dir)}): ${error.message}`);
        return null;
      }
    },
    async save(dir, key) {
      if (!cache) return false;
      if (!isDir(dir)) return false;
      try {
        await cache.saveCache([dir], key);
        return true;
      } catch (error) {
        // "cache already exists" on a rerun is benign.
        console.warn(`  ! cache save failed (${key}): ${error.message}`);
        return false;
      }
    },
  };
}

// ---------------- network helpers ----------------

async function fetchWithRetry(url, options = {}, attempts = 3, timeout = 20000) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
      if (response.ok) return response;
      // 4xx (except rate limiting) is a definitive answer, do not retry.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return response;
    } catch {
      /* retry */
    }
    if (attempt < attempts - 1) await sleep(1500 * (attempt + 1));
  }
  return null;
}

// ---------------- git helpers ----------------

async function lsRemote(repoPath, attempts = 3) {
  const url = `https://github.com/${repoPath}`;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const r = spawnSync('git', ['ls-remote', '--symref', url, 'HEAD'], { encoding: 'utf8', timeout: 60000 });
    if (r.status === 0) {
      const out = r.stdout || '';
      const sha = out.match(/^([0-9a-f]{40})\s+HEAD/m);
      if (sha) {
        const branch = out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
        return { sha: sha[1], branch: branch ? branch[1] : null };
      }
    }
    if (attempt < attempts - 1) await sleep(2000 * (attempt + 1));
  }
  return null;
}

async function cloneRepo(repoPath, branch, dir, attempts = 2) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    rmrf(dir);
    const r = spawnSync(
      'git',
      ['clone', '--quiet', '--depth', '1', '--branch', branch || 'main', `https://github.com/${repoPath}`, dir],
      { encoding: 'utf8', timeout: 300000 },
    );
    if (r.status === 0) return true;
    if (attempt < attempts - 1) await sleep(3000);
  }
  rmrf(dir);
  return false;
}

// ---------------- effective code line counting ----------------

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'inl', 'ipp',
  'rs', 'cs', 'java', 'kt', 'kts', 'scala', 'dart', 'php', 'groovy',
  'swift', 'm', 'mm', 'go', 'py', 'pyi', 'rb', 'lua',
  'sh', 'bash', 'zsh', 'ps1', 'psm1', 'pl', 'pm', 'r', 'jl', 'nim',
  'hlsl', 'hlsli', 'glsl', 'vert', 'frag', 'comp', 'geom', 'tesc', 'tese', 'cg', 'metal', 'sl', 'slang',
  'zig', 'd', 'v', 'sv', 'svh', 'fs', 'fsx', 'clj', 'cljs', 'ex', 'exs', 'erl', 'hrl', 'hs', 'ml', 'mli',
  'asm', 's', 'nasm', 'f', 'f90', 'f95', 'pas', 'vhd', 'dart', 'tcl', 'awk',
]);

const EXCLUDE_DIR_RE =
  /(^|\/)(node_modules|vendor|third[_-]?party|external|deps|bower_components|jspm_packages|dist|target|obj|coverage|generated|gen|__generated__)(\/|$)/i;
const EXCLUDE_FILE_RE =
  /(\.min\.(js|css)$|\.map$|\.lock$|\.snap$|_pb2\.py$|\.pb\.(go|cc|h|js)$|\.designer\.cs$|\.g\.(cs|i\.cs)$|\.generated\.\w+$|_generated\.\w+$)/i;

const COMMENT_STYLES = {
  slash: { line: ['//'], block: ['/*', '*/'] },
  hash: { line: ['#'] },
  dash: { line: ['--'] },
  semi: { line: [';'] },
  bang: { line: ['!'] },
  percent: { line: ['%'] },
  html: { block: ['<!--', '-->'] },
};

const EXT_STYLE = {
  c: 'slash', h: 'slash', cc: 'slash', cpp: 'slash', cxx: 'slash', hpp: 'slash', hh: 'slash', hxx: 'slash',
  inl: 'slash', ipp: 'slash', m: 'slash', mm: 'slash', rs: 'slash', cs: 'slash', java: 'slash', kt: 'slash',
  kts: 'slash', scala: 'slash', dart: 'slash', php: 'slash', groovy: 'slash', js: 'slash', jsx: 'slash',
  mjs: 'slash', cjs: 'slash', ts: 'slash', tsx: 'slash', mts: 'slash', cts: 'slash', go: 'slash',
  swift: 'slash', glsl: 'slash', hlsl: 'slash', hlsli: 'slash', vert: 'slash', frag: 'slash', comp: 'slash',
  geom: 'slash', tesc: 'slash', tese: 'slash', cg: 'slash', metal: 'slash', sl: 'slash', slang: 'slash',
  zig: 'slash', d: 'slash', v: 'slash', sv: 'slash', svh: 'slash', fs: 'slash', fsx: 'slash',
  py: 'hash', pyi: 'hash', rb: 'hash', sh: 'hash', bash: 'hash', zsh: 'hash', ps1: 'hash', psm1: 'hash',
  pl: 'hash', pm: 'hash', r: 'hash', jl: 'hash', nim: 'hash',
  lua: 'dash', sql: 'dash', hs: 'dash', vhd: 'dash',
  asm: 'semi', s: 'semi', nasm: 'semi', clj: 'semi', cljs: 'semi',
  f: 'bang', f90: 'bang', f95: 'bang',
  erl: 'percent', hrl: 'percent',
  html: 'html', xml: 'html',
};

function commentStyleFor(relPath) {
  const ext = path.extname(relPath).slice(1).toLowerCase();
  return COMMENT_STYLES[EXT_STYLE[ext] || 'slash'];
}

function isCodeFile(relPath) {
  if (EXCLUDE_DIR_RE.test(relPath) || EXCLUDE_FILE_RE.test(relPath)) return false;
  const ext = path.extname(relPath).slice(1).toLowerCase();
  return CODE_EXTENSIONS.has(ext);
}

/** Count non-blank lines that are not whole-line comments. Inline comments count as code. */
function countCodeLines(text, style) {
  const lineMarks = style.line || [];
  const blockOpen = style.block ? style.block[0] : null;
  const blockClose = style.block ? style.block[1] : null;
  let inBlock = false;
  let count = 0;

  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;

    if (inBlock) {
      const end = line.indexOf(blockClose);
      if (end === -1) continue;
      line = line.slice(end + blockClose.length).trim();
      inBlock = false;
      if (!line) continue;
    }

    // Strip leading full-line comments.
    let stripped = true;
    while (stripped) {
      stripped = false;
      for (const mark of lineMarks) {
        if (line.startsWith(mark)) {
          line = line.slice(mark.length).trim();
          stripped = true;
          break;
        }
      }
    }
    if (!line) continue;

    // A block comment at the start of the line.
    if (blockOpen && line.startsWith(blockOpen)) {
      const end = line.indexOf(blockClose, blockOpen.length);
      if (end === -1) {
        inBlock = true;
        continue;
      }
      line = line.slice(end + blockClose.length).trim();
      if (!line) continue;
    }

    count += 1;
    if (blockOpen) {
      const start = line.indexOf(blockOpen);
      if (start !== -1 && line.indexOf(blockClose, start + blockOpen.length) === -1) inBlock = true;
    }
  }
  return count;
}

function listTrackedFiles(dir) {
  if (!isDir(dir)) return [];
  if (isDir(path.join(dir, '.git'))) {
    const r = spawnSync('git', ['ls-files', '-z'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 128 * 1024 * 1024,
    });
    if (r.status === 0) return (r.stdout || '').split('\0').filter(Boolean);
  }

  const files = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) files.push(childRel);
    }
  };
  walk('');
  return files;
}

function readTextFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const buffer = fs.readFileSync(file);
    if (buffer.includes(0)) return null;
    return buffer.toString('utf8');
  } catch {
    return null;
  }
}

function countCodeLinesInDir(dir) {
  const files = listTrackedFiles(dir);
  let lines = 0;
  for (const rel of files) {
    if (!isCodeFile(rel)) continue;
    const text = readTextFile(path.join(dir, rel));
    if (text === null) continue;
    lines += countCodeLines(text, commentStyleFor(rel));
  }
  return { lines, files: files.length };
}

function fileCount(dir) {
  return listTrackedFiles(dir).length;
}

// ---------------- tracker + scoring (unchanged behaviour) ----------------

async function downloadTracker(tools) {
  const restoredKey = await tools.restore(TRACKER_CACHE_DIR, `${TRACKER_KEY_PREFIX}latest`, TRACKER_KEY_PREFIX);
  const cachedFile = path.join(TRACKER_CACHE_DIR, 'tracker.json');

  const response = await fetchWithRetry(
    TRACKER_URL,
    { headers: { 'User-Agent': 'gta6-runners-sync' } },
    3,
    30000,
  );

  if (response && response.ok) {
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`tracker JSON parse failed: ${error.message}`);
    }
    fs.mkdirSync(TRACKER_CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachedFile, text);
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
    const key = `${TRACKER_KEY_PREFIX}${hash}`;
    if (restoredKey !== key) await tools.save(TRACKER_CACHE_DIR, key);
    return { tracker: parsed, stale: false };
  }

  if (fs.existsSync(cachedFile)) {
    console.warn('WARN: tracker download failed; using the cached tracker.json (stale, missing entries are not marked as delisted)');
    return { tracker: JSON.parse(fs.readFileSync(cachedFile, 'utf8')), stale: true };
  }

  throw new Error(`tracker download failed: HTTP ${response ? response.status : 'network error'} (no cached tracker)`);
}

// The Lab's published scores (data/community.json). Not cached: the site
// rewrites it every ~15 minutes, and a missing copy only costs the Lab numbers
// for one run (tracker scores are still there).
async function downloadCommunity() {
  const response = await fetchWithRetry(COMMUNITY_URL, { headers: { 'User-Agent': 'gta6-runners-sync' } }, 2, 20000);
  if (!response || !response.ok) {
    console.warn('WARN: community.json download failed; Lab scores are unavailable this run');
    return null;
  }
  try {
    const json = await response.json();
    if (!json || typeof json.builds !== 'object' || !json.builds) return null;
    return json;
  } catch (error) {
    console.warn(`WARN: community.json parse failed: ${error.message}`);
    return null;
  }
}

function extractRepos(tracker) {
  const picked = [];

  // Every effort is authoritative, including private builds without a repository.
  for (const effort of tracker.efforts || []) {
    if (!effort) continue;
    if (typeof effort.repo !== 'string' || !effort.repo) {
      if (effort.id) {
        picked.push({ repo: null, source: 'effort', id: effort.id, name: effort.name || effort.id, private: true });
      }
      continue;
    }
    picked.push({ repo: effort.repo, source: 'effort', id: effort.id || null, name: effort.name || effort.id || null });
  }

  for (const candidate of tracker.candidates || []) {
    if (!candidate || typeof candidate.repo !== 'string') continue;
    const text = [candidate.name || '', candidate.description || '', candidate.language || ''].join(' ');
    if (MENTION.test(text) || /gta\s*6|gta6|gta\s*vi|windows|xbox series|x64|native/i.test(text)) {
      picked.push({ repo: candidate.repo, source: 'candidate', id: candidate.name || null, name: candidate.name || null });
    }
  }

  const seen = new Set();
  const repos = [];
  for (const pick of picked) {
    const key = pick.repo || `private:${pick.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push(pick);
  }
  repos.sort((a, b) => String(a.repo || a.name || '').localeCompare(String(b.repo || b.name || '')));
  return repos;
}

function trackerObjectsByRepo(tracker) {
  const byRepo = new Map();
  for (const effort of tracker.efforts || []) if (effort && effort.repo) byRepo.set(effort.repo, effort);
  // A rejected candidate must not shadow the effort object for the same repo
  // (that would drop gta/groundwork and show a null completion, e.g. xcl-dev/xcl).
  for (const candidate of tracker.candidates || []) {
    if (candidate && candidate.repo && !byRepo.has(candidate.repo)) byRepo.set(candidate.repo, candidate);
  }
  return byRepo;
}

function descriptionFor(entry, tracker, meta, prev) {
  const byRepo = trackerObjectsByRepo(tracker);
  const obj =
    (entry.repo && byRepo.get(entry.repo)) ||
    (entry.id && (tracker.efforts || []).find((item) => item && item.id === entry.id)) ||
    null;
  let desc = '';
  if (obj) desc = obj.summary || obj.approach || obj.description || obj.name || '';
  if (!desc && meta && meta.description) desc = meta.description;
  if (!desc && prev && prev.description) desc = prev.description;
  return String(desc || entry.repo || entry.name || entry.id || 'private build').slice(0, 160);
}

function completionScore(entry, tracker, prev) {
  // Site definition (4lwayz/portwatch-vi, assets/js/scoring.js: scoreEffort):
  // efforts are scored 0-100 from ground work + ladder milestones + playing-well tracks.
  const byRepo = trackerObjectsByRepo(tracker);
  const obj =
    (entry.repo && byRepo.get(entry.repo)) ||
    (entry.id && (tracker.efforts || []).find((item) => item && item.id === entry.id)) ||
    null;
  if (!obj || !obj.gta) return prev && prev.completion != null ? prev.completion : null;
  return scoreEffort(obj).score;
}

const GROUNDWORK = [
  { key: 'loader', weight: 0.2 },
  { key: 'shaders', weight: 0.28 },
  { key: 'graphics', weight: 0.32 },
  { key: 'proven', weight: 0.2 },
];
const SITE_TRACKS = [
  { key: 'story', weight: 0.35 },
  { key: 'render', weight: 0.25 },
  { key: 'perf', weight: 0.2 },
  { key: 'stability', weight: 0.2 },
];
const SITE_STABILITY = { unknown: 0, constant: 0, often: 0.25, sometimes: 0.55, rarely: 0.8, stable: 1 };
const MILESTONES = [
  { key: 'groundwork', at: 0 },
  { key: 'loads', at: 10 },
  { key: 'boots', at: 20 },
  { key: 'menu', at: 30 },
  { key: 'world', at: 40 },
  { key: 'playable', at: 50 },
  { key: 'complete', at: 100 },
];
const SITE_TICK = Object.fromEntries(MILESTONES.map((milestone) => [milestone.key, milestone.at]));
const SITE_LADDER = ['loads', 'boots', 'menu', 'world', 'playable'];

const clamp01 = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};

// GTA ladder values are 0 (no), 0.5 (partially) or 1 (yes).
function ladderValue(value) {
  if (value === true) return 1;
  if (value === false || value == null) return 0;
  return clamp01(value);
}

function groundworkFraction(groundwork) {
  return GROUNDWORK.reduce((sum, item) => sum + item.weight * clamp01(groundwork && groundwork[item.key]), 0);
}

function trackValues(gta = {}) {
  return {
    story: clamp01(gta.story),
    render: clamp01(gta.render),
    perf: clamp01((Number(gta.fps) || 0) / 30),
    stability:
      typeof gta.stability === 'number' ? clamp01(gta.stability) : (SITE_STABILITY[gta.stability] ?? SITE_STABILITY.unknown),
  };
}

function scoreEffort(effort) {
  if (!effort) return null;
  const gw = groundworkFraction(effort.groundwork);
  const gta = effort.gta || {};
  let score = SITE_TICK.loads * gw;
  let reached = 'groundwork';
  let prevTick = score;

  for (const key of SITE_LADDER) {
    const value = ladderValue(gta[key]);
    if (value >= 1) {
      score = SITE_TICK[key];
      prevTick = score;
      reached = key;
      continue;
    }
    if (value > 0) score = Math.max(score, prevTick + value * (SITE_TICK[key] - prevTick));
    break;
  }

  const tracks = trackValues(gta);
  const quality = SITE_TRACKS.reduce((sum, track) => sum + track.weight * tracks[track.key], 0);
  if (reached === 'playable') {
    score = SITE_TICK.playable + quality * (SITE_TICK.complete - SITE_TICK.playable);
    if (quality >= 1) reached = 'complete';
  }

  if (Number.isFinite(effort.manualScore)) score = Math.min(100, Math.max(0, effort.manualScore));
  return { score: Math.round(score * 10) / 10, reached };
}

// ---------------- PortWatch Lab views ----------------

const LAB_MIN_TESTERS = 25;
const LAB_LADDER_SHARE = 30;
const LAB_MODES = ['on', 'off'];
const LAB_PARTS = ['perf', 'render', 'memory'];
const LAB_PART_FIELDS = { perf: ['fps'], render: ['render'], memory: ['vramGb', 'ramGb'] };

function labModeTesters(build, mode) {
  if (!build) return 0;
  if (mode !== 'on' && mode !== 'off') return Math.max(labModeTesters(build, 'on'), labModeTesters(build, 'off'));
  const m = build.modes?.[mode];
  return (build.rt === mode ? (m?.testers ?? build.testers) : m?.testers) || 0;
}

function labModeEntry(build, mode) {
  const m = build?.modes?.[mode];
  if (m?.lab) return m;
  if (build?.rt === mode && build.lab) return build;
  return m ? { lab: { playable: m.score >= LAB_LADDER_SHARE }, gta: { fps: m.fps, render: m.render } } : null;
}

function labModeMissing(build, mode) {
  const m = labModeEntry(build, mode);
  if (!m?.lab?.playable) return [];
  const has = (value) => value != null && value !== '' && Number.isFinite(+value);
  return LAB_PARTS.filter((part) => !(LAB_PART_FIELDS[part].some((field) => has(m.gta?.[field])) || m.need?.[part] === 0));
}

function labModeCounts(build, mode) {
  if (mode !== 'on' && mode !== 'off') return labModeCounts(build, 'on') || labModeCounts(build, 'off');
  return labModeTesters(build, mode) >= LAB_MIN_TESTERS && labModeMissing(build, mode).length === 0;
}

// One ray-tracing mode as the site shows it (app.js: modeView).
function labModeView(build, mode) {
  const m = build.modes?.[mode];
  if (build.rt === mode) return { ...build, testers: m?.testers ?? build.testers };
  if (!(m?.testers > 0)) return null;
  if (m.lab) return { ...build, ...m, rt: mode };
  const playable = m.score >= LAB_LADDER_SHARE;
  return {
    ...build,
    rt: mode,
    short: true,
    testers: m.testers,
    gta: { fps: m.fps, render: m.render },
    lab: { score: m.score, reached: playable ? 'playable' : null, playable },
  };
}

// The build's best mode that counts; otherwise its best mode (unranked). One
// entry per repository: the stronger ranked build wins when two share a repo.
function labBuildViews(community, nukedLabIds, nukedRepos) {
  const byRepo = new Map();
  for (const [buildId, build] of Object.entries(community?.builds || {})) {
    if (!build || typeof build !== 'object') continue;
    if ((build.status ?? 'testing') !== 'testing') continue;
    if (nukedLabIds.has(buildId)) continue;
    if (build.repo && nukedRepos.has(build.repo.toLowerCase())) continue;
    const views = LAB_MODES.map((mode) => labModeView(build, mode)).filter((view) => Number.isFinite(view?.lab?.score));
    if (!views.length) continue;
    const counting = views
      .filter((view) => labModeCounts(build, view.rt))
      .sort((a, b) => b.lab.score - a.lab.score || b.testers - a.testers);
    const best = counting[0] || [...views].sort((a, b) => b.lab.score - a.lab.score || b.testers - a.testers)[0];
    if (!best?.repo) continue;
    const view = {
      buildId,
      name: build.name || buildId,
      repo: best.repo,
      score: Math.round(best.lab.score * 10) / 10,
      reached: best.lab.reached || null,
      rt: best.rt || null,
      testers: Number(best.testers) || 0,
      ranked: Boolean(counting[0]),
      playable: Boolean(best.lab.playable),
    };
    const key = view.repo.toLowerCase();
    const current = byRepo.get(key);
    const better =
      !current ||
      (view.ranked && !current.ranked) ||
      (view.ranked === current.ranked && view.score > current.score);
    if (better) byRepo.set(key, view);
  }
  return [...byRepo.values()];
}

function rankGroupOf(rec) {
  if (rec.nuked) return 2;
  return rec.lab && rec.lab.ranked ? 0 : 1;
}

function trackerArchived(tracker, repoPath) {
  for (const effort of tracker.efforts || []) {
    if (effort && effort.repo === repoPath && effort.stats && typeof effort.stats.archived === 'boolean') {
      return effort.stats.archived;
    }
  }
  return false;
}

// ---------------- repository metadata ----------------

async function fetchRepoMeta(repoPath) {
  const headers = { 'User-Agent': 'gta6-runners-sync', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetchWithRetry(`https://api.github.com/repos/${repoPath}`, { headers }, 2, 15000);
  if (!response || !response.ok) return { archived: false, description: null, fullName: null, pushedAt: null };
  try {
    const json = await response.json();
    return {
      archived: Boolean(json.archived),
      description: typeof json.description === 'string' ? json.description : null,
      // GitHub redirects a renamed repository to its canonical name; the
      // redirected API response reports the new full_name.
      fullName: typeof json.full_name === 'string' ? json.full_name : null,
      pushedAt: typeof json.pushed_at === 'string' ? json.pushed_at : null,
    };
  } catch {
    return { archived: false, description: null, fullName: null, pushedAt: null };
  }
}

// ---------------- previous state + deployed archive fallback ----------------

function keyOf(record) {
  return record.repo || `private:${record.id}`;
}

async function fetchPreviousState() {
  const response = await fetchWithRetry(
    `${SITE_URL}runners.json`,
    { headers: { 'User-Agent': 'gta6-runners-sync' } },
    3,
    15000,
  );
  if (!response || !response.ok) return { repos: {}, metricVersion: null };
  try {
    const json = await response.json();
    const repos = {};
    for (const rec of json.repos || []) {
      if (rec && (typeof rec.repo === 'string' || rec.id)) repos[keyOf(rec)] = rec;
    }
    return { repos, metricVersion: Number.isFinite(json.metricVersion) ? json.metricVersion : null };
  } catch {
    return { repos: {}, metricVersion: null };
  }
}

async function downloadSiteZip(name, prev) {
  const file = prev && typeof prev.archive === 'string' && prev.archive ? prev.archive : `${name}.zip`;
  const response = await fetchWithRetry(
    `${SITE_URL}archives/${encodeURIComponent(file)}`,
    { headers: { 'User-Agent': 'gta6-runners-sync' } },
    2,
    60000,
  );
  if (!response || !response.ok) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return null;
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const out = path.join(TMP_ROOT, `${name}.zip`);
  fs.writeFileSync(out, buffer);
  return out;
}

function extractZip(zipPath, destDir) {
  rmrf(destDir);
  fs.mkdirSync(destDir, { recursive: true });
  const r = spawnSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { encoding: 'utf8', timeout: 180000 });
  return r.status === 0;
}

/** Materialize the previous copy from the deployed archives/ directory. */
async function ensureSiteCopy(name, prevState, goodDir) {
  if (!prevState || !prevState.archive) return false;
  const zip = await downloadSiteZip(name, prevState);
  if (!zip) return false;
  if (!extractZip(zip, goodDir)) return false;
  return true;
}

// ---------------- freeze / recovery decision ----------------

function decide(baseline, cur, observation, nowIso) {
  if (!Number.isFinite(baseline) || baseline <= 0) return { accept: true, observation: null };

  if (!observation) {
    if (cur < FREEZE_RATIO * baseline) {
      return {
        accept: false,
        observation: {
          baseline,
          last: cur,
          growth: 0,
          dead: cur < DEAD_RATIO * baseline,
          since: nowIso,
        },
      };
    }
    return { accept: true, observation: null };
  }

  const prev = Number.isFinite(observation.last) ? observation.last : cur;
  if (cur >= observation.baseline) return { accept: true, observation: null };

  const jumpPct = cur >= JUMP_RATIO * prev && cur - prev >= JUMP_MIN_LINES;
  const jumpAbs = cur - prev >= JUMP_ABS_LINES;

  let growth = Number.isFinite(observation.growth) ? observation.growth : 0;
  if (cur - prev > GROWTH_MIN_LINES) growth += 1;
  else if (cur < prev * GROWTH_RESET_RATIO) growth = 0;

  const next = {
    ...observation,
    last: cur,
    growth,
    dead: cur < DEAD_RATIO * observation.baseline,
  };

  if (jumpPct || jumpAbs || (!next.dead && next.growth >= GROWTH_TARGET)) {
    return { accept: true, observation: null };
  }
  return { accept: false, observation: next };
}

// ---------------- archive generation ----------------

function githubZipUrl(repo, branch) {
  if (!branch) return `https://github.com/${repo}/archive/HEAD.zip`;
  const ref = branch.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `https://github.com/${repo}/archive/refs/heads/${ref}.zip`;
}

function githubBlobUrl(repo, ref, relative) {
  const refPath = String(ref || 'HEAD')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const pathPart = relative
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `https://github.com/${repo}/blob/${refPath}/${pathPart}`;
}

const DIAGNOSTICS_NOTICE = [
  'This diagnostics file was larger than 64 KB, so its content was replaced',
  'by GTA-VI-Monitor with this note.',
  '',
  'View the original file on GitHub:',
].join('\n');

// Every directory named diagnostics/ (at any depth) is scanned; its direct
// *.txt / *.gz children above the limit are replaced by a short pointer note.
// The caller runs this after the per-repository cache has been written, so only
// the working copy (and therefore the published zip) is trimmed.
function pruneDiagnostics(rootDir, repo, ref) {
  const dirs = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'diagnostics') dirs.push(full);
      else walk(full);
    }
  };
  walk(rootDir);

  const replaced = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(txt|gz)$/i.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      let size;
      try {
        size = fs.statSync(file).size;
      } catch {
        continue;
      }
      if (size <= DIAGNOSTICS_FILE_LIMIT) continue;
      const relative = path.relative(rootDir, file).split(path.sep).join('/');
      const url = githubBlobUrl(repo, ref, relative);
      const notice = `${DIAGNOSTICS_NOTICE}\n${url}\n\nOriginal size: ${size} bytes\n`;
      try {
        fs.writeFileSync(file, notice, 'ascii');
        replaced.push(relative);
      } catch {
        /* keep the original file when it cannot be replaced */
      }
    }
  }
  return replaced;
}

let fileCommandMissing = false;

// `file --mime-type` is the second check for a media candidate. When the
// command is unavailable (e.g. a local Windows run) the extension is trusted;
// when it runs but fails, the file is kept.
function mediaMime(file) {
  if (fileCommandMissing) return null;
  const r = spawnSync('file', ['--mime-type', '-b', '--', file], { encoding: 'utf8', timeout: 20000 });
  if (r.error && r.error.code === 'ENOENT') {
    fileCommandMissing = true;
    return null;
  }
  if (r.status !== 0) return '';
  return String(r.stdout || '').trim().split(';')[0].trim().toLowerCase();
}

const MEDIA_NOTICE = [
  "This folder's media files were removed from the archived copy by",
  'GTA-VI-Monitor because they are larger than 128 KB and the folder holds more',
  'than 5 media files, or because a single file is larger than 1 MB.',
  '',
  'Files removed:',
].join('\n');

// Per folder: count the media files (extension match, any size), then remove
// the ones over 1 MB, or over 64 KB when the folder holds more than 5 media
// files. Only files confirmed by `file --mime-type` are removed, and one
// MEDIA_REMOVED.txt per folder lists what was removed.
function pruneMedia(rootDir, repo, ref) {
  const removed = [];
  const added = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const media = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      let size;
      try {
        size = fs.statSync(path.join(dir, entry.name)).size;
      } catch {
        continue;
      }
      media.push({ name: entry.name, size });
    }
    if (media.length) {
      const targets = media.filter(
        (file) => file.size > MEDIA_SINGLE_LIMIT || (file.size > MEDIA_FILE_LIMIT && media.length >= MEDIA_FOLDER_MIN_COUNT),
      );
      const deleted = [];
      for (const file of targets) {
        const full = path.join(dir, file.name);
        const mime = mediaMime(full);
        if (mime !== null && !/^(image|video|audio)\//.test(mime)) continue;
        try {
          fs.rmSync(full);
          deleted.push(file);
        } catch {
          /* leave the file when it cannot be removed */
        }
      }
      if (deleted.length) {
        const relativeDir = path.relative(rootDir, dir).split(path.sep).join('/');
        const lines = deleted.map((file) => {
          const relative = relativeDir ? `${relativeDir}/${file.name}` : file.name;
          removed.push(relative);
          return `- ${file.name} (${file.size} bytes)\n  ${githubBlobUrl(repo, ref, relative)}`;
        });
        const note = relativeDir ? `${relativeDir}/MEDIA_REMOVED.txt` : 'MEDIA_REMOVED.txt';
        try {
          fs.writeFileSync(path.join(dir, 'MEDIA_REMOVED.txt'), `${MEDIA_NOTICE}\n${lines.join('\n')}\n`, 'ascii');
          added.push(note);
        } catch {
          /* keep the deletions even when the note cannot be written */
        }
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== '.git') visit(path.join(dir, entry.name));
    }
  };
  visit(rootDir);
  return { removed, added };
}

// `git archive HEAD` reads the commit tree, not the working copy. Rebuild the
// tree through a temporary index with the replaced blobs, without creating a
// commit or touching HEAD, and archive that tree instead.
function archiveTreeWithChanges(goodDir, name, changes) {
  const replaced = changes.replaced || [];
  const removed = changes.removed || [];
  const added = changes.added || [];
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const indexFile = path.join(TMP_ROOT, `archive-${name}.index`);
  fs.rmSync(indexFile, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const run = (args) => spawnSync('git', args, { cwd: goodDir, env, encoding: 'utf8', timeout: 120000 });
  try {
    if (run(['read-tree', 'HEAD']).status !== 0) return null;
    for (const relative of removed) {
      if (run(['update-index', '--force-remove', '--', relative]).status !== 0) return null;
    }
    for (const relative of [...replaced, ...added]) {
      const hashed = run(['hash-object', '-w', '--', relative]);
      const blob = String(hashed.stdout || '').trim();
      if (hashed.status !== 0 || !/^[0-9a-f]{40,64}$/.test(blob)) return null;
      const updated = run(['update-index', '--add', '--cacheinfo', '100644', blob, relative]);
      if (updated.status !== 0) return null;
    }
    const written = run(['write-tree']);
    const tree = String(written.stdout || '').trim();
    return written.status === 0 && /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

function makeArchive(goodDir, name, changes = {}) {
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
  const out = path.join(ARCHIVES_DIR, `${name}.zip`);
  if (isDir(path.join(goodDir, '.git'))) {
    let treeish = 'HEAD';
    const changedCount =
      (changes.replaced || []).length + (changes.removed || []).length + (changes.added || []).length;
    if (changedCount) {
      treeish = archiveTreeWithChanges(goodDir, name, changes) || 'HEAD';
      if (treeish === 'HEAD') {
        console.log(`  ! ${name}: could not rebuild the archive tree, publishing HEAD as-is`);
      }
    }
    const r = spawnSync('git', ['archive', '--format=zip', '-o', out, treeish], {
      cwd: goodDir,
      encoding: 'utf8',
      timeout: 180000,
    });
    if (r.status !== 0) {
      console.log(`  ! archive failed for ${name}: ${(r.stderr || r.stdout || '').slice(0, 200)}`);
      return null;
    }
  } else {
    const r = spawnSync('zip', ['-q', '-r', out, '.', '-x', '.git/*'], {
      cwd: goodDir,
      encoding: 'utf8',
      timeout: 180000,
    });
    if (r.status !== 0) {
      console.log(`  ! archive failed for ${name}: ${(r.stderr || r.stdout || '').slice(0, 200)}`);
      return null;
    }
  }
  return path.basename(out);
}

// ---------------- per-repository sync ----------------

function keyOfEntry(entry) {
  return entry.repo || `private:${entry.id}`;
}

function privateRecord(entry, tracker, prev) {
  const effort = (tracker.efforts || []).find((item) => item && item.id === entry.id) || null;
  const rec = {
    repo: null,
    name: entry.name || (effort && effort.name) || (prev && prev.name) || entry.id || null,
    id: entry.id || (prev && prev.id) || null,
    source: 'effort',
    branch: null,
    headSha: null,
    cacheSha: null,
    status: 'private',
    files: 0,
    codeLines: null,
    archiveLines: null,
    observation: null,
    anomalies: [],
    error: false,
    archive: null,
    description: (effort && effort.summary) || (prev && prev.description) || entry.name || entry.id || 'private build',
    completion: effort ? scoreEffort(effort).score : prev && prev.completion != null ? prev.completion : null,
    archived: false,
    sourceOnly: false,
    mirror: null,
    delisted: Boolean(entry.delisted),
    lab: null,
    nuked: Boolean(entry.nuked),
    externalUrl: null,
    stale: false,
    archiveReason: null,
  };
  if (rec.delisted) rec.anomalies.push('delisted');
  if (rec.nuked) rec.anomalies.push('nuked');
  return rec;
}

// A PortWatch Lab build can live outside GitHub (e.g. codefloe.com, a Forgejo
// host). It is still part of the leaderboard, but it cannot be cloned or
// packaged here: show its Lab score and link to the original host.
function externalRecord(entry, prevState) {
  return {
    repo: entry.repo,
    source: 'lab',
    id: entry.id || null,
    branch: null,
    headSha: null,
    cacheSha: null,
    status: 'external',
    files: 0,
    codeLines: null,
    archiveLines: null,
    observation: null,
    anomalies: [],
    error: false,
    archive: null,
    archiveUrl: null,
    renamedTo: null,
    description: 'PortWatch Lab build（非 GitHub 仓库）',
    completion: entry.lab && Number.isFinite(entry.lab.score) ? entry.lab.score : (prevState && prevState.completion) || null,
    archived: false,
    sourceOnly: false,
    mirror: null,
    name: entry.name || (prevState && prevState.name) || null,
    delisted: Boolean(entry.delisted),
    extra: false,
    lab: entry.lab || null,
    nuked: Boolean(entry.nuked),
    externalUrl: `https://${entry.repo}`,
    stale: false,
    archiveReason: null,
  };
}

async function syncRepo(entry, prevState, tracker, name, tools) {
  if (entry.external) return externalRecord(entry, prevState);

  const rec = {
    repo: entry.repo,
    source: entry.source,
    id: entry.id || null,
    branch: null,
    headSha: null,
    cacheSha: null,
    status: 'inaccessible',
    files: 0,
    codeLines: null,
    archiveLines: null,
    observation: null,
    anomalies: [],
    error: false,
    archive: null,
    archiveUrl: null,
    renamedTo: null,
    description: null,
    completion: null,
    archived: false,
    sourceOnly: false,
    mirror: (prevState && prevState.mirror) || null,
    name: entry.name || (prevState && prevState.name) || null,
    delisted: Boolean(entry.delisted),
    extra: Boolean(entry.extra || (prevState && prevState.extra)),
    lab: entry.lab || null,
    nuked: Boolean(entry.nuked),
    externalUrl: null,
    stale: false,
    archiveReason: null,
  };

  const goodDir = path.join(GOOD_ROOT, name);
  const workDir = path.join(WORK_ROOT, name);
  const prefix = `${CACHE_KEY_PREFIX}${name}-`;

  let remote = await lsRemote(entry.repo);
  rec.branch = (remote && remote.branch) || (prevState && prevState.branch) || null;
  rec.headSha = (remote && remote.sha) || (prevState && prevState.headSha) || null;
  rec.cacheSha = (prevState && prevState.cacheSha) || null;
  rec.observation = (prevState && prevState.observation) || null;

  const primary = `${prefix}${(remote && remote.sha) || rec.cacheSha || 'last'}`;
  const restoredKey = await tools.restore(goodDir, primary, prefix);
  let hasGood = Boolean(restoredKey) && isDir(goodDir);
  if (!hasGood) rmrf(goodDir);
  rec.sourceOnly = hasGood && !isDir(path.join(goodDir, '.git'));

  let baseline = prevState && Number.isFinite(prevState.archiveLines) ? prevState.archiveLines : null;
  if (baseline === null && hasGood) baseline = countCodeLinesInDir(goodDir).lines;

  const prevAnomalies = (prevState && Array.isArray(prevState.anomalies) && prevState.anomalies) || [];
  const needsSiteCopy =
    !hasGood &&
    (prevAnomalies.includes('code_deleted') ||
      prevAnomalies.includes('disappeared') ||
      (prevState && prevState.status === 'inaccessible'));

  let siteCopyFetched = false;
  if (needsSiteCopy) {
    const zip = await downloadSiteZip(name, prevState);
    if (zip && extractZip(zip, goodDir)) {
      hasGood = true;
      siteCopyFetched = true;
      rec.sourceOnly = true;
      if (baseline === null) baseline = countCodeLinesInDir(goodDir).lines;
      console.log(`  ~ ${entry.repo}: cache miss, seeded from the deployed archive`);
    }
  }

  let cur = null;
  let cloned = false;

  if (remote) {
    const unchanged = Boolean(prevState) && remote.sha === prevState.headSha && hasGood;
    if (unchanged && Number.isFinite(prevState.codeLines)) {
      cur = prevState.codeLines;
    } else if (unchanged && baseline !== null) {
      cur = baseline;
    } else {
      cloned = await cloneRepo(entry.repo, remote.branch, workDir);
      if (cloned) {
        cur = countCodeLinesInDir(workDir).lines;
      } else {
        remote = null;
      }
    }
  }

  if (remote && cur !== null) {
    rec.status = 'accessible';
    if (baseline === null || !Number.isFinite(baseline) || baseline <= 0) baseline = cur;

    const decision = decide(baseline, cur, rec.observation, new Date().toISOString());

    if (decision.accept) {
      rec.observation = null;
      rec.archiveLines = cur;
      rec.codeLines = cur;
      if (cloned) {
        rmrf(goodDir);
        fs.renameSync(workDir, goodDir);
        hasGood = true;
        rec.sourceOnly = false;
        rec.cacheSha = remote.sha;
        if (!(await tools.save(goodDir, `${prefix}${remote.sha}`))) {
          console.log(`  ! ${entry.repo}: accepted copy was not persisted to the cache`);
        }
      } else {
        rec.cacheSha = (prevState && prevState.cacheSha) || remote.sha;
        if (siteCopyFetched) {
          // The cache entry was missing but the deployed archive was usable:
          // persist it so the next run does not have to download it again.
          if (await tools.save(goodDir, `${prefix}${remote.sha}`)) rec.cacheSha = remote.sha;
        }
      }
    } else {
      rec.observation = decision.observation;
      rec.archiveLines = baseline;
      rec.codeLines = cur;
      rec.cacheSha = (prevState && prevState.cacheSha) || null;
      if (cloned) rmrf(workDir);
      if (!hasGood && (await ensureSiteCopy(name, prevState, goodDir))) {
        // The cache entry was evicted between runs: recover the previous copy
        // from the deployed archives so the freeze still has something to serve.
        hasGood = true;
        siteCopyFetched = true;
        rec.sourceOnly = true;
        if (rec.archiveLines === null) rec.archiveLines = countCodeLinesInDir(goodDir).lines;
      }
      if (siteCopyFetched) {
        const keySha = remote.sha || (prevState && prevState.headSha) || 'src';
        if (await tools.save(goodDir, `${prefix}${keySha}`)) rec.cacheSha = keySha;
      }
    }
  } else {
    rec.status = 'inaccessible';
    rec.anomalies.push('disappeared');
    rec.error = true;
    rec.codeLines = prevState && Number.isFinite(prevState.codeLines) ? prevState.codeLines : null;
    rec.observation = (prevState && prevState.observation) || null;
    rec.archiveLines = baseline;
    rec.cacheSha = (prevState && prevState.cacheSha) || null;
    if (!hasGood && (await ensureSiteCopy(name, prevState, goodDir))) {
      // The repository vanished while its cache entry was missing: keep the
      // copy that the previous deployment was serving.
      hasGood = true;
      siteCopyFetched = true;
      rec.sourceOnly = true;
      if (rec.archiveLines === null) rec.archiveLines = countCodeLinesInDir(goodDir).lines;
    }
    if (siteCopyFetched) {
      const keySha = (prevState && prevState.headSha) || 'src';
      if (await tools.save(goodDir, `${prefix}${keySha}`)) rec.cacheSha = keySha;
    }
  }

  const meta = await fetchRepoMeta(entry.repo);
  // A previous-state row under the old name of a renamed repository is the
  // same project; main() drops it once the tracker lists the canonical name.
  if (meta.fullName && meta.fullName.toLowerCase() !== entry.repo.toLowerCase()) {
    rec.renamedTo = meta.fullName;
  }
  rec.archived = meta.archived || trackerArchived(tracker, entry.repo);
  const pushedMs = meta.pushedAt ? Date.parse(meta.pushedAt) : NaN;
  rec.stale = Number.isFinite(pushedMs) && Date.now() - pushedMs >= STALE_ARCHIVE_MS;
  if (rec.archived) rec.anomalies.push('frozen');

  if (rec.observation) {
    rec.anomalies.push('code_deleted');
    rec.error = true;
    if (rec.observation.dead) rec.anomalies.push('unrecoverable');
  }

  if (rec.mirror && rec.status === 'inaccessible') rec.anomalies.push('mirrored');
  if (rec.delisted) rec.anomalies.push('delisted');
  if (entry.privateNow) rec.anomalies.push('private_now');
  if (rec.nuked) rec.anomalies.push('nuked');

  rec.description = descriptionFor(entry, tracker, meta, prevState);
  // Keep the curated description the one-off refresh wrote for rows that are
  // not in the tracker (GitHub's own description is often just a slogan).
  if (rec.extra && prevState && prevState.description) rec.description = prevState.description;
  rec.completion = completionScore(entry, tracker, prevState);
  // The site's headline/race use the Lab score; tracker.json's hand-set score
  // is the fallback for the watchlist and for rows without a Lab build.
  if (rec.lab && Number.isFinite(rec.lab.score)) rec.completion = rec.lab.score;

  if (hasGood) {
    rec.files = fileCount(goodDir);
    rec.sourceOnly = !isDir(path.join(goodDir, '.git'));
    if (rec.archiveLines === null) rec.archiveLines = countCodeLinesInDir(goodDir).lines;
    // A delisted repository that is still reachable can be linked just like
    // any other: only a frozen row must keep serving its old copy.
    const publishable = rec.status === 'accessible' && !rec.observation;
    if (publishable && rec.stale) {
      // Nothing pushed for five days: the cache still holds the copy, but the
      // page does not need to carry it (the site is close to the 1 GB limit).
      rec.archiveUrl = githubZipUrl(entry.repo, rec.branch);
      rec.archiveReason = 'stale';
      console.log(
        `  > ${entry.repo}: last push ${meta.pushedAt}, linking GitHub's zip instead of publishing a copy`,
      );
    } else {
      // The copy was written to the cache above, so trimming it here keeps the
      // cache complete while the published zip only carries the pointer notes.
      // Unreachable repositories are skipped: their GitHub link would be dead.
      const ref = rec.cacheSha || rec.headSha;
      const replaced = rec.status === 'accessible' ? pruneDiagnostics(goodDir, entry.repo, ref) : [];
      const media = rec.status === 'accessible' ? pruneMedia(goodDir, entry.repo, ref) : { removed: [], added: [] };
      if (replaced.length) {
        console.log(`  > ${entry.repo}: replaced ${replaced.length} oversized diagnostics file(s) in the archive`);
      }
      if (media.removed.length) {
        console.log(`  > ${entry.repo}: removed ${media.removed.length} media file(s) in ${media.added.length} folder(s)`);
      }
      rec.archive = makeArchive(goodDir, name, { replaced, removed: media.removed, added: media.added });
      if (rec.archive) {
        const archiveBytes = archiveSizeOf(rec.archive);
        if (archiveBytes !== null && archiveBytes > ARCHIVE_SIZE_LIMIT && publishable) {
          // Too large for GitHub Pages: keep the cache entry, but serve GitHub's
          // own zip from the page instead of uploading a copy.
          fs.rmSync(path.join(ARCHIVES_DIR, rec.archive), { force: true });
          rec.archiveUrl = githubZipUrl(entry.repo, rec.branch);
          rec.archiveReason = 'size';
          console.log(
            `  > ${entry.repo}: zip ${fmtBytes(archiveBytes)} > 100 MB, linking ${rec.archiveUrl} instead of publishing a copy`,
          );
          rec.archive = null;
        }
      }
    }
  } else if (rec.observation) {
    console.log(`  ! ${entry.repo}: frozen without a good copy (deployed archive unavailable)`);
  }

  return rec;
}

// ---------------- page generation ----------------

function htmlEscape(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtNum(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return Number(value).toLocaleString('en-US');
}

function sortedResults(results) {
  return [...results].sort(
    (a, b) =>
      rankGroupOf(a) - rankGroupOf(b) ||
      (b.completion ?? 0) - (a.completion ?? 0) ||
      String(a.repo || a.name || a.id || '').localeCompare(String(b.repo || b.name || b.id || '')),
  );
}

function attrEscape(value) {
  return htmlEscape(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function archiveSizeOf(archive) {
  if (!archive) return null;
  try {
    return fs.statSync(path.join(ARCHIVES_DIR, archive)).size;
  } catch {
    return null;
  }
}

function completionClass(value) {
  if (value >= 80) return 'high';
  if (value >= 50) return 'mid';
  if (value >= 20) return 'low';
  return 'min';
}

function formatLocal(iso) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .format(new Date(iso))
      .replace(/\//g, '-');
  } catch {
    return iso;
  }
}

function observationCell(rec) {
  if (!rec.observation) return '<span class="muted">—</span>';
  if (rec.observation.dead) return '<span class="badge anom">不可恢复</span>';
  const growth = Math.max(0, Math.min(3, Number(rec.observation.growth) || 0));
  return `<span class="obs-val">${growth}/3</span><span class="obs-bar"><i style="width:${(growth / 3) * 100}%"></i></span>`;
}

function generatePages(results) {
  const generatedIso = new Date().toISOString();
  const generatedLocal = formatLocal(generatedIso);
  const sorted = sortedResults(results);
  const total = results.length;
  const accessible = results.filter((rec) => rec.status === 'accessible').length;
  const withArchive = results.filter((rec) => rec.archive).length;
  const privateCount = results.filter((rec) => rec.status === 'private').length;
  // The "delisted" badge alone is not an anomaly; a delisted row that also
  // carries another anomaly (disappeared, frozen, ...) still counts.
  const anomalyCount = results.filter((rec) =>
    (rec.anomalies || []).some((anomaly) => anomaly !== 'delisted'),
  ).length;
  const mirrored = results.filter((rec) => (rec.anomalies || []).includes('mirrored')).length;
  const candidateCount = results.filter((rec) => rec.source === 'candidate').length;
  const labCount = results.filter((rec) => rec.lab && rec.lab.ranked).length;

  const rows = sorted
    .map((rec, index) => {
      const displayName = rec.repo || rec.name || rec.id || 'private build';
      const fullDesc = String(rec.description || rec.repo || rec.name || '');
      const desc = fullDesc.length > 140 ? `${fullDesc.slice(0, 139)}…` : fullDesc;
      const completion = Number.isFinite(rec.completion) ? rec.completion : null;
      const archiveSize = archiveSizeOf(rec.archive);
      const hasArchive = Boolean(rec.archive);
      const isPrivate = rec.status === 'private';
      const isExternal = rec.status === 'external';
      const isCandidate = rec.source === 'candidate';
      const group = rankGroupOf(rec);

      const statusBadge = isPrivate
        ? '<span class="badge priv">私有</span>'
        : isExternal
          ? '<span class="badge ext">外部</span>'
          : rec.status === 'accessible'
            ? '<span class="badge ok">可访问</span>'
            : '<span class="badge bad">不可访问</span>';
      const anomalyBadges = (rec.anomalies || [])
        .map((anomaly) => `<span class="badge anom">${htmlEscape(ANOMALY_LABELS[anomaly] || anomaly)}</span>`)
        .join('');

      const repoCell = rec.repo
        ? isExternal
          ? `<a href="${attrEscape(rec.externalUrl || `https://${rec.repo}`)}" target="_blank" rel="noopener">${htmlEscape(rec.repo)}</a>`
          : `<a href="https://github.com/${htmlEscape(rec.repo)}" target="_blank" rel="noopener">${htmlEscape(rec.repo)}</a>`
        : `<span class="private-name">${htmlEscape(rec.name || rec.id || 'private build')}</span>`;
      const sourceTag = [
        rec.source === 'lab' ? '<span class="tag lab">Lab</span>' : '',
        isCandidate ? '<span class="tag">候选</span>' : '',
      ].join('');

      const subParts = [];
      if (isPrivate) subParts.push('私有 build · 无公开仓库');
      else if (isExternal) subParts.push('非 GitHub 仓库 · 仅 Lab 评分');
      else {
        if (rec.branch) subParts.push(rec.branch);
        if (rec.files) subParts.push(`${fmtNum(rec.files)} 文件`);
      }
      if (rec.lab) {
        const rt = rec.lab.rt === 'on' ? 'RT on' : rec.lab.rt === 'off' ? 'RT off' : '';
        subParts.push(
          `Lab${rt ? ` ${rt}` : ''}${rec.lab.testers ? ` · ${fmtNum(rec.lab.testers)} testers` : ''}${rec.lab.ranked ? '' : ' · 待测'}`,
        );
      }
      const sub = subParts.join(' · ');

      const completionCell =
        completion === null
          ? '<span class="muted">—</span>'
          : `<div class="bar ${completionClass(completion)}" role="img" aria-label="完成度 ${completion}%"><span style="width:${Math.max(0, Math.min(100, completion))}%"></span></div><span class="pct">${completion}%</span>`;

      const linesCell =
        isPrivate || isExternal || !Number.isFinite(rec.codeLines)
          ? '<span class="muted">—</span>'
          : (() => {
              const delta = Number.isFinite(rec.archiveLines) ? rec.codeLines - rec.archiveLines : 0;
              const cls = delta === 0 ? 'zero' : delta > 0 ? 'pos' : 'neg';
              const sign = delta === 0 ? '±0' : delta > 0 ? `+${fmtNum(delta)}` : `−${fmtNum(Math.abs(delta))}`;
              return `<span class="cur">${fmtNum(rec.codeLines)}</span> <span class="sep">/</span> <span class="arch">${fmtNum(rec.archiveLines)}</span> <span class="delta ${cls}">${sign}</span>`;
            })();

      const archiveCell = rec.archive
        ? `<a class="btn" href="archives/${encodeURIComponent(rec.archive)}" download>下载${archiveSize ? ` · ${fmtBytes(archiveSize)}` : ''}</a>`
        : rec.archiveUrl
          ? `<a class="btn" href="${attrEscape(rec.archiveUrl)}" target="_blank" rel="noopener" title="${rec.archiveReason === 'stale' ? '超过 5 天没有更新，不发布站内副本，直接使用 GitHub 的 zip（仍照常存 cache）' : '副本 zip 超过 100 MB，不发布站内副本，直接使用 GitHub 的 zip（仍照常存 cache）'}">GitHub ZIP</a>`
          : '<span class="muted">—</span>';

      const search = `${displayName} ${rec.id || ''} ${fullDesc}`.toLowerCase();
      const empty = isPrivate || isExternal ? ' empty' : '';

      return `  <tr class="${isCandidate ? 'candidate' : ''}${rec.nuked ? ' nuked' : ''}" data-status="${attrEscape(rec.status)}" data-source="${attrEscape(rec.source || '')}" data-group="${group}" data-anomalies="${attrEscape((rec.anomalies || []).join(' '))}" data-completion="${completion === null ? -1 : completion}" data-lines="${rec.codeLines ?? 0}" data-archive-lines="${rec.archiveLines ?? 0}" data-has-archive="${hasArchive ? 1 : 0}" data-name="${attrEscape(displayName.toLowerCase())}" data-search="${attrEscape(search)}">
    <td class="rank" data-label="#">${index + 1}</td>
    <td class="repo" data-label="仓库">${repoCell}${sourceTag}${sub ? `<div class="sub">${htmlEscape(sub)}</div>` : ''}</td>
    <td class="status" data-label="状态">${statusBadge}${anomalyBadges}</td>
    <td class="desc" data-label="说明" title="${attrEscape(fullDesc)}">${htmlEscape(desc)}</td>
    <td class="completion" data-label="完成度">${completionCell}</td>
    <td class="lines${empty}" data-label="行数">${linesCell}</td>
    <td class="obs${empty}" data-label="观察">${observationCell(rec)}</td>
    <td class="archive${empty}" data-label="副本">${archiveCell}</td>
  </tr>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GTA VI PC 运行器监控</title>
<style>
:root {
  --bg: #ffffff;
  --fg: #111827;
  --muted: #6b7280;
  --border: #e5e7eb;
  --head: #f9fafb;
  --zebra: #fafafa;
  --accent: #2563eb;
  --ok: #15803d;
  --okbg: #dcfce7;
  --bad: #b91c1c;
  --badbg: #fee2e2;
  --warn: #b45309;
  --warnbg: #fef3c7;
  --priv: #4338ca;
  --privbg: #e0e7ff;
}
* { box-sizing: border-box; }
html { color-scheme: light; }
body {
  margin: 0 auto;
  padding: 1.5rem 1rem 2.5rem;
  max-width: 78rem;
  color: var(--fg);
  background: var(--bg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 15px;
  line-height: 1.45;
}
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
h1 { margin: 0 0 .25rem; font-size: 1.45rem; letter-spacing: -.01em; }
.sub { margin: 0; color: var(--muted); font-size: .875rem; }
.json-link { font-size: .8rem; color: var(--accent); text-decoration: none; border: 1px solid var(--border); border-radius: 999px; padding: .25rem .6rem; }
.json-link:hover { background: var(--head); }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: .6rem; margin: 1.1rem 0; }
.stat { border: 1px solid var(--border); border-radius: 10px; padding: .6rem .75rem; background: #fff; }
.stat .num { display: block; font-size: 1.35rem; font-weight: 700; line-height: 1.15; }
.stat .label { color: var(--muted); font-size: .78rem; }
.stat.warn .num { color: var(--warn); }
.toolbar { display: flex; flex-wrap: wrap; align-items: flex-end; gap: .6rem .8rem; margin: 1rem 0 .75rem; }
.field { display: flex; flex-direction: column; gap: .2rem; }
.field label { font-size: .72rem; color: var(--muted); }
input[type="search"], select {
  font: inherit;
  font-size: .85rem;
  padding: .35rem .5rem;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: #fff;
  color: var(--fg);
}
input[type="search"] { min-width: 14rem; }
.check { display: flex; align-items: center; gap: .35rem; font-size: .85rem; color: var(--muted); padding-bottom: .35rem; white-space: nowrap; }
.btn {
  display: inline-block;
  padding: .3rem .6rem;
  border: 0;
  border-radius: 7px;
  background: var(--accent);
  color: #fff;
  text-decoration: none;
  font: inherit;
  font-size: .78rem;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.btn:hover { filter: brightness(.95); }
.btn.ghost { background: #fff; color: var(--fg); border: 1px solid var(--border); }
.count { margin-left: auto; padding-bottom: .4rem; color: var(--muted); font-size: .82rem; white-space: nowrap; }
.table-wrap { border: 1px solid var(--border); border-radius: 12px; }
table { width: 100%; border-collapse: collapse; font-size: .86rem; }
thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--head);
  padding: .55rem .6rem;
  border-bottom: 1px solid var(--border);
  text-align: left;
  font-size: .76rem;
  font-weight: 600;
  color: #374151;
  white-space: nowrap;
}
tbody td { padding: .5rem .6rem; border-bottom: 1px solid var(--border); vertical-align: top; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:nth-child(even) { background: var(--zebra); }
tbody tr:hover { background: #f3f4f6; }
tbody tr.candidate { color: #4b5563; }
tbody tr.candidate .repo a { color: #4b5563; }
td.rank { width: 2.2rem; text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
td.repo { min-width: 13rem; }
td.repo a { color: var(--accent); text-decoration: none; font-weight: 600; }
td.repo a:hover { text-decoration: underline; }
.private-name { font-weight: 600; color: var(--priv); }
.sub-line { margin-top: .15rem; color: var(--muted); font-size: .75rem; }
td .sub { margin-top: .15rem; color: var(--muted); font-size: .75rem; }
.tag { display: inline-block; margin-left: .35rem; padding: .05rem .35rem; border-radius: 999px; font-size: .68rem; font-weight: 600; color: var(--muted); background: #f3f4f6; border: 1px solid var(--border); }
.tag.lab { color: #1d4ed8; background: #eff6ff; border-color: #bfdbfe; }
tbody tr.nuked { opacity: .55; }
tbody tr.nuked:hover { opacity: .85; }
td.status { min-width: 7.5rem; }
.badge { display: inline-block; padding: .08rem .4rem; margin: 0 .15rem .15rem 0; border-radius: 999px; font-size: .7rem; font-weight: 600; white-space: nowrap; }
.badge.ok { background: var(--okbg); color: var(--ok); }
.badge.bad { background: var(--badbg); color: var(--bad); }
.badge.anom { background: var(--warnbg); color: var(--warn); }
.badge.priv { background: var(--privbg); color: var(--priv); }
.badge.ext { background: #eef2ff; color: #3730a3; }
td.desc { max-width: 22rem; }
td.completion { min-width: 7rem; }
.bar { height: 7px; margin-bottom: .2rem; border-radius: 999px; background: #e5e7eb; overflow: hidden; }
.bar span { display: block; height: 100%; border-radius: 999px; background: var(--accent); }
.bar.high span { background: #16a34a; }
.bar.mid span { background: #2563eb; }
.bar.low span { background: #d97706; }
.bar.min span { background: #9ca3af; }
.pct { font-size: .8rem; font-variant-numeric: tabular-nums; }
td.lines { min-width: 9rem; white-space: nowrap; font-variant-numeric: tabular-nums; }
.cur { font-weight: 600; }
.arch, .sep { color: var(--muted); }
.delta { margin-left: .2rem; font-size: .72rem; }
.delta.zero { color: var(--muted); }
.delta.neg { color: var(--bad); }
.delta.pos { color: var(--ok); }
td.obs { min-width: 5rem; }
.obs-val { font-size: .8rem; font-variant-numeric: tabular-nums; }
.obs-bar { display: inline-block; width: 2.2rem; height: 5px; margin-left: .35rem; border-radius: 999px; background: #e5e7eb; overflow: hidden; vertical-align: middle; }
.obs-bar i { display: block; height: 100%; background: var(--warn); }
.muted { color: var(--muted); }
details.legend { margin-top: 1.1rem; border: 1px solid var(--border); border-radius: 10px; padding: .6rem .8rem; background: #fff; }
details.legend summary { cursor: pointer; font-size: .85rem; font-weight: 600; }
details.legend p { margin: .5rem 0 0; color: var(--muted); font-size: .8rem; line-height: 1.6; }
footer { display: flex; flex-wrap: wrap; gap: .4rem 1rem; margin-top: 1.2rem; color: var(--muted); font-size: .78rem; }
footer a { color: var(--accent); }
[hidden] { display: none !important; }
@media (max-width: 900px) {
  .table-wrap { border: 0; border-radius: 0; }
  table, thead, tbody, tr, td { display: block; width: 100%; }
  thead { display: none; }
  tbody tr { margin: 0 0 .8rem; padding: .6rem .7rem; border: 1px solid var(--border); border-radius: 12px; background: #fff; }
  tbody tr:nth-child(even) { background: #fff; }
  tbody tr.candidate { background: #fcfcfd; }
  tbody td { padding: .15rem 0; border: 0; }
  tbody td::before { content: attr(data-label); display: inline-block; min-width: 3.6rem; color: var(--muted); font-size: .75rem; }
  td.rank { display: none; }
  td.repo { padding-bottom: .35rem; }
  td.repo::before { display: none; }
  td.desc { max-width: none; padding: .15rem 0 .35rem; }
  td.desc::before { display: block; }
  td.empty { display: none; }
  td.completion .bar { max-width: 12rem; }
  td.archive { padding-top: .35rem; }
  .field.search { flex: 1 1 100%; }
  .field.search input { width: 100%; min-width: 0; }
  .count { margin-left: 0; }
}
@media print {
  .toolbar, .json-link { display: none; }
  body { max-width: none; }
}
</style>
</head>
<body>
<header class="page-head">
  <div>
    <h1>GTA VI PC 运行器监控</h1>
    <p class="sub">portwatch 数据 + 本地副本 · 更新于 <time datetime="${generatedIso}">${generatedLocal} (UTC+8)</time></p>
  </div>
  <a class="json-link" href="runners.json">runners.json</a>
</header>

<section class="summary" aria-label="概览">
  <div class="stat"><span class="num">${total}</span><span class="label">总条目</span></div>
  <div class="stat"><span class="num">${accessible}</span><span class="label">可访问</span></div>
  <div class="stat"><span class="num">${withArchive}</span><span class="label">可下载副本</span></div>
  <div class="stat"><span class="num">${privateCount}</span><span class="label">私有</span></div>
  <div class="stat warn" title="不含「已移出 portwatch 列表」标识本身"><span class="num">${anomalyCount}</span><span class="label">异常</span></div>
  <div class="stat"><span class="num">${mirrored}</span><span class="label">镜像</span></div>
  <div class="stat"><span class="num">${candidateCount}</span><span class="label">候选</span></div>
  <div class="stat"><span class="num">${labCount}</span><span class="label">Lab 主榜</span></div>
</section>

<section class="toolbar" id="toolbar" hidden>
  <div class="field search">
    <label for="q">搜索</label>
    <input id="q" type="search" placeholder="仓库 / 名称 / 说明" autocomplete="off">
  </div>
  <div class="field">
    <label for="status">状态</label>
    <select id="status">
      <option value="all">全部</option>
      <option value="accessible">可访问</option>
      <option value="private">私有</option>
      <option value="external">外部</option>
      <option value="inaccessible">不可访问</option>
    </select>
  </div>
  <div class="field">
    <label for="source">来源</label>
    <select id="source">
      <option value="all">全部</option>
      <option value="effort">portwatch 收录</option>
      <option value="candidate">候选 / 副本</option>
      <option value="lab">PortWatch Lab</option>
    </select>
  </div>
  <div class="field">
    <label for="anomaly">异常</label>
    <select id="anomaly">
      <option value="all">全部</option>
      <option value="mirrored">镜像</option>
      <option value="delisted">已移出</option>
      <option value="private_now">已转为私有</option>
      <option value="disappeared">消失</option>
      <option value="code_deleted">观察</option>
      <option value="unrecoverable">不可恢复</option>
      <option value="frozen">冻结</option>
      <option value="nuked">已下架</option>
    </select>
  </div>
  <label class="check"><input id="archive" type="checkbox"> 只看有副本</label>
  <div class="field">
    <label for="sort">排序</label>
    <select id="sort">
      <option value="completion">完成度</option>
      <option value="name">名称</option>
      <option value="lines">当前行数</option>
      <option value="archive">归档行数</option>
    </select>
  </div>
  <button type="button" id="reset" class="btn ghost">重置</button>
  <span class="count" id="count" aria-live="polite">显示 ${total} / ${total}</span>
</section>

<div class="table-wrap">
<table id="repos">
  <thead>
    <tr>
      <th class="rank" scope="col">#</th>
      <th scope="col">仓库 / 名称</th>
      <th scope="col">状态</th>
      <th scope="col">说明</th>
      <th scope="col">完成度</th>
      <th scope="col">行数（当前 / 归档）</th>
      <th scope="col">观察</th>
      <th scope="col">副本</th>
    </tr>
  </thead>
  <tbody>
${rows}
  </tbody>
</table>
</div>

<details class="legend">
  <summary>说明与图例</summary>
  <p><b>当前行数</b>为远端最新提交的有效代码行（不含空行和整行注释）；<b>归档行数</b>为页面提供下载的副本的行数；<b>±</b> 为当前相对归档的差值，红色表示归档副本比当前多（冻结的旧副本）。</p>
  <p><b>可访问</b> 正常获取；<b>不可访问</b> 当前无法获取；<b>私有</b> portwatch 收录但没有公开仓库/代码；<b>镜像</b> 原仓库不可访问，副本来自镜像源；<b>已移出 portwatch 列表</b> 不再出现在 tracker 中，但保留；<b>已转为私有</b> 仍收录在 portwatch，但仓库已转回私有/下线，页面保留最后一版公开副本；<b>观察 n/3</b> 缩水后每轮增长 &gt;40 行才计入的恢复进度；<b>不可恢复</b> 有效行数跌破基线的 5%；<b>候选</b> 是 portwatch 未收录的候选/副本。</p>
  <p><b>GitHub ZIP</b> 副本 zip 超过 100 MB，或仓库超过 5 天没有新的 push 时，不发布站内副本，按钮直接指向 GitHub 的 zip；该副本仍照常存入 Actions cache。</p>
  <p><b>外部</b> 是 PortWatch Lab 里不在 GitHub 上的 build（如 codefloe.com），只显示 Lab 分和原站链接，不 clone、不归档。</p>
  <p><b>完成度</b>：能对上 PortWatch Lab（community.json）的 build 用 Lab 社区实测分（取计入排名的 RT 模式，需 ≥25 testers 且 perf/render/memory 三部分都测到）；其余用 portwatch tracker 的手工分。Lab 主榜行排在前面，tracker 行其次，<b>已下架</b>（DMCA 等）的行灰显并排在最后。</p>
</details>

<footer>
  <span>数据源：<a href="https://portwatch-vi.xyz" target="_blank" rel="noopener">portwatch-vi.xyz</a></span>
  <span><a href="runners.json">runners.json</a></span>
  <span>由 <code>scripts/gta6-windows-runner-sync.mjs</code> 生成</span>
</footer>

<script>
(() => {
  const table = document.getElementById('repos');
  if (!table) return;
  const tbody = table.tBodies[0];
  const rows = Array.from(tbody.rows);
  const toolbar = document.getElementById('toolbar');
  toolbar.hidden = false;
  const q = document.getElementById('q');
  const status = document.getElementById('status');
  const source = document.getElementById('source');
  const anomaly = document.getElementById('anomaly');
  const archive = document.getElementById('archive');
  const sort = document.getElementById('sort');
  const reset = document.getElementById('reset');
  const count = document.getElementById('count');
  const state = { q: '', status: 'all', source: 'all', anomaly: 'all', archive: false, sort: 'completion' };
  const params = new URLSearchParams(location.search);

  const readUrl = () => {
    state.q = (params.get('q') || '').trim();
    state.status = params.get('status') || 'all';
    state.source = params.get('source') || 'all';
    state.anomaly = params.get('anomaly') || 'all';
    state.archive = params.get('archive') === '1';
    state.sort = params.get('sort') || 'completion';
    q.value = state.q;
    status.value = state.status;
    source.value = state.source;
    anomaly.value = state.anomaly;
    archive.checked = state.archive;
    sort.value = state.sort;
  };

  const writeUrl = () => {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.status !== 'all') p.set('status', state.status);
    if (state.source !== 'all') p.set('source', state.source);
    if (state.anomaly !== 'all') p.set('anomaly', state.anomaly);
    if (state.archive) p.set('archive', '1');
    if (state.sort !== 'completion') p.set('sort', state.sort);
    const qs = p.toString();
    try {
      history.replaceState(null, '', qs ? '?' + qs : location.pathname + location.hash);
    } catch {
      /* file:// previews and embedded browsers can reject this */
    }
  };

  const matches = (row) => {
    const d = row.dataset;
    if (state.q && !(d.search || '').includes(state.q.toLowerCase())) return false;
    if (state.status !== 'all' && d.status !== state.status) return false;
    if (state.source !== 'all' && d.source !== state.source) return false;
    if (state.anomaly !== 'all' && !(d.anomalies || '').split(' ').includes(state.anomaly)) return false;
    if (state.archive && d.hasArchive !== '1') return false;
    return true;
  };

  const updateRanks = () => {
    let n = 0;
    for (const row of rows) {
      if (row.hidden) continue;
      n += 1;
      if (row.cells[0]) row.cells[0].textContent = String(n);
    }
  };

  const compare = (a, b) => {
    if (state.sort === 'name') return (a.dataset.name || '').localeCompare(b.dataset.name || '');
    if (state.sort === 'lines') return Number(b.dataset.lines || 0) - Number(a.dataset.lines || 0);
    if (state.sort === 'archive') return Number(b.dataset.archiveLines || 0) - Number(a.dataset.archiveLines || 0);
    return (
      Number(a.dataset.group || 1) - Number(b.dataset.group || 1) ||
      Number(b.dataset.completion || -1) - Number(a.dataset.completion || -1)
    );
  };

  const sortRows = () => {
    rows.sort(compare);
    for (const row of rows) tbody.appendChild(row);
    updateRanks();
  };

  const apply = () => {
    let visible = 0;
    for (const row of rows) {
      const show = matches(row);
      row.hidden = !show;
      if (show) visible += 1;
    }
    count.textContent = '显示 ' + visible + ' / ' + rows.length;
    updateRanks();
    writeUrl();
  };

  const resetAll = () => {
    state.q = '';
    state.status = 'all';
    state.source = 'all';
    state.anomaly = 'all';
    state.archive = false;
    state.sort = 'completion';
    q.value = '';
    status.value = 'all';
    source.value = 'all';
    anomaly.value = 'all';
    archive.checked = false;
    sort.value = 'completion';
    sortRows();
    apply();
  };

  readUrl();
  q.addEventListener('input', () => { state.q = q.value.trim(); apply(); });
  status.addEventListener('change', () => { state.status = status.value; apply(); });
  source.addEventListener('change', () => { state.source = source.value; apply(); });
  anomaly.addEventListener('change', () => { state.anomaly = anomaly.value; apply(); });
  archive.addEventListener('change', () => { state.archive = archive.checked; apply(); });
  sort.addEventListener('change', () => { state.sort = sort.value; sortRows(); apply(); });
  reset.addEventListener('click', resetAll);
  sortRows();
  apply();
})();
</script>
</body>
</html>`;

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(INDEX_HTML, html);

  const runnersJson = {
    schema: 5,
    metricVersion: METRIC_VERSION,
    generatedAt: generatedIso,
    trackerUrl: TRACKER_URL,
    total,
    accessible,
    private: privateCount,
    anomalies: anomalyCount,
    errors: results.filter((rec) => rec.error).length,
    repos: sorted.map((rec) => ({
      repo: rec.repo || null,
      name: rec.name || null,
      source: rec.source,
      id: rec.id,
      branch: rec.branch,
      status: rec.status,
      private: rec.status === 'private',
      delisted: Boolean(rec.delisted),
      headSha: rec.headSha,
      cacheSha: rec.cacheSha,
      files: rec.files,
      codeLines: rec.codeLines,
      archiveLines: rec.archiveLines,
      observation: rec.observation,
      anomalies: rec.anomalies,
      error: rec.error,
      archive: rec.archive || null,
      archiveUrl: rec.archiveUrl || null,
      archiveReason: rec.archiveReason || null,
      externalUrl: rec.externalUrl || null,
      stale: Boolean(rec.stale),
      renamedTo: rec.renamedTo || null,
      archiveSize: archiveSizeOf(rec.archive),
      description: rec.description,
      completion: rec.completion,
      sourceOnly: rec.sourceOnly,
      mirror: rec.mirror || null,
      extra: Boolean(rec.extra),
      nuked: Boolean(rec.nuked),
      lab: rec.lab || null,
    })),
  };
  fs.writeFileSync(RUNNERS_JSON, JSON.stringify(runnersJson, null, 2));
}

// ---------------- names ----------------

function assignNames(entries) {
  const names = new Map();
  const used = new Set();
  for (const entry of entries) {
    if (!entry.repo) continue;
    let name = entry.repo.replace(/[^A-Za-z0-9_-]/g, '__');
    if (used.has(name)) {
      name = `${name}-${crypto.createHash('sha1').update(entry.repo).digest('hex').slice(0, 8)}`;
    }
    used.add(name);
    names.set(entry.repo, name);
  }
  return names;
}

// ---------------- main ----------------

function mergeEntries(trackerEntries, previousRecords, stale = false, labByRepo = null) {
  const previousPublicIds = new Set(previousRecords.filter((rec) => rec.repo && rec.id).map((rec) => rec.id));
  const newByKey = new Map(trackerEntries.map((entry) => [keyOfEntry(entry), entry]));
  const newById = new Map(trackerEntries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));

  const entries = [];
  for (const entry of trackerEntries) {
    if (entry.private && entry.id && previousPublicIds.has(entry.id)) {
      // The project used to be public and is private now. Keep the public copy
      // (added below as a retained entry) instead of adding a duplicate row.
      continue;
    }
    entries.push(entry);
  }

  const retainedPrivate = [];
  for (const rec of previousRecords) {
    // Rows added outside the tracker by the one-off refresh stay in the list
    // without the "delisted" badge; the regular sync refreshes them normally.
    // Once the tracker lists the same repository, its own entry wins.
    if (rec.extra && rec.repo && !newByKey.has(rec.repo)) {
      entries.push({
        repo: rec.repo,
        source: rec.source || 'candidate',
        id: rec.id || null,
        name: rec.name || null,
        extra: true,
        prev: rec,
      });
      continue;
    }
    const next = rec.id ? newById.get(rec.id) : null;
    // Still listed in the tracker, but the repository is private again: keep
    // the last public copy, drop the "delisted" badge and flag the transition.
    const nowPrivate = Boolean(next && !next.repo);
    if (next && next.repo) continue; // now public (or renamed public): the new entry wins
    if (!next && newByKey.has(keyOf(rec))) continue; // still listed under the same key
    if (next && !next.repo && !rec.repo) continue; // still private under the same key
    if (rec.repo) {
      // A PortWatch Lab build is not part of tracker.json, so "not in the
      // tracker" must not mark it delisted while the Lab still lists it.
      const listedInLab = Boolean(rec.repo && labByRepo && labByRepo.has(rec.repo.toLowerCase()));
      entries.push({
        repo: rec.repo,
        source: rec.source || 'retained',
        id: rec.id || null,
        name: rec.name || null,
        delisted: listedInLab ? false : nowPrivate ? false : Boolean(rec.delisted) || !stale,
        privateNow: nowPrivate,
        prev: rec,
      });
    } else {
      retainedPrivate.push({ ...rec, delisted: Boolean(rec.delisted) || !stale });
    }
  }

  return { entries, retainedPrivate };
}

async function main() {
  const tools = makeCacheTools();

  rmrf(CACHE_ROOT);
  fs.mkdirSync(GOOD_ROOT, { recursive: true });
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  rmrf(DIST_DIR);
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });

  const { tracker, stale } = await downloadTracker(tools);
  const community = await downloadCommunity();
  const previous = await fetchPreviousState();

  if (previous.metricVersion !== null && previous.metricVersion !== METRIC_VERSION) {
    console.warn(`WARN: metric version changed (${previous.metricVersion} -> ${METRIC_VERSION}); baselines will be re-counted.`);
    for (const rec of Object.values(previous.repos)) {
      delete rec.archiveLines;
      delete rec.observation;
      delete rec.codeLines;
    }
  }

  const trackerEntries = extractRepos(tracker);
  if (!trackerEntries.length) throw new Error('tracker produced no repositories');

  const previousRecords = Object.values(previous.repos);

  const nukedLabIds = new Set((tracker.nukedBuilds || []).map((item) => item && item.lab).filter(Boolean));
  const nukedEffortIds = new Set((tracker.nukedBuilds || []).map((item) => item && item.effort).filter(Boolean));
  const nukedRepos = new Set(
    (tracker.nukedBuilds || []).map((item) => item && item.repo && item.repo.toLowerCase()).filter(Boolean),
  );
  const isNuked = (entry) =>
    Boolean((entry.id && nukedEffortIds.has(entry.id)) || (entry.repo && nukedRepos.has(entry.repo.toLowerCase())));

  const labViews = labBuildViews(community, nukedLabIds, nukedRepos);
  const labByRepo = new Map(labViews.map((view) => [view.repo.toLowerCase(), view]));

  const { entries, retainedPrivate } = mergeEntries(trackerEntries, previousRecords, stale, labByRepo);
  for (const entry of entries) {
    entry.nuked = isNuked(entry);
    if (entry.repo) {
      entry.external = !isGithubRepo(entry.repo);
      const lab = labByRepo.get(entry.repo.toLowerCase());
      if (lab) {
        entry.lab = lab;
        // Still listed on the Lab: clear a stale "delisted" flag left by an
        // earlier run that treated Lab-only rows as tracker removals.
        entry.delisted = false;
      }
    }
  }
  for (const lab of labViews) {
    if (entries.some((entry) => entry.repo && entry.repo.toLowerCase() === lab.repo.toLowerCase())) continue;
    entries.push({
      repo: lab.repo,
      source: 'lab',
      id: lab.buildId,
      name: lab.name,
      lab,
      nuked: false,
      external: !isGithubRepo(lab.repo),
    });
  }

  const names = assignNames(entries.filter((entry) => entry.repo));
  console.log(
    `Repositories: ${entries.length} (+${retainedPrivate.length} retained private); previous state: ${previousRecords.length}; cache: ${tools.enabled ? 'on' : 'off'}; tracker: ${stale ? 'stale cache' : 'live'}; Lab: ${labViews.length} builds (${labViews.filter((view) => view.ranked).length} ranked)${community ? '' : ' (unavailable)'}`,
  );

  const results = [];
  for (const entry of entries) {
    if (!entry.repo) {
      const prev = (entry.id && previous.repos[`private:${entry.id}`]) || null;
      const rec = privateRecord(entry, tracker, prev);
      results.push(rec);
      console.log(`PRIV ${rec.name || rec.id} completion=${rec.completion ?? '-'}${rec.delisted ? ' [delisted]' : ''}`);
      continue;
    }

    const name = names.get(entry.repo);
    const prev = entry.prev || previous.repos[entry.repo] || null;
    let rec;
    try {
      rec = await syncRepo(entry, prev, tracker, name, tools);
    } catch (error) {
      console.error(`  ! ${entry.repo}: ${error.message}`);
      rec = {
        repo: entry.repo,
        name: entry.name || (prev && prev.name) || null,
        source: entry.source,
        id: entry.id || null,
        branch: null,
        headSha: null,
        cacheSha: null,
        status: 'inaccessible',
        files: 0,
        codeLines: null,
        archiveLines: null,
        observation: null,
        anomalies: ['disappeared'],
        error: true,
        archive: null,
        archiveUrl: null,
        renamedTo: null,
        description: entry.repo,
        completion: entry.lab ? entry.lab.score : null,
        archived: false,
        sourceOnly: false,
        mirror: (prev && prev.mirror) || null,
        delisted: Boolean(entry.delisted),
        lab: entry.lab || null,
        nuked: Boolean(entry.nuked),
        externalUrl: null,
        stale: false,
        archiveReason: null,
      };
      if (entry.delisted) rec.anomalies.push('delisted');
      if (entry.nuked) rec.anomalies.push('nuked');
    }
    results.push(rec);

    const anomalies = rec.anomalies.length ? ` [${rec.anomalies.join('/')}]` : '';
    const obs = rec.observation ? (rec.observation.dead ? ' dead' : ` obs=${rec.observation.growth}/3`) : '';
    console.log(
      `${rec.status === 'accessible' ? 'OK  ' : 'BAD '} ${rec.repo}${anomalies} files=${rec.files} lines=${rec.codeLines ?? '-'}/${rec.archiveLines ?? '-'}${obs}`,
    );
  }

  // A rename leaves the old name in the previous state while the tracker lists
  // the new one. Both rows point at the same GitHub repository, so drop the
  // stale alias (and any copy it just produced) instead of keeping it as a
  // separate, delisted project.
  const canonical = new Map(
    results.filter((rec) => rec.repo && !rec.renamedTo).map((rec) => [rec.repo.toLowerCase(), rec]),
  );
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const rec = results[index];
    if (!rec.repo || !rec.renamedTo) continue;
    if (!canonical.has(rec.renamedTo.toLowerCase())) continue;
    if (rec.archive) fs.rmSync(path.join(ARCHIVES_DIR, rec.archive), { force: true });
    console.log(`  ~ ${rec.repo}: renamed to ${rec.renamedTo}, dropping the stale duplicate row`);
    results.splice(index, 1);
  }

  for (const rec of retainedPrivate) {
    if (rec.delisted) rec.anomalies = Array.from(new Set([...(rec.anomalies || []), 'delisted']));
    if (rec.id && nukedEffortIds.has(rec.id)) {
      rec.nuked = true;
      rec.anomalies = Array.from(new Set([...(rec.anomalies || []), 'nuked']));
    }
    results.push(rec);
  }

  rmrf(WORK_ROOT);

  generatePages(results);

  const accessible = results.filter((rec) => rec.status === 'accessible').length;
  const privateCount = results.filter((rec) => rec.status === 'private').length;
  const errorCount = results.filter((rec) => rec.error).length;
  console.log(
    `\nDone: ${results.length} entries (${accessible} accessible, ${privateCount} private, ${retainedPrivate.length} retained private), ${errorCount} with error flags. Pages: dist/index.html, dist/runners.json`,
  );
}

const IS_MAIN = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (IS_MAIN) {
  main().catch((error) => {
    console.error('FATAL', error);
    process.exit(1);
  });
}

export {
  ANOMALY_LABELS,
  ARCHIVES_DIR,
  CACHE_KEY_PREFIX,
  DIST_DIR,
  GOOD_ROOT,
  INDEX_HTML,
  METRIC_VERSION,
  RUNNERS_JSON,
  SITE_URL,
  assignNames,
  countCodeLinesInDir,
  decide,
  extractRepos,
  generatePages,
  makeArchive,
  makeCacheTools,
  mergeEntries,
  labBuildViews,
  rankGroupOf,
  pruneDiagnostics,
  pruneMedia,
};

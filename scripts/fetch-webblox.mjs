// Pull Roblox's official browser client (binary type "WebClientApp") from
// setup.rbxcdn.com into vendor/webblox/engine/, plus a pinned copy of its live
// FFlags. The engine is an Emscripten build: WasmPlayer.js boots WebClient.js +
// WebClient.wasm and prefetches files listed in its version-specific index
// from the same base URL.
//
// Run: bun run fetch:webblox [version-xxxxxxxxxxxxxxxx]
// Without an argument the current production version is resolved from
// clientsettings.roblox.com. Files already on disk with the expected size are
// skipped, so an interrupted run resumes. WebClient.wasm (about 100 MB) also
// gets a gzip copy beside it, which the server sends to browsers that accept it.

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "vendor", "webblox", "engine");
const VERSION_FILE = join(OUT, "version.json");

const BINARY_TYPE = "WebClientApp";
const CLIENT_VERSION_URL = `https://clientsettings.roblox.com/v2/client-version/${BINARY_TYPE}`;
const FLAGS_URL = `https://clientsettingscdn.roblox.com/v2/settings/application/${BINARY_TYPE}`;
const CDN = "https://setup.rbxcdn.com/webclient";
// Loaded by WasmPlayer.js by name; everything else comes from the metadata list.
const CORE = ["WasmPlayer.js", "WebClient.js", "WebClient.wasm"];
const CONCURRENCY = 16;
const RETRIES = 3;
const VERSION_RE = /^version-[0-9a-f]{16}$/;
const GZIP = ["WebClient.wasm"];

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function sizeOnDisk(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

// Downloads url to path, writing through a .part file so a crash never leaves a
// truncated file that a later run would mistake for complete. Anything already
// on disk was therefore fully written for the version recorded in version.json.
async function download(url, path, expectedSize) {
  const existing = await sizeOnDisk(path);
  if (existing >= 0 && (expectedSize === undefined || existing === expectedSize)) return false;
  let lastError;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      const length = res.headers.get("content-length");
      const declared = res.headers.get("content-encoding") || length === null ? NaN : Number(length);
      const want = expectedSize ?? (Number.isFinite(declared) ? declared : undefined);
      if (want !== undefined && body.length !== want) throw new Error(`size ${body.length}, expected ${want}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.part`, body);
      await rename(`${path}.part`, path);
      return true;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`${url}: ${lastError.message}`);
}

// Current builds use a byte-prefix-compressed file index. Older builds use JSON.
// Format: rbxfsindex 1 followed by prefix-byte-count, suffix and size (tab-separated).
function parseFsIndex(buf) {
  const header = Buffer.from("rbxfsindex 1\n");
  if (!buf.subarray(0, header.length).equals(header)) throw new Error("Unsupported fsindex header");
  const entries = [];
  let prev = Buffer.alloc(0);
  let pos = header.length;
  while (pos < buf.length) {
    const a = buf.indexOf(9, pos);
    const b = a < 0 ? -1 : buf.indexOf(9, a + 1);
    const end = b < 0 ? -1 : buf.indexOf(10, b + 1);
    if (a < 0 || b < 0 || end < 0) throw new Error("Truncated fsindex");
    const prefix = buf.subarray(pos, a).toString();
    const suffix = buf.subarray(a + 1, b);
    const size = buf.subarray(b + 1, end).toString();
    if (!/^\d+$/.test(prefix) || !/^\d+$/.test(size) || suffix.includes(10) ||
        Number(prefix) > prev.length || !Number.isSafeInteger(Number(size))) {
      throw new Error("Malformed fsindex entry");
    }
    prev = Buffer.concat([prev.subarray(0, Number(prefix)), suffix]);
    entries.push({ path: prev.toString("utf8"), size: Number(size) });
    pos = end + 1;
  }
  if (!entries.length) throw new Error("Empty fsindex");
  return entries;
}

async function loadIndex(base) {
  const name = "WebClient.fsindex.txt";
  const res = await fetch(`${base}/${name}`);
  if (res.ok) {
    const raw = Buffer.from(await res.arrayBuffer());
    const entries = parseFsIndex(raw);
    await writeFile(join(OUT, name), raw);
    console.log(`[webblox] fetched ${name}`);
    return entries;
  }
  if (![403, 404].includes(res.status)) throw new Error(`${name}: HTTP ${res.status}`);
  console.log(`[webblox] ${name} unavailable; checking legacy JSON index`);
  const legacy = "WebClient.metadata.json";
  await download(`${base}/${legacy}`, join(OUT, legacy));
  const entries = JSON.parse(await readFile(join(OUT, legacy), "utf8"));
  if (!Array.isArray(entries) || !entries.length) throw new Error("Invalid legacy file list");
  return entries;
}

async function pool(items, worker) {
  let next = 0;
  let done = 0;
  const failures = [];
  const run = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await worker(item);
      } catch (err) {
        failures.push(err.message);
      }
      if (++done % 250 === 0 || done === items.length) console.log(`[webblox] ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, run));
  return failures;
}

async function main() {
  const pinned = process.argv[2];
  if (pinned !== undefined && !VERSION_RE.test(pinned)) {
    console.error(`[webblox] "${pinned}" is not a version-<16 hex> upload id`);
    process.exit(1);
  }
  const live = pinned ? null : await getJson(CLIENT_VERSION_URL);
  const upload = pinned ?? live.clientVersionUpload;
  if (!VERSION_RE.test(upload ?? "")) throw new Error(`unexpected client-version response: ${JSON.stringify(live)}`);
  const base = `${CDN}/${upload}-RobloxWebClient`;
  console.log(`[webblox] engine ${upload}${live ? ` (${live.version})` : " (pinned)"}`);
  console.log(`[webblox] from ${base}`);

  // A different version shares almost nothing byte-for-byte; start clean rather
  // than leave stale assets next to the new engine. The marker is written before
  // any download so an interrupted run can only ever resume the same version.
  let previous = null;
  try {
    previous = JSON.parse(await readFile(VERSION_FILE, "utf8")).clientVersionUpload;
  } catch {}
  if (previous !== upload) {
    if (previous) console.log(`[webblox] replacing ${previous}`);
    await rm(OUT, { recursive: true, force: true });
  }
  await mkdir(OUT, { recursive: true });
  const record = { clientVersionUpload: upload, version: live?.version ?? null, source: base, complete: false };
  await writeFile(VERSION_FILE, `${JSON.stringify(record, null, 2)}\n`);

  const metadata = await loadIndex(base);
  for (const name of CORE) {
    const fetched = await download(`${base}/${name}`, join(OUT, name));
    console.log(`[webblox] ${fetched ? "fetched" : "kept"} ${name}`);
  }
  for (const name of GZIP) {
    const path = join(OUT, name);
    if ((await sizeOnDisk(`${path}.gz`)) >= 0) continue;
    await pipeline(createReadStream(path), createGzip({ level: 9 }), createWriteStream(`${path}.gz.part`));
    await rename(`${path}.gz.part`, `${path}.gz`);
    console.log(`[webblox] gzipped ${name} (${((await sizeOnDisk(`${path}.gz`)) / 1e6).toFixed(1)} MB)`);
  }

  // Some releases omit the optional audio worklet. Download it if published.
  try {
    await download(`${base}/audio-processor-fast.js`, join(OUT, "audio-processor-fast.js"));
  } catch (err) {
    if (!/HTTP (403|404)$/.test(err.message)) throw err;
    console.warn(`[webblox] optional audio worklet unavailable: ${err.message}`);
  }
  const files = metadata.filter(entry => {
    // Paths are rooted at the engine base; refuse anything that would escape OUT.
    const ok = typeof entry?.path === "string" && entry.path.startsWith("/") &&
      !entry.path.includes("\\") && !entry.path.includes("\0") &&
      !entry.path.split("/").some((part, i) => i > 0 && (!part || part === "." || part === "..")) &&
      Number.isSafeInteger(entry.size) && entry.size >= 0;
    if (!ok) console.warn(`[webblox] skipping bad metadata entry ${JSON.stringify(entry)}`);
    return ok;
  });
  const total = files.reduce((sum, entry) => sum + entry.size, 0);
  console.log(`[webblox] ${files.length} content files, ${(total / 1e6).toFixed(1)} MB`);
  const failures = await pool(files, entry =>
    download(`${base}${encodeURI(entry.path)}`, join(OUT, entry.path), entry.size));
  if (failures.length) {
    for (const message of failures) console.error(`[webblox] failed ${message}`);
    process.exit(1);
  }

  // Same shape the player page reads: flags pinned to the engine they came from,
  // so a later Roblox flag push cannot break this build.
  const flags = await getJson(FLAGS_URL);
  const pinnedAt = new Date().toISOString();
  await writeFile(join(OUT, "PinnedFlags.json"),
    JSON.stringify({ engine: upload, pinnedAt, applicationSettings: flags.applicationSettings }));
  console.log(`[webblox] pinned ${Object.keys(flags.applicationSettings).length} flags`);

  await writeFile(VERSION_FILE, `${JSON.stringify({ ...record, complete: true, fetchedAt: pinnedAt }, null, 2)}\n`);
  console.log(`[webblox] done: ${OUT}`);
}

main().catch(err => {
  console.error(`[webblox] ${err.message}`);
  process.exit(1);
});

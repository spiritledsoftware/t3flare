#!/usr/bin/env node
// Unpacks `bundle.mjs` and the N-API `fuse.node` addon from `computerd`'s Node SEA ELF binary into
// `/opt/t3flare/computerd/` so `t3flare-supervise` can launch `computerd` directly on the image's own
// stripped Node runtime. Eliminates the duplicate 121 MB Node v22 SEA binary, base64 data-URL ESM loading,
// and per-boot `/tmp/computerd-sea-*/fuse.node` extraction (~110-150 ms faster cold boot + ~153 MB smaller image).
import * as fs from "node:fs";
import * as path from "node:path";

const binaryPath = process.argv[2] ?? "/usr/local/bin/computerd";
const outDir = process.argv[3] ?? "/opt/t3flare/computerd";

const fd = fs.openSync(binaryPath, "r");
const stat = fs.fstatSync(fd);

const readAt = (offset, length) => {
  const buf = Buffer.alloc(length);
  const got = fs.readSync(fd, buf, 0, length, offset);
  if (got !== length) throw new Error(`short read at ${offset}: expected ${length}, got ${got}`);
  return buf;
};

// Locate the ELF64 PT_NOTE segment holding NODE_SEA_BLOB dynamically (works across computerd rebuilds).
const ehdr = readAt(0, 64);
if (ehdr[0] !== 0x7f || ehdr[1] !== 0x45 || ehdr[2] !== 0x4c || ehdr[3] !== 0x46 || ehdr[4] !== 2) {
  throw new Error(`${binaryPath}: not a 64-bit ELF executable`);
}
const phoff = Number(ehdr.readBigUInt64LE(32));
const phentsize = ehdr.readUInt16LE(54);
const phnum = ehdr.readUInt16LE(56);

let seaBuf = null;
for (let i = 0; i < phnum; i++) {
  const ph = readAt(phoff + i * phentsize, 56);
  const pType = ph.readUInt32LE(0);
  if (pType !== 4 /* PT_NOTE */) continue;
  const pOffset = Number(ph.readBigUInt64LE(8));
  const pFilesz = Number(ph.readBigUInt64LE(32));
  if (pFilesz < 64 * 1024 || pOffset + pFilesz > stat.size) continue;
  const candidate = readAt(pOffset, pFilesz);
  if (candidate.includes("NODE_SEA_BLOB")) {
    seaBuf = candidate;
    break;
  }
}
fs.closeSync(fd);

if (seaBuf === null) {
  throw new Error(`${binaryPath}: no PT_NOTE segment containing NODE_SEA_BLOB found`);
}

const extractAsset = (name) => {
  const nameBuf = Buffer.from(name, "utf8");
  let pos = seaBuf.indexOf(nameBuf);
  while (pos !== -1) {
    if (pos >= 8 && Number(seaBuf.readBigUInt64LE(pos - 8)) === nameBuf.length) {
      const valOff = pos + nameBuf.length + 8;
      if (valOff <= seaBuf.length) {
        const valLen = Number(seaBuf.readBigUInt64LE(pos + nameBuf.length));
        if (valLen > 0 && valOff + valLen <= seaBuf.length) {
          return seaBuf.subarray(valOff, valOff + valLen);
        }
      }
    }
    pos = seaBuf.indexOf(nameBuf, pos + 1);
  }
  throw new Error(`${binaryPath}: SEA asset ${JSON.stringify(name)} not found`);
};

const fuseAddon = extractAsset("fuse.node");
if (
  fuseAddon.length < 10_000 ||
  fuseAddon[0] !== 0x7f ||
  fuseAddon[1] !== 0x45 ||
  fuseAddon[2] !== 0x4c ||
  fuseAddon[3] !== 0x46
) {
  throw new Error(`extracted fuse.node is not a valid ELF shared object (${fuseAddon.length} bytes)`);
}

const bundleSource = extractAsset("bundle.mjs").toString("utf8");
const fuseTargetPath = path.posix.join(outDir, "fuse.node");

const seaStubbed = bundleSource
  .replace(
    /__require\(["']node:sea["']\)/g,
    '({ isSea: () => false, getAsset: () => { throw new Error("unpacked computerd has no SEA"); } })',
  )
  .replace(
    /import\s+(\w+)\s+from\s+["']node:sea["'];?/g,
    'const $1 = { isSea: () => false, getAsset: () => { throw new Error("unpacked computerd has no SEA"); } };',
  )
  .replace(
    /import\s*\*\s*as\s+(\w+)\s+from\s+["']node:sea["'];?/g,
    'const $1 = { isSea: () => false, getAsset: () => { throw new Error("unpacked computerd has no SEA"); } };',
  );
if (seaStubbed === bundleSource) {
  throw new Error("bundle.mjs: expected node:sea reference was not found");
}

const patched = seaStubbed.replace(
  /function loadNative\(\)\s*\{[\s\S]*?process\.dlopen\(m,\s*addonPath\);/,
  () =>
    `function loadNative() { if (cached) return cached; const m = { exports: {} }; try { process.dlopen(m, ${JSON.stringify(fuseTargetPath)});`,
);
if (patched === seaStubbed) {
  throw new Error("bundle.mjs: expected loadNative()/process.dlopen(m, addonPath) block was not found");
}

// Node v26 overwrites /proc/<pid>/comm with "node-MainThread" at startup; setting process.title restores
// "computerd" so PROOF_SCRIPT, port discovery (ports.ts), and earlyoom's avoid regex keep recognizing it.
const setTitle = 'process.title = "computerd";\n';
let titled;
if (patched.startsWith("#!")) {
  const nl = patched.indexOf("\n");
  titled = nl === -1 ? `${patched}\n${setTitle}` : `${patched.slice(0, nl + 1)}${setTitle}${patched.slice(nl + 1)}`;
} else {
  titled = `${setTitle}${patched}`;
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "fuse.node"), fuseAddon, { mode: 0o755 });
fs.writeFileSync(path.join(outDir, "bundle.mjs"), titled, { mode: 0o644 });
console.log(
  `unpacked computerd: bundle.mjs (${titled.length} bytes), fuse.node (${fuseAddon.length} bytes) -> ${outDir}`,
);

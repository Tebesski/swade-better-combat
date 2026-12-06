import {createHash} from "node:crypto";
import {readdir, readFile, writeFile} from "node:fs/promises";
import {join, relative, resolve} from "node:path";
import {gunzipSync, gzipSync} from "node:zlib";

const root = resolve(process.argv[2] ?? ".");
const models = join(root, "assets", "models");
const index = {};
let originalBytes = 0;
let compressedBytes = 0;
const files = await readdir(models, {withFileTypes: true, recursive: true});
for (const file of files) {
  if (!file.isFile() || !/\.glb$/i.test(file.name)) continue;
  const path = join(file.parentPath, file.name);
  const bytes = await readFile(path);
  if (bytes.length < 128 * 1024 || bytes.readUInt32LE(0) !== 0x46546c67) continue;
  const compressed = gzipSync(bytes, {level: 9});
  if (bytes.length - compressed.length < 64 * 1024 || compressed.length > bytes.length * 0.9) continue;
  if (!gunzipSync(compressed).equals(bytes)) throw new Error(`Compression changed ${path}.`);
  const hash = createHash("sha256").update(bytes).digest("hex");
  await writeFile(`${path}.gz`, compressed);
  index[relative(root, path).replaceAll("\\", "/")] = {hash, bytes: bytes.length, transfer: compressed.length};
  originalBytes += bytes.length;
  compressedBytes += compressed.length;
}
const ordered = Object.fromEntries(Object.entries(index).sort(([a], [b]) => a.localeCompare(b)));
await writeFile(join(root, "cinematic-models.json"), `${JSON.stringify(ordered, null, 2)}\n`);
console.log(`${root}: ${Object.keys(index).length} models, ${originalBytes} → ${compressedBytes} bytes`);

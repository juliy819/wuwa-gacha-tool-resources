import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 增量包构建。
 *
 * 一次资源更新通常只新增 2 个角色、2 把专武的图标和立绘，整包 19MB 里绝大部分
 * 是上一版就有的内容。这里按文件内容对比上一版解包目录与本次构建结果，只把
 * 新增或变化的文件（外加始终变化的 catalog.json）打进增量包，客户端命中
 * `from` 指纹时只需下载这一份小包。
 *
 * 删除的文件不进增量包：客户端按新 catalog 读取资源，遗留文件不再被引用。
 */

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ASSET_DIRECTORIES = ['icons', 'portraits'];
const ASSET_NAME = /^\d+\.webp$/;
/** 增量包体积超过整包的这一比例就没有意义，直接不发布，让客户端走整包。 */
const MAX_SIZE_RATIO = 0.5;

const listAssets = async (root, directory) => {
  let entries;
  try {
    entries = await readdir(path.join(root, directory));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((name) => ASSET_NAME.test(name))
    .sort((left, right) => Number(left.slice(0, -5)) - Number(right.slice(0, -5)));
};

const hashAssets = async (root, directory, names) => {
  const hashes = new Map();
  for (const name of names) {
    hashes.set(name, sha256(await readFile(path.join(root, directory, name))));
  }
  return hashes;
};

export async function computeDelta(previousDir, currentDir) {
  const previousCatalog = await readFile(path.join(previousDir, 'catalog.json'));
  const currentCatalog = await readFile(path.join(currentDir, 'catalog.json'));
  const from = sha256(previousCatalog);
  const to = sha256(currentCatalog);
  if (from === to) throw new Error('catalog unchanged: an incremental package would be empty');

  const changed = [];
  const removed = [];
  let currentTotalBytes = 0;
  for (const directory of ASSET_DIRECTORIES) {
    const previousNames = await listAssets(previousDir, directory);
    const currentNames = await listAssets(currentDir, directory);
    const previousHashes = await hashAssets(previousDir, directory, previousNames);
    for (const name of currentNames) {
      const bytes = await readFile(path.join(currentDir, directory, name));
      currentTotalBytes += bytes.length;
      if (previousHashes.get(name) !== sha256(bytes)) changed.push({ directory, name, bytes });
    }
    const currentSet = new Set(currentNames);
    for (const name of previousNames) {
      if (!currentSet.has(name)) removed.push(`${directory}/${name}`);
    }
  }
  return { from, to, changed, removed, currentTotalBytes, catalog: currentCatalog };
}

export async function writeDeltaArchive(delta, outputFile) {
  const staging = path.join(path.dirname(path.resolve(outputFile)), '.delta-staging');
  await rm(staging, { recursive: true, force: true });
  const payloadRoot = path.join(staging, 'resource-pack');
  await mkdir(payloadRoot, { recursive: true });
  for (const directory of ASSET_DIRECTORIES) {
    await mkdir(path.join(payloadRoot, directory), { recursive: true });
  }
  for (const entry of delta.changed) {
    await writeFile(path.join(payloadRoot, entry.directory, entry.name), entry.bytes);
  }
  await writeFile(path.join(payloadRoot, 'catalog.json'), delta.catalog);

  await rm(outputFile, { force: true });
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${payloadRoot}' -DestinationPath '${path.resolve(outputFile)}' -Force`,
      ]);
    } else {
      execFileSync('zip', ['-qr', path.resolve(outputFile), 'resource-pack'], { cwd: staging });
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return (await stat(outputFile)).size;
}

async function main() {
  const [previousDir, currentDir, outputFile] = process.argv.slice(2);
  if (!previousDir || !currentDir || !outputFile) {
    throw new Error('usage: node scripts/build-delta.mjs <previous-pack-dir> <current-pack-dir> <output.zip>');
  }
  const delta = await computeDelta(previousDir, currentDir);
  const payloadBytes = delta.changed.reduce((total, entry) => total + entry.bytes.length, 0);
  // 先按未压缩体积判断，避免"增量"比整包还大时还要白压一次。
  if (payloadBytes > delta.currentTotalBytes * MAX_SIZE_RATIO) {
    console.log(JSON.stringify({
      built: false,
      reason: 'changed assets exceed the incremental size budget',
      fromCatalogSha256: delta.from,
      toCatalogSha256: delta.to,
      changedAssets: delta.changed.length,
      payloadBytes,
      currentTotalBytes: delta.currentTotalBytes,
    }, null, 2));
    return;
  }
  const bytes = await writeDeltaArchive(delta, outputFile);
  console.log(JSON.stringify({
    built: true,
    fromCatalogSha256: delta.from,
    toCatalogSha256: delta.to,
    changedAssets: delta.changed.length,
    changed: delta.changed.map((entry) => `${entry.directory}/${entry.name}`),
    removedAssets: delta.removed.length,
    payloadBytes,
    archiveBytes: bytes,
    archive: outputFile,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main();
}

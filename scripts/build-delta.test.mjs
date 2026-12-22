import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { computeDelta } from './build-delta.mjs';

const webp = (marker) => Buffer.concat([Buffer.from('RIFFxxxxWEBP'), Buffer.from([marker])]);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function pack(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'resource-pack-'));
  for (const [relative, bytes] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  return root;
}

const catalogBytes = (version) => Buffer.from(JSON.stringify({ version }));

test('only changed and new assets enter the incremental package', async () => {
  const previous = await pack({
    'catalog.json': catalogBytes('1'),
    'icons/1104.webp': webp(1),
    'icons/1203.webp': webp(2),
    'portraits/1104.webp': webp(3),
  });
  const current = await pack({
    'catalog.json': catalogBytes('2'),
    'icons/1104.webp': webp(1),
    'icons/1203.webp': webp(9),
    'icons/1301.webp': webp(4),
    'portraits/1104.webp': webp(3),
    'portraits/1301.webp': webp(5),
  });

  const delta = await computeDelta(previous, current);

  assert.equal(delta.from, sha256(catalogBytes('1')));
  assert.equal(delta.to, sha256(catalogBytes('2')));
  assert.deepEqual(
    delta.changed.map((entry) => `${entry.directory}/${entry.name}`),
    ['icons/1203.webp', 'icons/1301.webp', 'portraits/1301.webp'],
  );
  assert.deepEqual(delta.removed, []);
  assert.equal(delta.currentTotalBytes, webp(1).length * 3 + webp(4).length + webp(5).length);

  await rm(previous, { recursive: true, force: true });
  await rm(current, { recursive: true, force: true });
});

test('removed assets are reported but never shipped', async () => {
  const previous = await pack({
    'catalog.json': catalogBytes('1'),
    'icons/1104.webp': webp(1),
    'icons/9999.webp': webp(2),
  });
  const current = await pack({
    'catalog.json': catalogBytes('2'),
    'icons/1104.webp': webp(1),
  });

  const delta = await computeDelta(previous, current);

  assert.deepEqual(delta.changed, []);
  assert.deepEqual(delta.removed, ['icons/9999.webp']);

  await rm(previous, { recursive: true, force: true });
  await rm(current, { recursive: true, force: true });
});

test('unchanged catalogs are rejected instead of producing an empty delta', async () => {
  const previous = await pack({ 'catalog.json': catalogBytes('1'), 'icons/1104.webp': webp(1) });
  const current = await pack({ 'catalog.json': catalogBytes('1'), 'icons/1104.webp': webp(1) });

  await assert.rejects(() => computeDelta(previous, current), /catalog unchanged/);

  await rm(previous, { recursive: true, force: true });
  await rm(current, { recursive: true, force: true });
});

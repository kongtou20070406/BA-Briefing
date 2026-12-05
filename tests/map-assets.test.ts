import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { Color, DataTexture, InstancedMesh, Matrix4, ShaderMaterial, Vector3 } from "three";
import { expect, test } from "vitest";

import { coverMap, type RawCoverGrid } from "../src/replay/cover";
import { extractBareEarthGrid, extractBuildingGroundRecords, type MapEntry, type MapInfo } from "../src/replay/maps";
import { computeReliefTransform, heightfieldTerrain, loadBuildingTemplates } from "../src/replay/terrain";
import { roadGeometry } from "../src/replay/roads";
import { lightUniforms } from "../src/replay/materials";
import { briefingTheme } from "../src/replay/theme";

const maps = new URL("../public/maps/", import.meta.url);
const read = (file: string) => readFile(new URL(file, maps));

test("each playable map resolves its buildings and the cover grid spans its actual bounds", async () => {
  const entries: MapEntry[] = JSON.parse((await read("index.json")).toString());
  for (const { slug, buildings } of entries) {
    const info: MapInfo = JSON.parse((await read(slug + "/map.json")).toString());
    const { size, sceneToPixel: [a, b, c, d] } = JSON.parse((await read(slug + "/terrain-classes.json")).toString());
    const { xmin, xmax, zmin, zmax } = info.bounds;
    expect([xmin * a + b, zmin * c + d], slug).toEqual([0, 0]);
    expect([xmax * a + b, zmax * c + d], slug).toEqual(size);
    expect(buildings, slug).toBe(true);
    const glb = await read(slug + "/" + (info.terrain ?? info.buildings));
    expect(glb.toString("ascii", 0, 4), slug).toBe("glTF");
    if (!info.buildings) continue;
    const templates = await loadBuildingTemplates(Uint8Array.from(glb).buffer);
    expect(templates.some(t => t.enterable), slug).toBe(true);
    for (const t of templates.filter(t => t.enterable)) {
      t.geometry.computeBoundingBox();
      const box = t.geometry.boundingBox!;
      expect(box.max.x > box.min.x && box.max.y > box.min.y && box.max.z > box.min.z, slug).toBe(true);
    }
  }
});

test("a single three-metre road cell survives at native texture resolution", () => {
  const cover = coverMap(Uint8Array.of(1, 6, 2, 3, 4, 8), 3, 2, [1 / 3, 0, 1 / 3, 2]);
  const { width, height, data } = cover.texture.image;
  expect([width, height]).toEqual([3, 2]);
  expect(Array.from(data!)).toEqual([0, 0x0f00, 0xf000, 0x000f, 0x00f0, 0x0f00]);
  expect(cover.classAt(4.5, -4.5)).toBe(6);
  expect(cover.raw?.width).toBe(3);
  expect(cover.raw?.pixels[1]).toBe(6);
  cover.dispose();
});

test("all road meshes are indexed triangles inside the map and drape over the supplied surface", async () => {
  const entries: MapEntry[] = JSON.parse((await read("index.json")).toString());
  for (const { slug } of entries) {
    const info: MapInfo = JSON.parse((await read(slug + "/map.json")).toString());
    expect(info.roads, slug).toBeTruthy();
    const geo = await roadGeometry(Uint8Array.from(await read(slug + "/" + info.roads)).buffer, info.bounds, () => 80);
    const vertices = geo.getAttribute("position");
    const bounds = info.bounds;
    geo.computeBoundingBox();
    expect(geo.boundingBox!.min.y, slug).toBe(80);
    expect(geo.boundingBox!.max.y, slug).toBe(80);
    expect(geo.boundingBox!.min.x, slug).toBeGreaterThanOrEqual(bounds.xmin);
    expect(geo.boundingBox!.max.z, slug).toBeLessThanOrEqual(bounds.zmax);
    expect(geo.index!.array.every(i => i < vertices.count), slug).toBe(true);
    geo.dispose();
  }
});

test("destruction darkens only the recorded instance and keeps it available for later garrisons", async () => {
  const bytes = await read("central-village/buildings.glb");
  const terrain = heightfieldTerrain(lightUniforms(briefingTheme), briefingTheme, {
    bounds: { xmin: 0, xmax: 9000, zmin: -9000, zmax: 0 }, segments: 2, heightAt: () => 100,
    map: new DataTexture(), templates: await loadBuildingTemplates(Uint8Array.from(bytes).buffer),
  });
  const batches = terrain.root.children.filter((obj): obj is InstancedMesh => obj instanceof InstancedMesh);
  const id = -620688562, time = 245.04;
  terrain.setBuildingDestructions([[time + 10, id], [time, id]]);
  const recorded = batches.flatMap(batch => Array.from(batch.geometry.getAttribute("destroyedAt").array)
    .flatMap((at, index) => Number.isFinite(at) ? [{ at, batch, index }] : []));
  expect(recorded).toHaveLength(1);
  const [{ at, batch, index }] = recorded;
  expect(at).toBe(Math.fround(time));
  const [intact, destroyed] = batch.material as ShaderMaterial[];
  expect(intact.transparent).toBe(false);
  expect(destroyed.transparent).toBe(true);
  expect(destroyed.uniforms.uReplayTime).toBe(intact.uniforms.uReplayTime);
  const placement = new Matrix4();
  batch.getMatrixAt(index, placement);
  const center = batch.geometry.boundingBox!.getCenter(new Vector3()).applyMatrix4(placement);
  const buildingHere = () => terrain.buildingAt(center.x, center.y, center.z);
  const building = buildingHere();
  expect(building).toBeGreaterThanOrEqual(0);

  for (const t of [time - 1, time, time + 20, time - 1]) {
    terrain.sampleBuildings(t);
    expect(intact.uniforms.uReplayTime.value).toBe(t);
    const current = new Matrix4();
    batch.getMatrixAt(index, current);
    expect(current.equals(placement)).toBe(true);
    expect(buildingHere()).toBe(building);
  }
  terrain.sampleBuildings(time + 20);
  terrain.setGarrisons(new Map([[building, new Color(0x3388ff)]]));
  expect(batch.geometry.getAttribute("garrison").getW(index)).toBe(1);
  terrain.setGarrisons(new Map());
  expect(batch.geometry.getAttribute("garrison").getW(index)).toBe(0);
  expect(batch.geometry.getAttribute("destroyedAt").getX(index)).toBe(at);

  terrain.setBuildingDestructions([]);
  expect(batch.geometry.getAttribute("destroyedAt").getX(index)).toBe(Infinity);
  terrain.dispose();
});

test("off-map buildings are culled outside playable bounds and relief exaggeration keeps raw garrison/LOS heights consistent", async () => {
  const info: MapInfo = JSON.parse((await read("airport/map.json")).toString());
  const bytes = await read("airport/buildings.glb");
  const templates = await loadBuildingTemplates(Uint8Array.from(bytes).buffer);
  const rawTotal = templates.reduce((sum, t) => sum + t.matrices.length, 0);
  const terrain = heightfieldTerrain(lightUniforms(briefingTheme), briefingTheme, {
    bounds: info.bounds,
    segments: 8,
    heightAt: (x, z) => 100 + Math.sin(x * 0.001) * 18 + Math.cos(z * 0.001) * 18,
    map: new DataTexture(),
    templates,
  });
  // Airport 含大量边界外远景房区（~34%），必须全部剔除；默认严格保持真实 1.0× 游戏原生高程
  expect(terrain.buildings).toBeLessThan(rawTotal);
  expect(terrain.reliefScale).toBe(1);
  // 手动拉高起伏倍率（如 2.0×）时平滑放大并保持原始驻守高度与空中 liftY 一致
  terrain.setReliefMultiplier?.(2.0);
  expect(terrain.reliefScale).toBeCloseTo(2.0, 5);
  for (let i = 0; i < terrain.buildings; i++) {
    const f = terrain.building(i)!;
    expect(f.x).toBeGreaterThanOrEqual(info.bounds.xmin);
    expect(f.x).toBeLessThanOrEqual(info.bounds.xmax);
    expect(f.z).toBeGreaterThanOrEqual(info.bounds.zmin);
    expect(f.z).toBeLessThanOrEqual(info.bounds.zmax);
    // 原始游戏高度仍可准确命中驻守判定
    const rawMidY = (f.rawBase! + f.rawTop!) / 2;
    expect(terrain.buildingAt(f.x, rawMidY, f.z)).toBeGreaterThanOrEqual(0);
  }
  // 空中抬升 liftY 严格保持离地高度不变
  const x = (info.bounds.xmin + info.bounds.xmax) / 2;
  const z = (info.bounds.zmin + info.bounds.zmax) / 2;
  const rawG = terrain.rawHeight(x, z);
  const visG = terrain.height(x, z);
  expect(terrain.liftY(x, rawG + 50, z) - visG).toBeCloseTo(50, 4);
  terrain.setReliefMultiplier?.(1.0);
  expect(terrain.reliefScale).toBe(1);
  expect(terrain.height(x, z)).toBeCloseTo(rawG, 4);
  terrain.dispose();
});

function decodeGrayscalePng(buf: Buffer): { pixels: Uint8Array; width: number; height: number } {
  let pos = 8, width = 0, height = 0;
  const idats: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); }
    else if (type === "IDAT") idats.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const out = new Uint8Array(width * height);
  const stride = width + 1;
  for (let y = 0; y < height; y++) {
    const f = raw[y * stride];
    const rowOff = y * stride + 1, dstOff = y * width;
    for (let x = 0; x < width; x++) {
      const a = x > 0 ? out[dstOff + x - 1] : 0;
      const b = y > 0 ? out[dstOff - width + x] : 0;
      const c = x > 0 && y > 0 ? out[dstOff - width + x - 1] : 0;
      let v = raw[rowOff + x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      out[dstOff + x] = v;
    }
  }
  return { pixels: out, width, height };
}

test("Baltiisk bare-earth DTM strips multi-cell building/crane roof domes while preserving real coastal hills and land-only relief scale", async () => {
  const info: MapInfo = JSON.parse((await read("baltiisk/map.json")).toString());
  const tc: { sceneToPixel: [number, number, number, number] } = JSON.parse((await read("baltiisk/terrain-classes.json")).toString());
  const png = decodeGrayscalePng(await read("baltiisk/terrain-classes.png"));
  const rawCover: RawCoverGrid = { ...png, sceneToPixel: tc.sceneToPixel };
  const hBuf = await read("baltiisk/terrain-heights.bin");
  const grid = new Int16Array(hBuf.buffer, hBuf.byteOffset, hBuf.byteLength / 2);
  const templates = await loadBuildingTemplates(Uint8Array.from(await read("baltiisk/buildings.glb")).buffer);
  const records = extractBuildingGroundRecords(templates);

  const { heights: dtm, seaMask } = extractBareEarthGrid(info.heights, grid, rawCover, records);
  const { cols, rows, step, origin: [ox, oz], scale } = info.heights;
  const rawAt = (x: number, z: number) => {
    const c = Math.max(0, Math.min(cols - 1, Math.round((x - ox) / step)));
    const r = Math.max(0, Math.min(rows - 1, Math.round((z - oz) / step)));
    return grid[r * cols + c] * scale;
  };
  const dtmAt = (x: number, z: number) => {
    const c = Math.max(0, Math.min(cols - 1, Math.round((x - ox) / step)));
    const r = Math.max(0, Math.min(rows - 1, Math.round((z - oz) / step)));
    return dtm[r * cols + c];
  };

  // 1. 高达 149.9m 的港口吊车/城市屋顶被彻底剥离，陆地最高点恢复为真实的 127.0m 海岸高地
  let rawMax = -Infinity, dtmLandMax = -Infinity;
  for (let i = 0; i < dtm.length; i++) {
    const rv = grid[i] * scale;
    if (rv > rawMax) rawMax = rv;
    if (!seaMask[i] && dtm[i] > dtmLandMax) dtmLandMax = dtm[i];
  }
  expect(rawMax).toBeGreaterThan(148);
  expect(dtmLandMax).toBeLessThanOrEqual(127.5);
  expect(dtmLandMax).toBeGreaterThanOrEqual(126.5);

  // 2. 市中心平坦目标区（Alpha / Echo / Hotel）的成片屋顶隆起被压平到 100.0m 裸地，港口码头 z=-3600 不受海面拉低
  const objRange = (name: string) => {
    const obj = info.objectives.find(o => o.name === name)!;
    const xs = obj.outline.map(p => p[0]), zs = obj.outline.map(p => p[1]);
    const c0 = Math.max(0, Math.floor((Math.min(...xs) - ox) / step));
    const c1 = Math.min(cols - 1, Math.ceil((Math.max(...xs) - ox) / step));
    const r0 = Math.max(0, Math.floor((Math.min(...zs) - oz) / step));
    const r1 = Math.min(rows - 1, Math.ceil((Math.max(...zs) - oz) / step));
    let rawHi = -Infinity, dtmHi = -Infinity;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        rawHi = Math.max(rawHi, grid[r * cols + c] * scale);
        dtmHi = Math.max(dtmHi, dtm[r * cols + c]);
      }
    }
    return { rawHi, dtmHi };
  };
  for (const flatObj of ["Alpha", "Charlie", "Echo", "Hotel"]) {
    const { rawHi, dtmHi } = objRange(flatObj);
    expect(rawHi, flatObj).toBeGreaterThan(109);
    expect(dtmHi, flatObj).toBeLessThanOrEqual(100.5);
  }
  // 港口码头（原 131.1m 吊车/屋顶）压平到 ~99.8m 且不被两侧 98.0m 航道拉低
  expect(rawAt(4590, -3600)).toBeGreaterThan(125);
  expect(dtmAt(4590, -3600)).toBeGreaterThan(99.3);
  expect(dtmAt(4590, -3600)).toBeLessThanOrEqual(100.2);

  // 3. Delta 东侧真实的 118.0m 林地海岸沙丘与 Echo 南侧 118.0m 丘陵 100% 原样保留
  expect(dtmAt(5730, -4260)).toBeCloseTo(rawAt(5730, -4260), 4);
  expect(dtmAt(5730, -4260)).toBeGreaterThanOrEqual(117.5);
  expect(dtmAt(5550, -5910)).toBeCloseTo(118.0, 3);

  // 4. 全部边界内可进陆地建筑处 DTM 紧贴 pivotY（零屋顶残余）
  let maxBldgErr = 0;
  for (const bl of records) {
    if (!bl.enterable || bl.pivotY - bl.rawBase > 5 || bl.rawTop - bl.pivotY < 1.5) continue;
    if (bl.cx < info.bounds.xmin || bl.cx > info.bounds.xmax || bl.cz < info.bounds.zmin || bl.cz > info.bounds.zmax) continue;
    maxBldgErr = Math.max(maxBldgErr, Math.abs(dtmAt(bl.cx, bl.cz) - bl.pivotY));
  }
  expect(maxBldgErr).toBeLessThan(1.5);

  // 5. 陆地分位起伏计算剔除 69.5% 海面后，p95 恢复为真实陆地 109.0m（不再被海面压到 ~102.9m）并显著拉开高程明暗区间
  const reliefAll = computeReliefTransform(dtm, 1.0);
  const reliefLand = computeReliefTransform(dtm, 1.0, seaMask);
  expect(reliefAll.p95).toBeLessThan(104);
  expect(reliefLand.p95).toBeGreaterThanOrEqual(108.5);
  expect(reliefLand.shadeMax - reliefLand.shadeMin).toBeGreaterThan((reliefAll.shadeMax - reliefAll.shadeMin) * 1.4);

  // 6. 无 cover/buildings 时仍退化至孤立尖峰去除
  const fallback = extractBareEarthGrid(info.heights, grid);
  expect(fallback.heights.length).toBe(grid.length);
  for (const t of templates) t.geometry.dispose();
});

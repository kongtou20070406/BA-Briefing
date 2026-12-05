// 地表分类：游戏为每张地图烘焙的地物类别图（地图导出工具的 terrain-classes.png）。
// 单位进入林地时变得更透明；地形着色器用同一份分类画出林冠、道路、水面和建成区。

import { DataTexture, LinearFilter, LinearMipmapLinearFilter, RGBAFormat, UnsignedShort4444Type } from "three";

/** 分类图里的类别编号（游戏烘焙值 × 30 取整）。 */
export const TerrainClass = { open: 1, forest: 2, built: 3, water: 4, road: 6, runway: 8 } as const;

export interface RawCoverGrid {
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly sceneToPixel: [number, number, number, number];
}

export interface CoverMap {
  /** 场景坐标 (x, z) 处的类别，地图外为 0。 */
  classAt(x: number, z: number): number;
  /** (x, z) 周围 3 × 3 像素（约 9 米见方）里林地的占比，0–1；用来让单位在林缘渐变而不是突变。 */
  forest(x: number, z: number): number;
  /** 原始 3m 分类像素网格与场景坐标映射，供裸地高程（DTM）提取与陆海分位过滤复用。 */
  readonly raw?: RawCoverGrid;
  /** RGBA 依次为林地、道路（含跑道）、水面、建成区的覆盖比例，线性过滤，边缘平滑。 */
  texture: DataTexture;
  /** 场景 x、z 到纹理坐标：u = x·a + b，v = z·c + d。 */
  uv: [number, number, number, number];
  dispose(): void;
}

/**
 * pixels：每像素一个类别编号，行优先，第 0 行为北边。
 * sceneToPixel：[a, b, c, d]，列 = x·a + b，行 = z·c + d（z 为场景坐标，即 −Unity Z）。
 */
export function coverMap(pixels: Uint8Array, width: number, height: number, sceneToPixel: [number, number, number, number], vectorRoads = false): CoverMap {
  const [a, b, c, d] = sceneToPixel;
  // 每个原生 3 米采样占一个 RGBA4 纹素；远处通过 mipmap 对分类覆盖率取平均。
  const channels = new Uint16Array(256);
  channels[TerrainClass.forest] = 0xf000;
  channels[TerrainClass.road] = vectorRoads ? 0 : 0x0f00;
  channels[TerrainClass.runway] = channels[TerrainClass.road];
  channels[TerrainClass.water] = 0x00f0;
  channels[TerrainClass.built] = 0x000f;
  const masks = new Uint16Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) masks[i] = channels[pixels[i]];
  const texture = new DataTexture(masks, width, height, RGBAFormat, UnsignedShort4444Type);
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return {
    classAt(x, z) {
      const col = Math.floor(x * a + b), row = Math.floor(z * c + d);
      return col < 0 || row < 0 || col >= width || row >= height ? 0 : pixels[row * width + col];
    },
    forest(x, z) {
      const col = Math.floor(x * a + b), row = Math.floor(z * c + d);
      let n = 0;
      for (let r = Math.max(0, row - 1); r <= Math.min(height - 1, row + 1); r++) {
        for (let k = Math.max(0, col - 1); k <= Math.min(width - 1, col + 1); k++) if (pixels[r * width + k] === TerrainClass.forest) n++;
      }
      return n / 9;
    },
    raw: { pixels, width, height, sceneToPixel },
    texture,
    uv: [a / width, b / width, c / height, d / height],
    dispose() { texture.dispose(); },
  };
}

/** 读取导出工具写出的 terrain-classes.png 与 terrain-classes.json。 */
export async function loadCoverMap(base: string, vectorRoads = false): Promise<CoverMap> {
  const [info, blob] = await Promise.all([
    fetch(base + "terrain-classes.json").then(r => { if (!r.ok) throw new Error(`terrain-classes.json ${r.status}`); return r.json(); }),
    fetch(base + "terrain-classes.png").then(r => { if (!r.ok) throw new Error(`terrain-classes.png ${r.status}`); return r.blob(); }),
  ]);
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i++) pixels[i] = rgba[i * 4];
  return coverMap(pixels, width, height, info.sceneToPixel, vectorRoads);
}

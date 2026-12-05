import { Color, Scene, ShaderMaterial, Texture } from "three";
import { describe, expect, it } from "vitest";

import { EffectLayer, NUCLEAR_SECONDS } from "../src/replay/effects";
import { buildingMaterial, lightUniforms, terrainMaterial, unitMaterials } from "../src/replay/materials";
import { briefingTheme, replayThemes, satelliteTheme, thermalTheme } from "../src/replay/theme";

const bounds = { xmin: 0, zmin: 0, xmax: 100, zmax: 100 };

describe("回放视觉主题", () => {
  it("按简报台、卫星地形、热成像的顺序提供主题", () => {
    expect(replayThemes.map(theme => theme.id)).toEqual(["briefing", "satellite", "thermal"]);
  });

  it("实例化材质并在三个主题之间更新已有 uniform", () => {
    const light = lightUniforms(satelliteTheme);
    const units = unitMaterials(light, satelliteTheme, true, 1, { value: 0 });
    const buildings = buildingMaterial(light, satelliteTheme);
    const terrain = terrainMaterial(light, satelliteTheme, new Texture(), bounds);
    const road = terrain.roadMaterial();
    for (const material of [units.depth, units.body, buildings.material, buildings.destroyed, terrain.material, road]) {
      expect(material).toBeInstanceOf(ShaderMaterial);
    }
    expect(buildings.destroyed.uniforms).toBe(buildings.material.uniforms);
    expect(road.uniforms).toBe(terrain.material.uniforms);
    expect(terrain.material.uniforms.uColorMix.value).toBe(0.78);
    expect(terrain.material.uniforms.uWaterSpec.value).toBe(0.32);

    const transitions = [
      { theme: briefingTheme, colorMix: 0, waterSpec: 0 },
      { theme: satelliteTheme, colorMix: 0.78, waterSpec: 0.32 },
      { theme: thermalTheme, colorMix: 0, waterSpec: 0 },
    ];
    for (const { theme, colorMix, waterSpec } of transitions) {
      units.setTheme(theme);
      buildings.setTheme(theme);
      terrain.setTheme(theme);
      expect(units.body.uniforms).toMatchObject({
        uFill: { value: theme.unit.fill },
        uRim: { value: theme.unit.rim },
        uScan: { value: theme.unit.scan },
        uCover: { value: theme.unit.cover },
        uCoverFlicker: { value: theme.unit.coverFlicker },
      });
      expect(buildings.material.uniforms).toMatchObject({
        uSide: { value: new Color(theme.buildings.side) },
        uRoof: { value: new Color(theme.buildings.roof) },
        uTint: { value: theme.garrison.tint },
      });
      expect(terrain.material.uniforms).toMatchObject({
        uBackground: { value: new Color(theme.background) },
        uForest: { value: new Color(theme.terrain.forest) },
        uRoad: { value: new Color(theme.terrain.road) },
        uWater: { value: new Color(theme.terrain.water) },
        uBuilt: { value: new Color(theme.terrain.built) },
        uColorMix: { value: colorMix },
        uWaterSpec: { value: waterSpec },
      });
    }
  });

  it("在 GLSL 中按投影方式计算视线并按建筑局部高度压暗墙脚", () => {
    const light = lightUniforms(briefingTheme);
    const { body } = unitMaterials(light, briefingTheme, true, 1, { value: 0 });
    const { material: terrain } = terrainMaterial(light, briefingTheme, new Texture(), bounds);
    const { material: building } = buildingMaterial(light, briefingTheme);
    for (const { vertexShader, fragmentShader } of [body, terrain]) {
      expect(vertexShader).toContain("varying vec3 vWorld;");
      expect(vertexShader).toContain("vWorld = world.xyz;");
      expect(vertexShader).toContain("varying float vOrtho;");
      expect(vertexShader).toContain("vOrtho = projectionMatrix[3][3];");
      expect(fragmentShader).toContain("varying vec3 vWorld;");
      expect(fragmentShader).toContain("varying float vOrtho;");
      expect(fragmentShader).toContain("vOrtho > 0.5 ? orthoCam : normalize(cameraPosition - vWorld)");
    }
    expect(building.vertexShader).toContain("varying float vLocalY;");
    expect(building.vertexShader).toContain("vLocalY = position.y;");
    expect(building.fragmentShader).toContain("varying float vLocalY;");
    expect(building.fragmentShader).toContain("color *= mix(0.74, 1.0, smoothstep(0.0, 5.0, vLocalY));");
  });

  it("核爆视觉在空闲帧零绘制开销，仅在引爆窗口期内激活冲击波与热球", () => {
    const scene = new Scene();
    const fx = new EffectLayer(scene, briefingTheme, 1, 32);
    fx.begin(1);
    fx.end();
    expect(fx.stats.nukes).toBe(0);

    fx.begin(1);
    fx.nuclear({ x: 6219, y: 100, z: -3158 }, 350, 0.8);
    fx.end();
    expect(fx.stats.nukes).toBe(1);

    fx.begin(1);
    fx.nuclear({ x: 6219, y: 100, z: -3158 }, 350, NUCLEAR_SECONDS + 0.1);
    fx.end();
    expect(fx.stats.nukes).toBe(0);
  });
});

# 来源与许可声明

BA-Briefing 的代码采用 MIT 许可（见 [LICENSE](LICENSE)）。下面列出的游戏素材和数据不在 MIT 许可范围内。

## 《Broken Arrow》游戏素材与数据

以下内容取自游戏《Broken Arrow》的文件，权利归原权利人所有，不属于本项目的 MIT 许可范围：

| 路径 | 内容 | 来源 |
|---|---|---|
| `src/replay/caption-icons.webp` | 击毁报幕中的单位剪影 | 游戏的单位缩略图，由 BAX 的图标目录拼成图集 |
| `public/maps/*/minimap.jpg` | 地图底图 | 游戏的小地图资源 |
| `public/maps/*/terrain-heights.bin`、`terrain-classes.png`、`terrain-classes.json` | 地形高度网格与地表分类 | 由游戏地形数据烘焙 |
| `public/maps/airbase/terrain.glb` | Airbase 的低多边形地形、建筑与地物 | 由游戏场景导出并简化 |
| `public/maps/*/roads.bin.gz` | 道路、桥面与机场铺装轮廓 | 游戏场景的路面几何与地表分类 |
| `public/maps/*/buildings.glb` | 房区建筑与大型地物的低多边形模板、位置、朝向与缩放 | 游戏预制体与场景实例表 |
| `public/maps/*/map.json` | 地图范围、目标区轮廓与开局布局 | 游戏的地图数据 |
| `src/import/tables.json` | 单位的类型、角色、兵种、载员与英文名；弹药的弹道、速度、杀伤半径与英文名 | BA-Units 整理的游戏数据表 |
| `src/import/variants.json` | 单位改型选项与改型名称 | BA-Units 整理的游戏数据表（Units、Modifications、Options） |
| `src/replay-soundbank/bank.json` | 战斗、点选、占领、履带与旋翼等 17 种回放音效的弹药/武器/底盘分类表 | 分类索引来自游戏弹药、武器和底盘预设 |
| `src/replay-soundbank/combat.ogg` | 17 种写实战场与界面实录音效库（无合成器振荡器或合成噪声层） | 全部由 CC0 1.0 / 公有领域（Public Domain / US Government）真实录制音频剪辑混音制成，逐项来源见下方「写实实录音效库逐项来源（17 项）」 |
| `src/replay/unit-label-assets/` | 单位标签底板、边框、血条、压制辉光、四项部件图标与单位剪影图集 | 《Broken Arrow》1.3.0 的 `prefabsgui` 资源包，按 `HUD/Labels/Label.prefab` 布局；剪影来自 BA-DeckEditor，按 BA-Units 的型号与改型选项匹配剪影 |
| `src/import/status-limits.json` | 血量上限、装甲选项对应血量、压制上限 | BA-Units 的 Units、UnitArmors、Armors、Options 数据表；压制等级阈值来自游戏的 Buff Config |

由地表分类导出的 SVG 沿用相同的游戏素材权利归属。

### 写实实录音效库逐项来源（`src/replay-soundbank/combat.ogg`，17 项，全部为 CC0 1.0 / 公有领域实录）

所有 17 条回放音效均由真实物理世界录制音频经剪辑、线性滤波、混音与淡入淡出/无缝循环拼接制成，不含任何合成器振荡器、程序化噪声突发、游戏合成音效包或 CC BY 限制素材：

| 音效键 (`bank.json`) | 用途 | 真实录制来源与文件名 / 标题 | 许可 |
|---|---|---|---|
| `select` | 界面点选 | Wikimedia Commons `File:Clickick switch.ogg`（实体机械开关） | Public Domain |
| `capture` | 目标区占领 | Wikimedia Commons `File:415061 gsb1039 clock-chime-tubebells-handbells-vibes.wav`（声学管钟/手铃） | CC0 1.0 |
| `rifle` | 步枪单发 | Free Firearm Sound Library `Prepared SFX/AR-15/D_24P.wav`（实弹靶场 AR-15） | CC0 1.0 |
| `machineGun` | 机枪连发 | Free Firearm Sound Library `Prepared SFX/AK-47/C_27P.wav`、`C_28P.wav`、`C_29P.wav`（实弹靶场 AK-47 三连发） | CC0 1.0 |
| `autocannon` | 机炮/重机枪 | Freesound `#160355` `Air Defense Artillery Avenger Training .50cal (tH4YBTw8vk8).flac`（`qubodup`，摘自美军训练公有领域影像） | CC0 1.0 / US Gov PD |
| `mainGun` | 坦克主炮 | Freesound `#189344` `Tanks Shooting.flac`（`qubodup`，美军靶场坦克实弹射击）；Wikimedia Commons `File:01 Salute Cannon Reveille.ogg`（US Army Salute Cannon） | CC0 1.0 / US Gov PD |
| `artillery` | 榴弹炮/重炮 | Freesound `#175430` `Excalibur Howitzer Shot` 与 `#182822` `Artillery Shots.flac`（`qubodup`，摘自美军 155mm 榴弹炮公有领域影像） | CC0 1.0 / US Gov PD |
| `mortar` | 迫击炮发射 | Freesound `#854478` `120mm Mortar Shell Shot 2`（M120 Soltam K6 120mm 迫击炮，Camp Atterbury 美军公有领域影像）与 `#187542` `M-327 Mortar Shots.flac`（`qubodup`） | CC0 1.0 / US Gov PD |
| `launch` | 导弹/火箭发射 | Freesound `#854476` `M142 HIMARS Rocket Launch 8`（`qubodup`，美军 Yakima 演习 M142 HIMARS 实弹发射公有领域影像） | CC0 1.0 / US Gov PD |
| `hit` | 装甲命中 | Freesound `#182263` `Foley bullet hit metal 02.wav`（`martian`，实录金属受击）；Freesound `#67617` `Metal Crash Collision`（`qubodup`，美军公有领域影像重金属撞击） | CC0 1.0 / US Gov PD |
| `ground` | 炮弹触地爆炸 | Wikimedia Commons `File:Explosion-LS100155.ogg`（`Fg2`）；Freesound `#530162` `Light explosion near in forest.flac`（`wyskoj`，野外真实 Tannerite 爆炸） | Public Domain / CC0 1.0 |
| `airburst` | 空中近炸 | Wikimedia Commons `File:Explosions-LS100150.ogg`（`Fg2`）；Free Firearm Sound Library `Prepared SFX/AR-15/D_24P.wav`（破片近炸瞬态） | Public Domain / CC0 1.0 |
| `destroy` | 单位击毁爆燃 | Freesound `#165808` `Explosion with debris - authentic. 4kg TNT`（`sidohzen`，柬埔寨 4kg TNT 排雷实爆 Sony HDR-CX160 实录）；Freesound `#67617` `Metal Crash Collision`（`qubodup`，美军公有领域重金属撞击）；Freesound `#587443` `Scrap metal dropping / crashing`（`SamsterBirdies`，Tascam DR-100mkIII 废钢碎裂实录）；Wikimedia Commons `File:Explosions-LS100152.ogg`（`Fg2`，低频冲击波） | CC0 1.0 / Public Domain |
| `bomb` | 航空重弹 | Freesound `#530163` `Heavy explosion in forest debris tree falling.flac`（`wyskoj`，重型 Tannerite 实爆）；Wikimedia Commons `File:Explosions-LS100152.ogg`（`Fg2`）；Freesound `#240664` `MS_Thunderclap Davos Laret.wav`（`Thomas Bruderer`，瑞士达沃斯 Zoom H2n 户外雷暴实录） | CC0 1.0 / Public Domain |
| `nuclear` | 战术核爆 | Freesound `#165808` `Explosion with debris - authentic. 4kg TNT`（`sidohzen`，首波超压冲击）；Wikimedia Commons `File:Explosions-LS100152.ogg` 与 `File:Explosion-LS100155.ogg`（`Fg2`）；Freesound `#240664` `MS_Thunderclap Davos Laret.wav`（`Thomas Bruderer`，长尾大气雷鸣滚响） | CC0 1.0 / Public Domain |
| `tracks` | 履带装甲行进循环 | Freesound `#675211` `S23-32 Army tank starts drives.wav`（`craigsmith`，USC Cinema 实录陆军坦克履带行驶磁带档案）与 `#187676` `Driving Tank Engine.flac`（`qubodup`，美军沙地坦克行驶公有领域影像），节拍对齐无缝循环 | CC0 1.0 / US Gov PD |
| `rotor` | 直升机旋翼循环 | Wikimedia Commons `File:Chinook helicopter flying over Greenwich in London.ogg`（真实支奴干直升机旋翼桨击声），节拍对齐无缝循环 | CC0 1.0 |

单位标签图集与状态上限表使用 `scripts/export-unit-labels.py` 生成。

地图资源由 BAX 的 `tools/replay-maps/`（`export_terrain.py`、`export_airbase.py`、`export_buildings.py`、`pack_maps.py`）生成，数据表由 BAX 的 `scripts/import-replay-tables.mjs`、`scripts/import-unit-variants.mjs` 生成，再用本仓库的 `scripts/sync-from-bax.mjs` 复制过来。

## BAX

`src/replay/`（`unit-class.ts` 除外）复制自 BAX 的回放渲染器。`src/import/` 是 BAX 的 `crates/bax-engine/src/replay_scene.rs` 与 `variants.rs` 的 TypeScript 移植。BAX 采用 MIT 许可，版权声明为 `Copyright (c) 2026 BAX contributors`，许可条款与本项目的 LICENSE 相同。

## BriefingAtlas-Replay 设计预览

回放渲染器的几处写法（轨迹截面、开火星芒与击毁圆环、目标区亮边）和回放格式 1 的记录解码，最早来自作者自己的回放设计稿 BriefingAtlas-Replay（未公开）。BAX 在移植时已改写，并在其 NOTICE.md 中登记。

## 第三方依赖

| 包 | 许可 |
|---|---|
| [three](https://github.com/mrdoob/three.js) | MIT |
| [fflate](https://github.com/101arrowz/fflate) | MIT |
| [Mediabunny 1.66.5（视频封装，含源码和许可）](https://www.npmjs.com/package/mediabunny/v/1.66.5) | MPL-2.0 |

开发依赖（TypeScript、Vite、Vitest 及其依赖）不随页面分发，许可见各包。

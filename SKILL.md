---
name: dxf-terrain
description: 把地形图或总平面布置图 DXF（等高线、高程点、高程注记、三角网）转换成可在浏览器中旋转查看的三维地形网页（Three.js + WebGL，单个 HTML 离线可开），支持自动逐实体识别等高线与高程点、排除建筑/道路/图框等非地形线、过滤异常离群点、输出 2D 核对图，并可叠加建筑体块或 glTF 模型。Use when the user has a topographic DXF / 地形图 / 总图 / 等高线图 / CASS 测绘图 and wants a 3D terrain view, 三维地形, 地形可视化, 网页三维, or wants to place buildings on terrain.
---

# DXF 地形图 → 浏览器三维地形

用户给一份地形图或总平面图 DXF（或 DWG），产出一个**单文件 HTML**：双击即可在浏览器打开（无需联网、无需服务器），内置 macOS 磨砂玻璃三维工作台，支持真实林地/高程/素模切换、高差夸张、地形透明、等高线、点击查坐标与高程、两点测距剖面、**多边形场平与土石方挖填估算（含一键挖填平衡）**、**小人第一视角漫游**、规划图层贴地叠加，并保留二次开发接口。

运行环境（**任选其一，均零第三方依赖，无需 pip / npm 安装**，支持 500 MB+ 大图流式读取）：
- **Python 3.8+**（`python3 scripts/dxf_terrain.py ...`，Windows 上用 `python`）
- **Node.js 18+**（`node scripts/dxf_terrain.mjs ...`，参数完全一致；没装 Python 的 Windows 电脑直接用它，且处理几百 MB 大图更快）

下文命令以 `python3 scripts/dxf_terrain.py` 为例；若本机没有 Python，把命令前缀替换为 `node scripts/dxf_terrain.mjs` 即可。路径均相对本 skill 目录（即本 SKILL.md 所在目录）。

## 工作流程

### 1. 确认输入

- 支持 **ASCII DXF**；若本机已安装 LibreDWG（`dwg2dxf`）或 `ODAFileConverter`，脚本会**直接接受 `.dwg`** 并自动在后台转成临时 DXF，无需手动转换。
- 若本机没有 DWG 转换工具且输入为 `.dwg` 或二进制 DXF：请用户在 CAD 中「另存为 → DXF（ASCII）」，或安装免费的 ODA File Converter / LibreDWG（macOS: `brew install libredwg`）。
- 用户的图纸可能很大（几十到几百 MB），不要把文件内容读进对话，一律用脚本处理。

### 2. 检查图层与自动识别结果（必做）

```bash
python3 scripts/dxf_terrain.py inspect "<用户文件>.dxf"
```

脚本会逐实体运行自动分类器（不依赖图层绝对规范），结合：
- 南方 CASS 编码（如 `201101`/`201102` 等高线、`202101` 高程点，自动排除 `204xxx` 陡坎、`21xxxx` 植被、`14xxxx` 房屋、`15xxxx` 道路等）
- 几何特征（恒定高程、顶点数、曲率平顺度，自动剔除直角矩形、短线段、斜线）
- 等高距规律（允许测绘投影缩放系数带来的微小漂移，如 `1.00019×`，从而把带高程的道路/管线与等高线区分开）

`inspect` 会列出每个图层的自动识别结果、被排除的非地形线数量、推测等高距和建议参数。常见测绘图层含义见 [references/cass-layers.md](references/cass-layers.md)。

### 3. 生成三维网页 + 2D 核对图

大多数总图可以直接用**自动模式**（无需手动指定等高线/高程点图层），强烈建议同时加上 `--preview` 生成 2D 核对图：

```bash
python3 scripts/dxf_terrain.py build "<用户文件>.dxf" -o "<输出>.html" \
    --preview "<输出>_check.png" \
    --building-layers "JMD" \
    --overlay-layers "红线,规划道路,场地边界" \
    --title "XX项目地形"
```

自动模式内置四项保障：
1. **逐实体识别**：即使建筑、道路、场地布置线也带 Z，或所有线混在同一图层，也会自动挑出等高线与高程点、排除干扰线。
2. **异常点过滤**：自动剔除跑飞到图外的平面离群实体、极端高程（如 `-29195`）和局部尖刺（可用 `--no-outlier-filter` 关闭）。
3. **毫米图自动识别**：若图纸按毫米绘制（如等高距 `1000` / `2000`），自动按 `0.001` 转为米（也可 `--unit-scale` 手动指定）。
4. **平面等高线补高程**：若等高线本身 `Z=0`、但线上有高程数字注记，会自动匹配注记并向邻近未标注等高线推算高程（也可 `--recover-flat-contours` 强制开启）。

仅当自动识别结果有遗漏或误选，或需要叠加规划图层时，再手动传以下参数：

| 参数 | 作用 |
|---|---|
| `--preview check.png` | 生成 2D 核对图（蓝=等高线，绿=高程点，橙=建筑，灰=已排除，红×=异常点） |
| `--overlay-layers` | 将总图红线、道路、场地布置等 2D/3D 图层自动投影贴地叠加（不同图层分色，页面可勾选开关） |
| `--building-layers` | 闭合多段线拉伸为**现状建筑**（浅灰半透明）；多边形内若有 "砼4""5层" 等注记按层数算高度 |
| `--planned-building-layers` | 闭合多段线拉伸为**规划建筑**（高亮蓝色，与现状建筑区分） |
| `--unit-scale` | 手动指定坐标/高程缩放系数（如毫米图 `0.001`），默认自动识别 |
| `--contour-layers` | 手动指定等高线图层（逗号分隔，支持 `*` 前缀） |
| `--point-layers` | 手动指定高程点图层（POINT / INSERT / 3DFACE） |
| `--text-layers` | 几何无 Z 时，把指定图层的数字注记当高程点（自动跳过 `±0.000`、`X=`、层数等） |
| `--exclude-layers` | 强制忽略某些图层 |
| `--exaggeration 3` | 初始高差夸张倍数（平坦场地建议 2~5，页面里也可调） |
| `--max-points 250000` | 采样点上限，自动对过密样条抽稀、对稀疏折线加密 |
| `--max-edge 50` | 仅从外边界向内剥离超过该边长的凹边界三角形（不会在地形内部挖洞），默认自动 |
| `--zmin` / `--zmax` | 限定有效高程范围（默认 `-500` ~ `9000`） |
| `--json terrain.json` | 同时导出地形数据 JSON，便于后续二次开发 |

### 4. 核对结果再交付

交付前检查：
- **看 2D 核对图**（`--preview` 输出的 PNG）：蓝色是否准确覆盖等高线、灰色是否排除了图框/建筑/道路、有无大块漏选或误选。
- **看终端摘要**：高程范围是否合理、平面范围是否与图幅相符、离群过滤数量是否正常。
- **若能打开浏览器**：打开生成的 HTML 看一眼三维形态，确认无尖刺、凹边界无大面积错填。
- 告诉用户：输出 HTML 路径、2D 核对图路径、识别到的等高线与高程点概况，以及页面内置功能（左键旋转/右键平移/滚轮缩放/双击飞过去、点击查坐标、右上角测距剖面与场平土石方估算、林地/高程/素模切换）。

## 叠加建筑与二次开发

生成的页面暴露 `window.terrainApp` API（真实测绘坐标会自动换算为场景坐标、自动贴合地面）：

```js
terrainApp.heightAt(X, Y)                                   // 任意测绘坐标的地面高程
terrainApp.addBuilding([x1,y1, x2,y2, ...], {world: true, height: 24, color: '#d9c7a7'})
terrainApp.addModel('model.glb', X, Y, {rotation: 30, scale: 1})  // glTF/GLB，需与 HTML 同目录并通过本地服务器打开
terrainApp.toScene(X, Y, Z)                                  // 测绘坐标 → three.js 坐标
```

在 HTML 末尾 `</body>` 前追加一个 `<script>` 调用上述 API 即可。坐标约定、数据格式、glTF 注意事项与更多示例见 [references/extending.md](references/extending.md)。

## 文件说明

- `scripts/dxf_terrain.py` — 主脚本（Python 3.8+ 纯标准库：`inspect` / `build`）
- `scripts/dxf_terrain.mjs` — 等价 Node.js 18+ 零依赖脚本（没装 Python 时自动替代，参数完全一致）
- `scripts/make_sample_dxf.py` — 生成 CASS 风格的示例 DXF，用于自测
- `assets/template.html`、`assets/viewer.bundle.js` — 查看器模板与预编译的 Three.js 查看器（已内联，离线可用）
- `viewer-src/` — 查看器源码（仅修改查看器时需要；`npm install && npm run build` 重新生成 bundle）
- `references/` — 图层约定、数据格式、扩展说明

## 已知限制

- 不直接读取 DWG 或二进制 DXF（需先转换）；块（INSERT）内部几何不展开，只取插入点与属性。
- 平面等高线补高程依赖线上有足够的高程数字注记；若完全没有注记则无法推算。
- OCS 只处理常见的法向 (0,0,±1)；投影/坐标系不做转换，按图中坐标原样使用（单位视为米）。

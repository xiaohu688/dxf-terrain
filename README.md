# dxf-terrain

一个智能体 Skill：把地形图或总平面图 DXF 变成浏览器里可旋转查看的三维地形（Three.js + WebGL），输出单个 HTML，双击离线打开；还能自动从混杂的总图中识别等高线与高程点、排除建筑/道路/图框干扰，并支持叠加建筑体块或 glTF 模型。

支持 Codex、Claude Code、WorkBuddy、Antigravity 等兼容 Agent Skills（`SKILL.md`）格式的智能体。

## 安装

把整个 `dxf-terrain` 文件夹放进所用智能体的 skills 目录，例如：

| 智能体 | 目录（以各自官方文档为准） |
|---|---|
| Codex | `~/.codex/skills/` 或 `~/.agents/skills/` |
| Claude Code | `~/.claude/skills/` |
| 其它 | 该智能体的 skills 目录 |

然后直接对智能体说：「把这个地形图 `xxx.dxf` 做成三维地形网页」。

只需要 **Python 3.8+ 或 Node.js 18+（任选其一）**，不用安装任何第三方库。`viewer-src/node_modules` 不用分发。

## 手动使用

```bash
# Python 版
python3 scripts/dxf_terrain.py inspect map.dxf
python3 scripts/dxf_terrain.py build map.dxf -o map_3d.html --preview check.png --building-layers JMD

# Node.js 版（没装 Python 的 Windows 电脑可直接用，参数完全一致）
node scripts/dxf_terrain.mjs inspect map.dxf
node scripts/dxf_terrain.mjs build map.dxf -o map_3d.html --preview check.png --building-layers JMD
```

自测：`python3 scripts/make_sample_dxf.py examples/sample_terrain.dxf` 生成示例图，然后 build。

## 核心能力

- **逐实体自动识别**：综合 CASS 编码、几何平顺度、直角剔除和等高距规律（容忍测绘投影微小缩放系数），总图直接丢进来即可挑出等高线与高程点。
- **DWG 自动转 DXF + 毫米图自动换算**：本机装有 `dwg2dxf` 或 `ODAFileConverter` 时可直接输入 `.dwg`；建筑院毫米总图自动缩放 `×0.001` 转为米。
- **无破洞凹边界建模 + 离群过滤**：仅从外边界向内剥离凹边界长三角形，保证地形内部 100% 封闭无破洞；自动剔除平面/高程异常点。
- **规划线贴地叠加（`--overlay-layers`）**：红线、道路、厂区布置等 2D 图层自动投影贴合三维山体，分色可开关。
- **2D 核对图（`--preview`）**：纯标准库生成 PNG，一眼核对识别结果（蓝=等高线、绿=高程点、橙=建筑、灰=已排除、红×=异常点）。
- **页面交互**：macOS 磨砂玻璃工作台（可折叠侧栏 + 胶囊图标工具栏 + 圆形罗盘）；默认**真实林地山体**（程序化树冠纹理 + 陡坡裸岩 + 天空穹顶 + 远景大气雾），一键切换高程/素模；**着色器实时抗锯齿等高线**；可选沙盘底座、高程图例色带、**地形透明度滑块**、**两点测距与高程剖面图**、**多边形场平与土石方估算**（自定义标高、挖/填坡比、一键挖填平衡、实时三维开挖回填与原地形对比）、**小人第一视角漫游**（点击或把橙色小人拖到地形上，W/A/S/D 走动、Shift 跑、空格跳、拖动看四周、M 键切全局、Esc 退出）、双击平滑飞过去、点击指北针回正北，并保留 `window.terrainApp` 扩展接口供二次开发。

## 许可与作者

- 作者：**腿哥**（[lulucan.com](https://lulucan.com)）
- 许可：MIT（查看器内置 three.js / MIT 与 delaunator / ISC）

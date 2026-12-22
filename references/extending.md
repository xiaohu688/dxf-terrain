# 扩展：叠加建筑、模型与自定义内容

## 坐标约定

- **测绘坐标 (X, Y, Z)**：DXF 原始坐标，X 向东、Y 向北、Z 为高程（米）。API 中带 `world` / 大写 `X, Y` 的参数都用它。
- **局部坐标**：测绘坐标减去 `data.meta.origin`（图形中心取整），避免 WebGL 单精度抖动。数据 JSON 中的点、等高线、建筑都存局部坐标。
- **three.js 场景坐标**：`scene.x = 局部x`，`scene.y = Z × 当前夸张倍数`，`scene.z = -局部y`。不要手算，用 `terrainApp.toScene(X, Y, Z)`。
- 地形挂在 `terrainRoot`（Y 方向被缩放），建筑/模型挂在 `buildingRoot`（只抬高位置、不拉伸）。调夸张倍数时 `addBuilding` / `addModel` 添加的对象会自动重新贴地；自己直接加到 scene 的对象需自行处理。

## API（`window.terrainApp`）

| 成员 | 说明 |
|---|---|
| `heightAt(X, Y)` | 测绘坐标处地面高程，超出地形返回 `null` |
| `addBuilding(pts, opts)` | 拉伸建筑。`pts` 为扁平数组 `[x1,y1,x2,y2,...]`；`opts.world=true` 表示测绘坐标（否则局部坐标）；`height`、`baseZ`（默认取轮廓下最低地面）、`color`、`name` |
| `addModel(url, X, Y, opts)` | 加载 glTF/GLB，返回 Promise。`rotation`(度，逆时针)、`scale`、`baseZ`。模型需为米制、Y 轴向上（glTF 标准） |
| `toScene(X, Y, Z?)` | 测绘坐标 → `THREE.Vector3`；省略 Z 则贴地 |
| `setExaggeration(v)` / `fitView()` | 设置夸张倍数 / 重置视角 |
| `THREE, scene, camera, renderer, controls, terrain, terrainRoot, buildingRoot, data, origin` | 原始对象，可做任意 three.js 扩展 |

## 示例：在 HTML 末尾追加

```html
<script>
  const app = window.terrainApp;
  // 一栋 24 m 高的办公楼（测绘坐标）
  app.addBuilding([500380, 3400250, 500420, 3400250, 500420, 3400280, 500380, 3400280],
                  { world: true, height: 24, color: '#cfd8e3', name: '办公楼' });
  // 标一个点
  const p = app.toScene(500300, 3400350);
  const pin = new app.THREE.Mesh(new app.THREE.ConeGeometry(3, 12, 16), new app.THREE.MeshBasicMaterial({ color: 0xff0000 }));
  pin.position.copy(p).add(new app.THREE.Vector3(0, 6, 0));
  pin.rotation.x = Math.PI;
  app.scene.add(pin);
</script>
```

## glTF 模型

浏览器禁止 `file://` 页面加载其它本地文件，`addModel` 需要：
- 用本地服务器打开：在 HTML 所在目录运行 `python3 -m http.server 8000`，访问 `http://localhost:8000/xxx.html`；或
- 把 GLB 转成 data URL（base64）直接写进 `addModel('data:model/gltf-binary;base64,...', X, Y)`，保持单文件离线。

SketchUp / Revit / Blender 模型可导出为 GLB；导出时单位设为米。

## 从 DXF 提取更多图层

在 `build` 时用 `--json terrain.json` 导出数据，再自行用 `scripts/dxf_terrain.py` 中的 `read_entities()` / `entity_geometry()` 读取其它图层（道路、红线、水系），转换为局部坐标后，用 three.js `Line` 添加，高度用 `heightAt` 贴地。

## 数据格式（`window.TERRAIN_DATA` / `--json`）

```jsonc
{
  "version": 1,
  "meta": { "name", "source", "units": "m",
            "origin": [ox, oy, 0], "bboxLocal": [minx, miny, maxx, maxy], "bboxWorld": [...],
            "zmin", "zmax", "contourInterval", "counts": {...} },
  "options": { "exaggeration": 1, "maxEdge": null },
  "points":   [x, y, z, x, y, z, ...],                 // 局部坐标，浏览器端做 Delaunay 三角网
  "contours": [{ "z": 125, "major": true, "pts": [x, y, x, y, ...] }],
  "buildings":[{ "pts": [x, y, ...], "height": 12 }]
}
```

## 修改查看器本身

源码在 `viewer-src/src/main.js`（Three.js + delaunator）。修改后：

```bash
cd viewer-src && npm install && npm run build   # 输出到 assets/viewer.bundle.js
```

然后重新运行 `build` 生成 HTML。

# 剧本台（script-stage）

面向 MiniMax-H3 Ref2VA 的本地创作工作台：从项目、剧集、班子与分镜，到提示词、白模预演、
关键帧出图、配音、视频生成与交付，一条链路都在同一个页面里完成。
前端 Vue 3 + TypeScript，后端是只用标准库的 Python 服务，数据以 JSON 和素材文件落在本地。

## 它管什么

- 项目库 → 剧集 → 工作台：主体、分镜、台词、画面描述
- 提示词：H3 六段式结构；画面描述按角色分块（位移承接上一拍，环境归场景）
- 白模预演：three.js 粗模，站位 / 朝向 / 动作 / 场景粗环境，支持 LLM 搭景与动作编排
- 关键帧出图、配音、音色设计：提交给 ModelHub
- 生成视频：提交给独立视频服务 h3svc，按段并行、一采 + 二采
- 交付：产物台账、取片、导出、留档

## 三个本地服务

| 服务 | 默认端口 | 作用 | 代码 |
|---|---|---|---|
| 剧本台 | 8787 | 页面 + REST 接口（单端口托管 `dist/`） | 本仓库 |
| ModelHub | 8790 | 生图 / 图片编辑 / 配音 / 文本生成 | `minimax-modelhub` |
| 视频服务 h3svc | 8190 | H3 分镜生成、取片、导出 | `minimax-h3-video-service` |

剧本台只做编排；媒体能力都在另外两个仓库里，可以分开部署，页面里按服务选择。

## 快速开始

环境：Node 18+；Python 3.12+（后端只用标准库，目标机实测 3.14）。

```bash
npm install
npm start                 # 按需构建 dist，然后单端口起 8787
npm start -- --no-build   # 只改了 Python 时跳过前端构建
npm start -- --port 9000  # 换端口
```

首次启动会生成初始账号：密码打印在控制台，同时写入 `~/.scriptstage/初始账号.txt`。
配置目录是 `~/.scriptstage`，数据目录默认 `~/scriptstage-data`。

可选依赖：

```bash
python -m pip install -r server/requirements.txt   # 只有「设定图拼接」需要 Pillow
```

试次卡的动图预览需要本机 ffmpeg；找不到时不影响其它功能，卡片退回静帧封面。

Windows 上双击 `启动剧本台.bat`；`start-all-services.bat` 会一次拉起三个服务
（另外两个默认取同级的 `..\video_service` / `..\modelhub`，可用 `VIDEO_SERVICE_DIR` /
`MODELHUB_DIR` 指向别处）。

## 开发

```bash
npm run dev        # Vite 5178，/api 代理到 8787（同源 cookie，避免素材 401）
npm run typecheck
npm test           # vitest；文件之间串行，因为共用同一个真后端
npm run build
```

后端测试（每个文件都能直接跑，不需要 pytest）：

```bash
python server/test_auth.py
# Git Bash 下依次跑全部
for f in server/test_*.py; do python "$f" || break; done
```

`server/test_*.py` 覆盖鉴权、素材库、片段、模型候选、后台队列、看板等；部分用例直连
`127.0.0.1:8787` 的真后端。

## 目录

```
src/
  views/        项目库 / 剧集 / 工作台 / 模板 / 运行台 / 登录
  domain/       剧本、主体、分镜、台词、画面四块的领域模型与校验
  stores/       Pinia：项目、剧集、模板、运行状态
  composables/  组合式逻辑（有效配置、AI 写入等）
  previs/       白模预演（three.js；核心移植自 kunpeng，见 LICENSE）
server/         后端 REST、鉴权、素材库、任务监视、传输
scripts/        serve.mjs、演示数据、端到端脚本、ComfyUI CDP 导出
说明.txt        H3 提示词写作规范
```

## 数据与配置

| 路径 / 变量 | 说明 |
|---|---|
| `~/.scriptstage/` | 配置与账号；`初始账号.txt` 首次启动时生成 |
| `~/scriptstage-data/` | 默认数据目录：项目、剧集、素材、留档 |
| `SCRIPTSTAGE_HOME` | 改配置目录 |
| `SCRIPTSTAGE_FFMPEG` | 指定 ffmpeg（ComfyUI 便携包自带的会被自动找到） |
| `--data-dir`（`npm start --` 后） | 一次性覆盖数据目录 |

## 提示词规范

`说明.txt` 是 H3 提示词的写作规范：分段原则（单段 ≤ 141 帧）、六段式字段与顺序、
全局主体编号、段尾切镜、连续性参数、JSON 字段处理和检查清单。改提示词模板或 AI 写入
逻辑前先读它。

## 许可

白模预演核心移植自 kunpeng，第三方声明见 `src/previs/LICENSE-kunpeng.md`。

# 配置全解（一份真实可用的配置）

这份文档记录**实际在跑的配置**，不是示意。路径都是示例，换成你自己的即可。

---

## 1. 目录长什么样

> **本插件不带 ASR 服务端。** 下面这棵树是"本机自建一个 OpenAI 兼容服务"时的**一种**参考布局
> （我们自己在用的那种），`server-sherpa.py` 和 `start-asr.cmd` 是**你自己写的服务**，
> 仓库里没有这两个文件 —— 服务端只要满足 §7 的契约就行，用现成的 OpenAI 兼容服务也可以（见 §7.1）。
> 契约的完整说明在 [`asr-contract.md`](./asr-contract.md)（尤其是"segments 的时间相对上传音频"和
> "音乐段幻觉句过滤"两条，写服务端前先看一遍）。

```
D:/asr/                          # 语音服务目录（任意位置，建议独立）
├─ .venv/                        # Python 虚拟环境（sherpa-onnx 装在这里）
├─ models-sherpa/
│  ├─ model.int8.onnx            # paraformer-zh-2024-03-09  217 MB
│  ├─ tokens.txt
│  ├─ silero_vad.onnx            # 断句 629 KB
│  └─ punct/
│     ├─ model.onnx              # ct-transformer 标点 281 MB
│     └─ tokens.json
├─ server-sherpa.py              # 服务本体（OpenAI 兼容 + /shutdown）★ 你自己写
└─ start-asr.cmd                 # 手动启动用（CRLF + 纯 ASCII）★ 你自己写
```

## 2. `~/.dsh/asr.json`（语音）

```json
{
  "baseUrl": "http://127.0.0.1:8000/v1/audio/transcriptions",
  "model": "paraformer-zh-2024-03-09",
  "language": "zh",
  "manage": {
    "start": ["D:/asr/.venv/Scripts/python.exe", "D:/asr/server-sherpa.py"],
    "idleMs": 5000,
    "waitMs": 60000
  }
}
```

| 字段 | 说明 |
|---|---|
| `baseUrl` | **完整转写端点**（含 `/audio/transcriptions`）。指到**本机**（`127.0.0.1` / `localhost` / `[::1]`）时**不需要 key** |
| `manage.start` | 数组最稳：`[解释器, 脚本]`。写成 `.py` 也会自动补解释器；写成 `.cmd` 能跑但会闪黑框 |
| `manage.idleMs` | 最后一次运行结束后多久请服务退出。sherpa 冷启动 5 秒 → 设 **5000** 就够 |
| `manage.waitMs` | 等它 ready 的上限。模型首次加载约 2 秒，60 秒很宽松 |
| `hotwords` | **不建议写在全局**，见 §4 |

## 3. `~/.dsh/video.json`（视频）

```json
{
  "cookies": "D:/cookies/bili-cookies.txt",
  "scanHeight": 360,
  "zoomHeight": 1080,
  "storyboard": { "auto": true, "cutFloor": 60 }
}
```

| 字段 | 说明 |
|---|---|
| `cookies` | 需要登录的视频才用（B 站 1080P+ / 会员 / 567）。普通视频留空即可 |
| `scanHeight` | 扫描用的低清版。360 足够判构图与切点，且下载快 |
| `zoomHeight` | `video_zoom` 回原流取的清晰度 |
| `storyboard.auto` | 关掉只影响"自动生成分镜"，显式调用工具照常 |
| `storyboard.cutFloor` | 切点灵敏度默认值（1–255）。不写 = 80。见下 |
| `sceneDetector` | `hsv`（默认）/ `shadow`。见 §3.2 —— **诊断开关，平时别开** |
| `liquidModel` | `shadow` 模式要用的模型 json 路径 |

### 3.1 `cutFloor`：切点灵敏度该设多少

它决定"多大的画面变化才算换了个镜头"。**没有一个值能同时适合所有素材**——

| 值 | 适合 | SHOT 27 段召回 | 刀数 |
|---|---|---|---|
| **80**（默认） | 纪录片 / 电影 / 网课：长镜头、剪辑稀疏 | 61% | 254 |
| **60** | 短视频 / 快剪：中位镜头 < 3 秒 | 71% | 288（+13%） |
| **40** | 极快剪，宁可多切不可漏切 | 74% | 348（+37%） |

代价是线性的：调低一档，刀数和图数就涨一截。反过来，用 60 去看纪录片会多出一堆没意义的图，
而且 BBC 11 集上 F1 反而掉 3.2 个点（那是长镜头素材，门槛 80 才是对的）。

优先级：**本次调用显式传的 `cutFloor` > `video.json` 里这一项 > 内置默认 80**。
设置页那一栏写的就是中间这层。

> 实测过"让算法自己判断该用哪档"（按分数分位数、按高分帧占比两种判据）——**都不成立**，
> 判定结果和真正的最优门槛没有相关性。所以这个决定交给调用方，而不是藏在算法里。

### 3.2 `sceneDetector`：让模型和线上判据并排跑，或者真的接管

```json
{
  "sceneDetector": "liquid",
  "liquidModel": "D:/models/model-bbc-fold1.json",
  "shadowStride": 1,
  "shadowLog": "D:/dsh/shadow-cuts.jsonl"
}
```

后两个可缺省（步长默认 1，日志默认 `cacheDir()/shadow-cuts.jsonl`）。

三档：

| 值 | 边界从哪来 | 用途 |
|---|---|---|
| `hsv`（默认） | 现有 HSV + 运动补偿判据 | 什么都没变 |
| `shadow` | **仍然 hsv**，模型那条只写日志 | 攒证据，回答"换过去会差多少" |
| `liquid` | **模型出**，hsv 只当对照与兜底 | 真切换 |

- **`shadow` 不改任何输出**：切点、图、清单都和 `hsv` 一模一样，只多一次解码 + 一行日志。
  想回滚就把 `sceneDetector` 删掉或改成 `hsv`，**不需要动代码**。
- **`liquid` 有兜底闸**（`shadow.js::liquidDecision`）：模型跑挂、0 刀、或刀数不到 hsv 的
  **40%**，就退回 `hsv` 并在清单里写 `sceneDetector.applied = "hsv"` + `note`（原因）。
  这道闸不是调出来的阈值，是"域不对"的吹哨 —— 模型只在有硬切的真人剪辑上验过，
  拿它切录屏/动效素材会几乎不出点（实测一支 29 分钟的解析片：hsv 213 刀、模型 4 刀）。
- `liquid` **不动**"把刀装进一屏"（`capToOneSheet`）与类型标签；它只换"怎么找刀"。
- 每处理完一段素材追加一行 JSONL：`cutsHsv` / `cutsLiquid` / `agreed` / `divergenceRate` /
  前 10 个 `onlyHsv` / `onlyLiquid` 时间（**窗口相对秒**，加 `window.from` 就是绝对时间）/ 耗时。
- 判据：分歧率 **3%~8% 正常**；**> 15%** 说明模型不认这类素材 —— 去翻 `onlyHsv` 的样本，
  看是不是"同一镜头里元素进场 / 字幕弹出 / 闪白"这类假切点。
- 模型路径写错、特征版本不符、解码失败：**导出照常完成**，日志里只有一行 `ok:false` + 原因。
- `shadowStride > 1` 是给长片省时间的：**只用来读分歧率**，不能用它出边界（`s_adj` 会被抬高、
  模型的阈值不再成立）。日志里会带 `note`。
- 代价：`shadow` 与 `liquid` 都要**多解一遍码**（≈ 扫描本身的耗时）。这是刻意的取舍 ——
  不碰 hsv 扫描那段代码，回滚才只需要改配置。

日志长这样（一行一条）：

```json
{"ts":"2026-11-20T11:41:15.716Z","video":"bbc_01.mp4","fps":25,"duration":2955.041,
 "window":{"from":300,"to":600},"frames":7501,"sampled":7501,"stride":1,
 "thetaHsv":80,"thetaLiquid":0.92,"model":"model-bbc-fold1.json",
 "cutsHsv":29,"cutsLiquid":31,"agreed":28,"divergent":4,"divergenceRate":0.067,
 "onlyHsv":[10.8],"onlyLiquid":[2.44,148.16,193.4],
 "onlyHsvTotal":1,"onlyLiquidTotal":3,"msFeature":2811,"msForward":117,"ok":true}
```

攒够几条之后别肉眼对时间戳，用汇总工具：

```bash
node bin/shadow-report.mjs                        # 默认读 cacheDir()/shadow-cuts.jsonl
node bin/shadow-report.mjs --log d:/logs/x.jsonl --montage d:/logs/montage
```

它会把 `ok:false`、两边都是 0 刀（录屏素材，看着"完全一致"其实没信息）、截断、降采样的行
标出来**且不计入**加权分歧率；`--montage` 抽 `onlyHsv` 点的前后帧对照图，
用来判断"分歧大是不是 hsv 的假切点"。

## 4. 热词：按片子传，别写全局

```js
video_storyboard({ input: "lecture.mp4", hotwords: "位错 滑移 柏氏矢量 晶界" })
```

全局 `hotwords` 只在"我天天看同一类片"时才值得写。**学科不对时它是负偏置**——
拿摄影词（像差 焦段）去识别材料学讲座，只会把词往错的方向拉。

## 5. 实测数字（16 核 / 16 GB，Windows）

| 项目 | 数值 |
|---|---|
| sherpa 模型加载 | **1.9 s** |
| 插件侧冷启动（含进程创建） | **4–5 s** |
| FunASR 冷启动（对比） | 30 s |
| 45 秒音频转写 | 2.1 s |
| 21 分钟录屏，整片 | **89 s**（扫描 82 / 转写被扫描完全吞掉 / 取帧 3.4 / 音频 2.7） |
| 90 秒片，9 格 | **12 s**（取帧并发 8 路：13.3 → 4.0 s） |
| 模型体积 | sherpa 500 MB（含标点）/ FunASR 2.1 GB |

## 6. 三种启动方式

```jsonc
// ① 数组：最明确，不闪窗
"start": ["D:/asr/.venv/Scripts/python.exe", "D:/asr/server-sherpa.py"]

// ② 直接写脚本：自动补解释器（按同目录 .venv 找）
"start": "D:/asr/server-sherpa.py"

// ③ 批处理：留给手动双击，插件用会闪一个控制台窗口
"start": "D:/asr/start-asr.cmd"
```

> 批处理必须 **CRLF 行尾 + 纯 ASCII**。LF 行尾的 `.cmd` 会被 `cmd.exe` 当成命令逐片段执行，
> 屏幕上会出现 `'wo' 不是内部或外部命令` 这种莫名其妙的报错（我们踩过）。

## 7. 服务端要满足的契约

```
GET  /health                    → 200（拿不到就读 /v1/models）
POST /v1/audio/transcriptions   → OpenAI 兼容，返回 verbose_json
                                 { text, segments:[{start,end,text}] }
POST /shutdown                  → 返回后退出（不支持也行，插件会退回杀进程）
```

`baseUrl` / `DSH_ASR_BASE_URL` 要填这里的**完整请求地址**（含 `/audio/transcriptions`），插件不会自动补路径。

### 7.1 服务端从哪来（三选一）

| 做法 | 适合 | 说明 |
|---|---|---|
| 现成的 OpenAI 兼容服务 | 大多数人 | 例如自建 funasr-server / speaches，或任何支持 `/v1/audio/transcriptions` 的服务。`baseUrl` 填**完整端点**（如 `http://127.0.0.1:8000/v1/audio/transcriptions`），**本机地址不需要 key** |
| 云端 API | 不想在本机跑模型 | 配 `DSH_ASR_KEY`；中文效果取决于模型 |
| 自己写（我们就是这种） | 要完全离线、要 VAD+标点自己控 | 按 §7 的契约 + [`asr-contract.md`](./asr-contract.md) 实现，约 300 行 |

写服务端时两个坑（都是社区反馈的真实错误）：

- **sherpa-onnx 2.x 改过标点 API**：`OfflinePunctuation.add_punct()` 在 2.0 起叫
  `add_punctuation()`。网上能搜到的 paraformer + ct-transformer 示例几乎全是 1.x 的，
  报错是 `AttributeError: 'OfflinePunctuation' object has no attribute 'add_punct'`。
- **标点失败不该影响出图**：标点只是可读性。服务端出错时应当**退回不带标点的文本并照常返回
  200**，而不是 500 —— 否则整条台词链会被一个装饰性环节带崩，清单上还会显示成 `asr-failed`，
  让人以为 ASR 坏了。

## 8. 排障对照

| 现象 | 多半是什么 | 怎么办 |
|---|---|---|
| `asr-failed · ECONNREFUSED` | 服务没起来 | 看 `manage.start` 是否写成了 `.py`（现已自动补解释器）、端口是否被占 |
| 转写空白但视频有说话 | 热词/模型不对，或确实没人说话 | 先看清单是 `no-key` / `asr-empty` / `asr-failed`：`no-key` = 没跑（配 key 或本机服务），`asr-empty` = 跑了但没听到话，`asr-failed` = 请求失败 |
| `HTTP Error 567` | B 站风控（常伴"要登录"） | 导出 cookies.txt，或直接喂本地文件 |
| 说有 1080p 却只给 480p | cookies 过期会**降低**可见清晰度 | 插件会自动改探匿名并提示你重导 |
| 清单写 `!! NEEDS LOGIN` | 站点把字幕藏在登录后面 | 给 cookies；给不了就明说，不要从画面猜台词 |

---

## 9. 发版流程（踩过的坑，写给下一个维护者）

这个仓库的 git 网络很不稳定，所以发版有一半时间花在"怎么把提交推上去"上。

### 9.1 `git push` 经常失败，但 `api.github.com` 一直通

```
schannel: server closed abruptly (missing close_notify)
CONNECT tunnel failed, response 502
```

重试几次通常能过；过不去就走 API 建提交。**但注意下面这条。**

### 9.2 API 推送会生成**不同 SHA 的提交**

同样的内容，API 建的 commit 和本地 commit 是两个对象：

```
local  HEAD : 5f13ff8
remote main : 5116756   ← 内容相同，SHA 不同
```

后果有两个：

- **标签要用远端 SHA 建**。用本地 SHA 会得到
  `422 Object does not exist`——那个对象在远端根本不存在。
- **绝对不要在 API 推送后执行 `git reset --hard origin/main`**。
  如果 `git fetch` 刚好失败，`origin/main` 还是旧 ref，`reset --hard` 会把本地提交**全部冲掉**。

> 真事：发 0.4.3 时就这么干过，本地 5 个提交（含配置文档）瞬间消失，
> 靠 `git reflog` + `git reset --hard 5f13ff8` 才捞回来。
> **出事第一反应是 `git reflog`，不是重新写代码。**

### 9.3 打标签

```bash
git tag -a v0.4.3 -m "..."      # annotated
git push origin v0.4.3          # 网络不好时也会失败
```

- 用 API `PATCH /git/refs/tags/...` 改 **annotated tag** 会 422（要传 peel 后的 commit）；
- 改用 `POST /git/refs` 建**轻量标签**，指向**远端**的 commit SHA 即可；
- 想保留 annotated tag，就先 `git tag -d` 重建，再 `git push origin <tag>`。

### 9.4 CI 跑在 Linux 上，别把平台写死

一次真事故：断言里写 `/python(\.exe)?$/` —— Windows 叫 `python.exe`，Linux 叫 `python3`，
本地全绿、CI 全红。**路径分隔符、解释器名、行尾，三样都要按平台想一遍。**

### 9.5 发布顺序

```
1. 测试 + check-syntax 全绿
2. 版本号（package.json / dsh.plugin.json）
3. CHANGELOG 整理（别留 Unreleased）
4. 提交 → 推到 GitHub（必要时走 API，记住 §9.2）
5. 打 tag（用远端 SHA）
6. GitHub Release
7. npm publish
8. 复查：npm dist-tags 与 latest release 都指到新版本
```

### 9.6 隐私

发文档时把真实路径换成示例：`D:/asr-local` → `D:/asr`，
`.secrets/bili-cookies.txt` → `D:/cookies/bili-cookies.txt`。
**cookies 文件本身永远不要进仓库**（里面有 SESSDATA，等同登录凭证）。

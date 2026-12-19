---
title: "ESP32-S3 三套 Rust UI 固件上板测试记录：条形页、复杂页与图片帧循环"
published: 2026-12-19
draft: false
description: 一份测试记录而非选型结论：在同一块 Waveshare ESP32-S3-Touch-LCD-1.85C 上，mirui、Slint、embedded-graphics 三套解耦固件依次完成条形页、复杂全脏页、图片帧循环页（带帧号角标）三轮实测。含全部阶段耗时拆解、两张 omp 渲染对比图、mirui 的 ICE 记录、HEAP 阶段打点归因与源码 feature 裁剪前后数据。
image: ./cover.png
tags:
  - ESP32
  - Rust
  - mirui
  - Slint
  - embedded-graphics
  - 测试记录
category: 嵌入式与硬件
lang: zh_CN
---

这篇不是选型建议，是一份**测试记录存档**。2026-12-19，我在同一块 [Waveshare ESP32-S3-Touch-LCD-1.85C](https://docs.waveshare.net/ESP32-S3-Touch-LCD-1.85C/)（ESP32-S3R8、240 MHz、360×360 ST77916 QSPI 圆屏、16 MiB Flash、8 MiB PSRAM）上依次烧录了三套解耦 UI 固件——`targets/esp32s3`（自研框架 mirui）、`targets/esp32s3-slint`、`targets/esp32s3-eg`（embedded-graphics），完成三个测试页的同题实测。原始串口日志在 `.omc/logs/bench-*.log`，专项文档在仓库 `docs/` 下；本文把关键数字按测试顺序完整抄录一遍。

## 测试方法与口径

| 项目 | 内容 |
| --- | --- |
| 构建 | `cargo build --release`（fat LTO、opt-z、关溢出检查） |
| 采集 | `scripts/flash-switch.ps1 <fw>` 依次烧录；`.omc/scripts/readport.ps1` 抓 15–16 s 串口 |
| 统计 | 阶段均值剔除前 1–2 个预热窗口；FPS 取 `MON` 1 s 归一化样本并记录范围 |
| 屏幕 | ST77916 360×360 QSPI 40 MHz，阻塞半双工，**单次事务 ≤64 B**（32 px/块） |
| 触摸 | CST816S，I2C 400 kHz，地址 `0x15` |

三套框架的埋点标签不同，**阶段口径不可跨框架直接相减**：mirui 用 `[PHASE]`（每 30 op 的六阶段）+ `[PERF]` span（可嵌套）；Slint 用 `[SPHASE]`（每 60 帧，`internal = draw − render_fn − write` 是合并残余）；embedded-graphics 用 `[EGPHASE]`（每 60 帧）+ 可选 `--features diag` 的 `[EGDIAG]` 内部拆解（diag 本身约 +2% 开销，只看构成不看绝对值）。

测试页顺序随迭代演进：先有 BAR 条形页基线，再加 COMPLEX 复杂页，最后是 IMAGE 图片帧循环页；当前固件开机直达 image 页，左按钮循环 `bar → ring → complex → image → bar`。

## 记录 1：BAR 条形页（基线）

256×14 进度条，1.6 s 锯齿动画，1 Hz 文本刷新；约 10–15 节点、脏区仅 256×14，是最接近常规仪表盘的负载。

| 指标 | mirui | Slint | embedded-graphics |
| --- | ---: | ---: | ---: |
| FPS（范围） | 58.1（57–60） | **177.9**（168–187） | 136.9（136–139） |
| 实际帧周期 | 17.21 ms | 5.62 ms | 7.30 ms |
| CPU0 | 90% | 77.8% | 85% |
| HEAP / PSRAM | 96/100 KiB / 302 KiB | 8/100 KiB / 0 KiB | 0/100 KiB / 253 KiB |
| app 镜像 | 1,109,488 B | 661,840 B | 135,712 B |
| 每帧推送 | 112 chunks / 7,168 B | 均值 63 chunks / 3,669 B（随填充宽 19–111 自适应） | 112 chunks / 7,168 B |

渲染缓冲模式：mirui 与 eg 各一块 360×360 RGB565 PSRAM framebuffer（259,200 B）；Slint 无 framebuffer，只复用一条 360 px 行缓冲（720 B）逐行直推。

**mirui 分阶段（`[PHASE]`，30 窗口总平均，µs/op）**：input 2581、systems 663、layout 3000、render 3592、flush 1659、seed_prev 887，六阶段合计 12,382（86.9%），`wall` 14,249；`wall` 之外还有约 2.96 ms 循环开销（1 ms yield、`anim_pct` 写入等），到实际周期 17.21 ms。窗口分两型：A 型（纯条形帧，n=20）与 B 型（含 1 Hz FPS 文本刷新帧，n=10），B 型折算**每次文本刷新约 +45.8 ms**（layout +18.9 / render +18.4 / flush +5.7 / input +2.5）——重布局 + 大字号重绘 + 更大脏区。其 `[PERF]` 内部 span（不可相加，仅看构成）：`frame.render_region` 3327 µs、`render.draw_tree` 2432 µs、`frame.collect_dirty` 2918 µs、`dirty.walk` 1101 µs、`frame.input` 2117 µs。历史探针补充：render 中 `draw_prepared_region` ≈3.2 ms（占 75%），应用侧自绘回调只有约 300 µs（7%），填充全走对齐 memcpy 快路径——慢的不是像素，是树行走。

**Slint 分阶段（`[SPHASE]`，47 窗口均值，µs/帧）**：touch 331、draw 3972（其中 render_fn 489、write 1145、`internal` 2338 且非常稳定，σ=29 µs）、period 5576。`internal` 含属性绑定（`anim-pct` 宽度绑定每帧触发）、声明式布局与场景准备，当前埋点未再细分纯布局。

**embedded-graphics 分阶段 + EGDIAG 拆解**：`[EGPHASE]` 条形帧窗口 render 4352、flush 1496、period 7143 µs；含文本刷新窗口额外 +23.6 ms（同一帧渲染 text + bar 两个脏矩形）。diag 构建拆出 render 内部：clear 118、label 310、scaled（72 px 大数字）441、frame 文本 725、bar 289、**footer 2538 µs（占 57.4%）**。计数器实锤：每帧字形单元读取约 4,677 个，单位成本一致在 0.74–0.93 µs/单元，而**真正可见的绘制（clear + bar）只有约 0.41 ms**；`fill_empty` 118.6 次 vs 非空约 28.7 次，`iter_px=0`——被 clip 区域的字形迭代全是浪费。即时钟时代 immediate-mode 重放固定 Scene 的代价在小脏区下暴露无遗。

内存构成备注：mirui PSRAM 302 KiB = framebuffer 253.1 KiB + 约 49 KiB 其余动态缓存（text layout cache 上限 32 KiB、字体资源上限 32 KiB、prepared-paint/damage/coverage 等内部 Vec，内部堆满后溢出 PSRAM）；HEAP 96 KiB 是保留式框架常驻状态（ECS 存储、绑定树、文本几何、渲染工作区、诊断插件），650 s 级 soak 不增长，不是泄漏。

## 记录 2：COMPLEX 复杂页（全脏极限）

同一复杂页三套同构：256×230 安全区，页眉 `COMPLEX TEST` + 动态 `F<相位> FPS<n>`、256×48 sparkline（32 根竖条）、4 行指标（标签+百分比文本+进度条）、2 行瓦片阵，约 70 个可见图元/约 85 实体全帧变化，脏区 ≈ 整页。不变的是底部按钮与提示条。

![omp 渲染的复杂页对比图](./omp-complex-chart.png)

| 指标 | mirui | Slint | embedded-graphics |
| --- | ---: | ---: | ---: |
| FPS（MON 稳态） | 6.9（6–7） | 18.0 | **22.0** |
| 实际帧周期 | ≈144 ms | 53.6 ms | 45.1 ms |
| 框架自身成本（不含 flush/输入） | ≈103.3 ms | 26.7 ms | 17.2 ms |
| flush/写屏 | 14.7 ms | 24.8 ms | 26.6 ms |
| HEAP / PSRAM | **99/100 KiB** / 413 KiB | 30/100 KiB / 0 KiB | 0/100 KiB / 253 KiB |
| app 镜像 | 1,200,592 B | 702,640 B | 136,752 B |
| 每帧推送 | 分次 flush，116–720 chunks | 210 行 / 1612 chunks / 102,256 B | 整页一 rect：117,760 B / 1840 chunks |

分阶段均值（µs/帧，剔除预热）：

| 阶段 | mirui（每 op） | Slint | embedded-graphics |
| --- | ---: | ---: | ---: |
| 输入/触摸 | input 9115 | touch 357 | touch 231 |
| 布局/绑定内部 | **layout 58,171** | **internal 19,777** | 无（手工坐标含在 sys 13） |
| 光栅/渲染 | **render 42,325**（含 `draw_tree` 遍历） | render_fn 6,903 | render 17,140 |
| flush | 14,747 | write 24,785 | 26,624 |

与条形页排序完全反转。缩放系数：eg render ×3.9（线性，无布局层）；Slint `internal` 2.34→19.78 ms（×8.5，逐节点动画绑定求值）；mirui `layout` 3.0→58.2 ms（×19）、`render` ×12。约 85 实体全脏时 mirui 呈超线性膨胀。而即便框架成本为零，1840 chunks 的整页推送在当前驱动下也要约 26 ms——本页上限约 38 FPS，flush 是共同硬地板（详见文末）。

### mirui 构建侧记录：16 瓦片绑定触发 rustc ICE

复杂页初版 mirui 含 16 个 `View(bg_color: ${ tile_color(i, ..) })` 瓦片，Xtensa release 构建（fat/thin/无 LTO 均）稳定 ICE：`Undefined temporary symbol .L…`。二分定位结论：去掉全部瓦片恢复编译，去掉 spark/指标绑定仍可编译，**降到 8 个瓦片后 fat LTO 通过**（1,200,592 B）。即「十余个同形 `bg_color` 绑定在同一 `ui!` 宏内」即可触发 esp nightly（rustc 1.88）代码生成缺陷——这是 mirui `ui!` 路径在 Xtensa 上的现实构建上限，桌面/宿主编译无此问题。eg/Slint 同规模构建无异常。

### mirui 变体追加记录：SparkArt/TileArt 自绘组件版

把 sparkline（32 个 `View`）与瓦片阵改成两个 paint-only 自绘组件（单个布局节点 + 单个 `anim` 绑定，视图内用 `DrawCommand::Fill` 图元画 32 根柱与 16 个圆角瓦片）：

| 指标（每 op 均值） | View 版 | 自绘组件版 | 变化 |
| --- | ---: | ---: | --- |
| FPS | 6.9 | **8.0** | +16% |
| `wall` | 129.5 ms | 114.0 ms | −12% |
| `layout` | 58.2 ms | **42.8 ms** | −27% |
| `render` | 42.3 ms | 44.9 ms | 不变（整页脏区时 `draw_tree` 行走与图元数无关） |
| `input` | 9.1 ms | 5.7 ms | −37% |
| `flush` | 14.7 ms | 16.4 ms | 持平量级 |
| HEAP / PSRAM | 99 / 413 KiB | 99 / 338 KiB | PSRAM −75 KiB |
| app 镜像 | 1,200,592 B | 1,132,848 B | −68 KB |

16 瓦片从此不再需要 8 个的规避，ICE 消失。剩余大头：layout 仍 42.8 ms（PERF 子项 `dirty.layout` ≈30 ms、`layout.build_tree` 12.6 ms、`layout.text` 12.5 ms）——4 行指标的宽度绑定与 9 个动态文本仍令全树重排。

附带回归（同固件切回 bar 页复测，日志 `bench-bar-mirui-art-20261219.log`）：bar 页 58.1 → **46.8 FPS**（`wall` 14.25→18.48 ms），增量分解 input +2.84 ms（占 67%）、layout +0.91 ms、render +0.28 ms。原因：`visible: false` 的复杂页子树（约 30 实体、5 处 `format!` 文本）仍每帧求值 `anim_pct` 绑定，全树约 85→120 实体使布局行走变长。**隐藏页面不会随可见性消失成本**——这是保留式框架页面模型的直接教训，修复方向是条件构建/按需 compose 而非 `visible` 常驻。

<video src="/my-blog/videos/mirui-complex.mp4" controls loop muted autoplay playsinline width="360"></video>

*实拍：mirui COMPLEX 页（Art 版，FPS 8）。*

## 记录 3：IMAGE 图片帧循环页（含帧号角标）

测试素材是把一张动图拆成 6 帧并压缩到 225×225（`frames_225/frame_01..06.png`，另打包 RGB565BE 二进制资产 607,500 B）：

![](./frame-01.png) ![](./frame-03.png) ![](./frame-05.png)

规格：图像绝对位置 `(67, 39, 225×225)`（256×230 页区内）；左上内缩 4 px 处叠加 34×18 帧号角标显示 `1/6..6/6`（圆角 3 px，#17171d 底白字，位于图像矩形内不新增脏区）；高刷新循环每呈现一帧推进一帧（无墙钟节拍）。每帧像素负载 225×225×2 = **101,250 B / 1,800 chunks** 三套一致。

各框架实现与最优路径：

- **mirui**：paint-only `FrameArt` 组件内一条 1:1 `DrawCommand::Blit`（RGB565Swapped 行拷贝快路径）+ 角标 5×7 位图 `Fill` 横条（不进文本布局）；启动时把帧资产拷入 PSRAM `FrameCache`（607,500 B），渲染时直接借切片，无分配无逐像素转换；同时修复 12 px 安全区导致的布局偏移、删掉一层重复背景填充。
- **Slint**：Window 根级常驻单个 `Image`，`source` 条件表达式在 6 张编译期静态 RGB8 纹理间切换；角标常驻 `Rectangle` + `Text`；零 PSRAM。
- **embedded-graphics**：`FrameCache` 启动把 RGB565BE 转 native `u16` 存 PSRAM；`IMAGE_RECT` 按行 `copy_from_slice` 直写 framebuffer 角标 `FONT_8X13` 叠画。

被实测否决或回退的方案（原文记录）：
- Slint 程序化 `Image::from_rgb8` + PSRAM 缓冲（约 889 KiB）：render_fn 16.65 ms vs 静态纹理 16.86 ms，FPS 同为 21（无角标），无收益、多占 PSRAM，已回退。
- mirui 继续从 Flash 读静态纹理：`sw.blit` 12.9 ms（101 KB XIP 读约 7.8 MB/s）；改 PSRAM 后 9.3 ms；再删重复背景 fill 约 −5.9 ms。
- mirui 角标用普通 `Text` 节点：layout 3.2→13.8 ms、render 23.7→26.9 ms、FPS 17.8→14.0；改为 `FrameArt` 内位图 `Fill` 后 layout 回到 3.2 ms（角标绘制仅 +1.3 ms）。

![omp 渲染的图片页对比表](./omp-image-chart.png)

| 指标 | mirui | Slint | embedded-graphics |
| --- | ---: | ---: | ---: |
| FPS（含角标最终版） | 17.0 | 20.0 | **29.0** |
| 实际帧周期 | wall 54.1 ms（≈58.8 ms） | 49.36 ms | 33.66 ms |
| 框架成本（不含 flush/输入） | ≈30.2 ms | 22.0 ms | 8.8 ms |
| flush/写屏 | 20.0 ms | 25.6 ms | 23.6 ms |
| HEAP / PSRAM | 99/100 KiB / 929 KiB | 8/100 KiB / 0 KiB | 0/100 KiB / 846 KiB |
| app 镜像 | 1,750,352 B | 1,630,064 B | 741,728 B |

分阶段（µs/帧）细节：mirui render 25,072（`draw_tree`，含 `sw.blit` 9.3 ms、root fill 约 6 ms、角标 Fill 组）；Slint internal 4,569（含角标 Text 更新）、render_fn 17,452（含逐像素 RGB8→RGB565 转换与角标重绘行）；eg render 8,804（PSRAM 行拷贝 + 角标）。三套每帧推送同为 101,250 B / 1,800 chunks。

优化过程轨迹（三阶段，均为同 image 页）：

| 阶段 | mirui | Slint | embedded-graphics |
| --- | --- | --- | --- |
| 初版（flash/逐像素，无角标） | 15.0（render 33.3 ms，wall 62.6 ms） | 21.0（render_fn 16.86 ms） | 26.5（render 12.13 ms） |
| + 最快数据路径（无角标） | 17.8（render 23.7 ms） | 21.0（PSRAM 试验无收益，保持零 PSRAM） | 30.0（render 8.39 ms） |
| 最终 + 角标 | **17.0**（位图角标，render 25.1 ms） | **20.0**（常量 Text，internal +1.8 ms） | **29.0**（render +0.42 ms） |

<video src="/my-blog/videos/mirui-image.mp4" controls loop muted autoplay playsinline width="360"></video>

*实拍：mirui 图片帧循环页（17 FPS，左上 2/6 角标）。*

## 记录 4：mirui HEAP 归因（阶段打点实测）

稳态 HEAP 99/100 KiB（free 仅约 672 B）一度像泄漏；650 s soak 平稳，排除泄漏后在启动路径上插 6 个检查点（`free_caps(Internal/External)`）再加三个变体构建差分：

| 阶段 | 做什么 | 内部堆变化 | 外部(PSRAM)变化 |
| --- | --- | ---: | ---: |
| S0 | 板级初始化（堆注册/RTOS/面板/触摸/surface） | ≈0（free 102,388 / 102,400） | 0 |
| S1 | `App::try_build` + mcu 配置 | −6,928 B | 0 |
| S2a | 默认系统 8 个 + BoardClockPlugin | −1,208 B | 0 |
| S2b | PerfReportPlugin + PhaseLogPlugin | −8,168 B（V1 变体实测） | 0 |
| S3a | install 非树部分（model/FrameCache/4×widget 注册/spawn_root） | −4,616 B | −607,500 B（帧数据精确命中 PSRAM，V2 变体实测） |
| S3b | compose 整棵树（4 页全常驻、约 100 实体） | **≈−78,428 B** | ≈0 |
| S5 | 首帧（布局+渲染） | −2,368 B（填满至剩 672 B） | −75,612 B |

变体对照：V2 关掉 `compose` 后无树首帧仅 6,696 B（渲染器缓冲量级），说明首帧约 78 KiB 足迹中渲染器只占约 6.5 KiB，其余约 71 KiB 是文本布局 workspace/保留缓存/字体栅格（内部堆耗尽后溢出 PSRAM）。V3 开机页换 dashboard：稳态 HEAP 同为 99/100 KiB，PSRAM 939 vs 929 KiB（+10 KiB），CPU 5–10%、FPS 0–1（无高刷新）——开机页选择不影响占用，因为布局首帧已按全树高水位分配。

降堆候选（当时记录的估算，未落地验证）：① 按页构建/销毁子树（`App::compose` 可重复调用、`World::despawn` 已有）或产品固件只编产品页，预计省 35–45 KiB；② 去掉诊断插件，实测省 8,168 B；③ ECS 存储容量紧缩（SparseSet 倍增至 128 含约 22% 过剩，无公开预留 API），预计 5–12 KiB，与 ① 部分重叠；④ TextLayoutCapacity 精确预留主要省 PSRAM。`cache_bytes`/`path_capacity` 属逻辑上限非预留，调低对稳态占用 ≈0。打点插桩全部回滚并重烧恢复版（ELF sha256 `6c4f479f…` 与探针前一致）。

## 记录 5：mirui 源码 feature 裁剪（前后对照）

在 mirui 源码层新增正交 feature：`complex-shaping`（默认开，ESP32 目标关闭——移除 OpenType 塑形及阿拉伯/天城/泰语脚本提供器、`textflow` 复杂 shaping 代码）；`embedded-font`（默认关，ESP32 开启——仅对编译器校验过的内嵌 `default.mirx` 走受信任打开路径，跳过预检，公开 API 仍严格校验）；`preview` 模块/prelude 改为真正受 `preview` feature 控制（默认开），并把 test 目标的 `required-features` 补上。

同板 release 两版依次烧录、各抓 45 s `MON`（日志 `.omc/logs/runtime-baseline.log` / `runtime-trimmed.log`）：

| 项 | 裁剪前 | 裁剪后 | 变化 |
| --- | ---: | ---: | --- |
| ELF `text` 段 | 1,737,086 B | 1,639,654 B | **−97,432 B** |
| ELF 文件 | 3,012,200 B | 2,898,628 B | −113,572 B |
| espflash app 分区 | 1,750,352 B | 1,652,816 B | −97,536 B |
| HEAP / PSRAM / CPU0 / FPS | 99/100 KiB / 929 KiB / 97% / 17 | 逐样本一致 | **RAM 占用不变** |
| `FLUSH_MS` | last=19 ms, full_est=44 ms, chunks=1800 | 逐样本一致 | 不变 |

两版均 0 panic / 0 `FLUSH_ERR`。结论如实记录：**feature 裁剪只省 Flash 代码区（`text::opentype`、`textflow` 脚本、`mirx` 通用 preflight 符号已移除），不改变运行时 RAM**。该改动已在 mirui 仓库独立分支 `feat/feature-trim` 提交（`eeab78c5`，13 文件 +148/−26，经 ovnfs 独立检出提交后 apply 回原仓库）。

## 共同项：flush 硬地板与 CPU 饱和

三轮测试里三套框架的共同项，单独抄录：

- 整页 117,760 B 按 64 B 分块 = 1840 chunks，eg 实测 26.6 ms（≈14.5 µs/chunk，阻塞 SPI 事务开销主导）；仅线缆时间下限（40 MHz QSPI 四线约 20 MB/s）约 5.9 ms。**当前分块驱动下整页上限约 35–40 FPS 与框架无关**；DMA/大事务块是唯一同时抬高三套的杠杆（潜在省约 20 ms/帧）。
- 复杂/图片页三套 CPU0 均 96–99% 饱和，FPS 即单核上限，没有多核卸载余量。
- 1 Hz 文本刷新的代价量级：mirui ≈+45.8 ms/次、eg ≈+23.6 ms/次、Slint 无独立尖峰（行级脏推送吸收）。

## 测量局限（原文口径存档）

- 三组专项采集于不同迭代阶段（条形页基线最早；复杂页含初版与 Art 版；图片页为最终角标版），**不把跨阶段单次数字直接当同一最终固件的绝对排名**；稳健结论限于趋势与结构。
- 三套阶段定义不同（mirui 六阶段+span、Slint `internal` 为合并残余、eg 分段），跨框架逐项相减无意义。
- 日志埋点有开销（eg diag 约 +2%；三套 release 均带诊断），绝对 FPS 略低于无诊断正式固件；`MON FPS` 为 1 s 归一化均值，受 1 Hz 文本刷新相位影響有波动（已同时记录范围）。
- RING 页未做三套同轮对比，只作页面循环的一部分。
- 关键日志：`.omc/logs/bench-{mirui,slint,eg-phase2}-20261219.log`（条形）、`bench-complex-{eg,slint,mirui,mirui-art}-20261219.log`、`bench-image-{mirui-badge2,slint-badge,eg-badge}-20261219.log`、`heapstage-*.log`（image/noplugins/nocompose/dashboard/restore）、`runtime-{baseline,trimmed}.log`（feature 裁剪 A/B）。

以上即 2026-12-19 这一轮上板测试的完整记录。后续若继续，待办按当时记录的优先级：① 显示驱动大块长/DMA；② eg 按脏矩形跳过裁剪外图元；③ Slint 全页动画收敛逐节点绑定；④ mirui 按页构建 + paint-only 化指标行 + 内部堆治理。数字会继续往这份记录里追加。

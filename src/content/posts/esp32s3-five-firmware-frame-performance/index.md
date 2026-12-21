---
title: "ESP32-S3 四种 UI 框架、五种固件形态帧性能系统总结：口径、代码放置、重绘粒度与 flush 选路"
published: 2026-12-21
description: "按口径、成本结构、代码放置、重绘粒度、flush 选路与内存六个系统维度，总结 mirui-core、mirui-retained、Slint、eg、LVGL 五种固件形态的四页终版数字与归因；声明优化投入不对等，mirui 侧参考上游官方方案。"
tags:
  - ESP32-S3
  - mirui
  - Slint
  - embedded-graphics
  - LVGL
  - IRAM
  - QSPI
  - Rust
category: 嵌入式与硬件
lang: zh_CN
draft: false
---

先说清对象：四种框架是 mirui、Slint、embedded-graphics（下称 eg）、LVGL；五种固件形态是 mirui-core、mirui-retained（保留树 app）、Slint、eg、LVGL，不是五个框架。全程同一块 Waveshare ESP32-S3-Touch-LCD-1.85C（ST77916 360×360、DIO80、PSRAM 80 MHz），除注明外均为 release `opt-level="s"`（采样口径见第二节）。

四个测试页同用途、不同构：BAR 是条形 FPS 页（大号数字 + 256×14 填充条）；RING 是旋转点亮段页（90° 点亮段随动画旋转，mirui/LVGL 为弧段形态，Slint/eg 为 48 点阵形态）；COMPLEX 是整页压力页（页眉 + 火花条 + 指标行 + 16 色块，每帧近乎全变）；IMAGE 是帧循环页（6 帧 225×225 图片循环 + 角标）。页框统一为屏幕内 (52,37) 的 256×230（RING 的 230×230 盒居中于页框），动画相位统一走约 1.6 s 周期锯齿。拼的是实现形态与 flush 策略，不是同一页面换框架。

已发四篇在先，本文只做系统总结与增量：最早的 Slint 上板文《[给 AI 足够上下文，能把 Slint 搬到 ESP32 上吗？](https://izumkineno.github.io/my-blog/posts/ai-context-esp32-slint/)》（2026-07-26）、《[ESP32-S3 三套 Rust UI 固件上板测试记录](https://izumkineno.github.io/my-blog/posts/esp32s3-three-ui-benchmark/)》（三栈基线，2026-12-19）、《[ESP32-S3 四套 Rust UI 固件 bar 页帧率优化复盘](https://izumkineno.github.io/my-blog/posts/esp32s3-ui-bar-fps-optimization/)》（pacing 配方，2026-12-20）、《[ESP32-S3 帧优化一日复盘](https://izumkineno.github.io/my-blog/posts/esp32s3-iram-optimization-2026-12-20/)》（IRAM 分档，2026-12-20）。基线全表与配方细节见各文，本文数字在句末标仓内出处文件。

## 一、四页终版总表

下表为五种固件形态的终版采用值；每列口径见表头，跨栈只比量级与方向。core 的 BAR 取纯 shadow 编译期构建，其余三页取直推构建——逐页最佳是编译期分流拼表、不是单固件成绩（第六节）。优化投入亦不对等：三栈基本未做粒度优化（第八节声明）。

四个测试页的渲染帧预览如下（左上 BAR、右上 RING、左下 COMPLEX、右下 IMAGE；FPS 123 为占位渲染值，非实测周期）：

![四页预览：BAR、RING、COMPLEX、IMAGE 渲染帧](./preview-pages.png)

| 页面 | mirui-core（主机呈现间隔，含 1 Hz） | mirui-retained app（diag 壁钟；括号 MON 周期） | Slint（设备 period） | eg（设备 period） | LVGL（设备 60 帧窗口） |
|---|---|---|---|---|---|
| BAR | 1.30（1.302/1.304 纯 shadow 构建）；直推版 1.47 | fast 4.174（5.24） | plain 3.483；fast 1.834/1.829 | plain 3.428–3.433；fast 3.412 | 1.88 |
| RING | 直推 16.71（象限拆分后 18.704） | fast 24.721（26.48） | plain 33.42；fast 31.14 | plain 22.38；fast 22.36 | 15.7 |
| COMPLEX | 直推 25.27（方角后 33.495） | fast 56.036（58.82） | 53.6* | 45.1* | 18.7 |
| IMAGE | 直推 16.46（复测 16.42 并列） | fast 22.489（23.81） | 49.36* | 33.66* | 27.4 |

表注：带 * 的 Slint/eg COMPLEX 与 IMAGE 为历史旧口径三栈基准值，不是当下 fast 档，跨期只作量级参照。IMAGE 直推 16.46 ms 与分流版同配置复测 16.42 ms 差在噪声内，两数并列报。LVGL 内部 heap 两测点并存（四页固件约 4 KiB、DASHBOARD 7 KiB，与 mirui 两池不可直接比「谁省内存」，第七节）。

![五固件四页终版对比：mirui-core、mirui app、Slint、eg、LVGL 周期（ms）](./five-firmware-four-page.svg)

上图与表同源。mirui 两列为主机呈现间隔口径、其余三列为设备端 period，跨口径只比量级；Slint/eg 的 COMPLEX/IMAGE 带 * 为历史值，RING 为 `boot-ring` 同轮实测；core BAR 取纯 shadow 构建、余页取直推构建（跨构建拼表，第六节）。

## 二、计时口径与测量纪律

跨栈数字最容易误读，先把口径分清。本文只有两张表：一张是下面的计时口径小表，一张是上节的四页终版总表；把不同口径的两个数排成同一名次再算倍速，是本文明确不做的事。

| 计时对象 | 怎么测 | 读数含义 |
|---|---|---|
| mirui-core | `[UI1]` 主机时间戳呈现间隔（16 s 窗口） | 含 1 Hz 指标刷新帧与主机调度 |
| Slint / eg / LVGL | 设备端帧起点间隔（60 帧窗口） | 帧周期本身，不含主机呈现抖动 |
| mirui-retained app | `[PHASE]` diag 壁钟（剔 1 Hz 刷新窗） | 括号内另给 MON 周期（含刷新、含 diag）交叉读 |

:::note
mirui-core 为主机时间戳呈现间隔，Slint/eg/LVGL 为设备端帧起点间隔，retained 为 diag 壁钟（括号内给 MON 周期）；跨栈只比量级与方向，同一口径内前后比才算倍速或周期比。diag 帧仅用于分段归因，终版周期取干净构建。
:::

几个固定读法：

- **diag 有污染**：core diag 壁钟约比干净版高一个 BAR 尺度（约 +0.5 ms）；eg 的 diag 开销在帧越便宜时占比越高（两个世代分别为约 +2% 与 +5.0%，帧结构不同、不可互减）。分段计数只用于归因，不套到干净基线。
- **旧数作废**：`opt-level="s"`、每 16 帧 yield 1 µs（pacing，下称该配方）落地前的一组 diag 期跨栈数（Slint 5.58 / eg 7.25 ms）系旧驱动 + 每帧 1 ms 等待口径，已作废，不再作为现行结论或与新数相减。用配方后 Slint/eg 同收敛于设备 period 约 3.43–3.48 ms，与下文 IRAM plain 臂互证（配方细节与采样器饿死事故见 bar 页帧率文）。
- **1 Hz 尾巴单列**：core 的 1.320 ms 是含刷新均值；写屏打假对照里强制每帧写满仍有 1.738 ms（1.320 不是「没写屏」的假数），但 1 Hz 刷新后的首帧 25.240 ms 须单列、不属于稳态均值（`docs/mirui-frame-timing.md`）。
- **统一配方三件套**：`opt-level="s"`（z→s，retained 隔离归因约 +18 FPS）；每 16 帧 `yield 1µs` 取代每帧 1 ms 等待（关 diag 约再 +13、poke/permille/yield 合计仅约 +3，retained 侧）；DIO80（本板 QIO 必 WDT 死循环，DIO40/80 帧率相同）。配方后 MON 均值：retained 44–46 → 77–78 FPS、Slint 177.9 → 约 284 FPS、eg 136.9 → 289–291 FPS。文中「MON」为 1 s 窗呈现帧计数口径，「diag」为诊断埋点开启的构建。

:::warning
更正：《ESP32-S3 四套 Rust UI 固件 bar 页帧率优化复盘》§8 的「rwtext/IRAM 不可行、heap 满」系误判，已被同系列 IRAM 复盘文推翻——内部堆占用与 `.stack` 链接预留缺口是两回事（第七节），搬运热点并不必然撑爆堆。引用旧文该节时须带此更正。
:::

## 三、帧成本结构：钱花在哪

结论先行：**成本主要在遍历、绑定求值、失效传播与写屏，不在像素填充**。填充走对齐 memcpy 的快路径，贵的是决定「画什么、画哪块」的上游工作。

- **retained BAR 首轮拆分**给出第一个靶子：wall 13.73 ms 中 render 3.39（24.7%）/ layout 2.79 / input 2.55 / flush 1.59 ms；深挖 render 约 3.2 ms 在 `draw_prepared_region` 的树遍历、覆盖计算与 `view.paint` 分发，不在光栅（`docs/mirui-frame-timing.md`）。
- **「三趟 walk」假说证伪**：walk-probe 稳态下 collect/ack 全树走计数为 0（paint-only 时 collect 14 候选 → 1 更新 → 1 ack，render 8 入口 / 5 paint），稳态分段为 input 0.253 / layout 1.239 / render 1.795 / flush 0.710 / seed 0.352 ms·帧；真正的地板是查询绑定（8 实体下 transforms/hidden 查询合计约 0.4 ms/帧），不是遍历趟数（同上）。曾按「写侧 dirty epoch」思路做的大改链（影子记账 → 列表 seed → 子树扫描跳过）全负回滚：小树上记账成本与省下的走行同量级，唯一落地的句柄提升也仅 −69 µs（噪声级，保留理由是随节点数放大）。先用计数器证伪结构性猜想再谈优化，是本节的方法论（细节同上）。
- **Slint 的残余项**：其 `internal`（draw 减 render_fn 减 write 的派生行走残余）是场景遍历与绑定求值的直接计量。BAR 页 plain 时 internal 约 1.70 ms、fast 档降到 0.57 ms；COMPLEX 页该项按节点数膨胀（internal 约 19.8 ms），是 Slint 在复杂页反转到慢侧的原因之一（`docs/slint-iram-tiers.md`、`docs/three-ui-complex-benchmark.md`）。
- **eg 的重放成本**：immediate-mode 全场景重放下，脏矩形帧仍逐字形迭代被裁剪区域。diag 两个世代的不变式是 `fill_empty` 约八成空转、`iter_px≈0`、footer 文本为最大单项（世代 A footer 约占分段合计的 57%、世代 B 约占 period 的 34%，分母不同、跨世代不比绝对值）；约九成 render 是被裁剪区域在文本绘制内的字形位图读取浪费（`docs/three-ui-bar-benchmark.md` §3.3.2、`skill://wsesp32-eg-diag-walk-counting`）。这是 eg 的结构性热点，它的化法是跳过静态文本（未做，见第八节）。
- **写屏是共同硬地板**：按 64 B 分块经 QSPI 写面板，COMPLEX 整页 117,760 B ≈ 1,840 chunks（约 26 ms，线缆下限约 5.9 ms，任何框架上限约 38 FPS）；IMAGE 101,250 B / 1,800 chunks 对应 20.0–25.6 ms（上限约 35–40 FPS）。谁的每帧写量大，谁的周期先被地板抬高——这条在第五、六节反复兑现。

综合判断：上游工作（遍历、绑定、失效）决定 render，写量决定 flush 地板；优化顺序应先量失效区与写量，再谈代码放置与时钟。

## 四、代码放置：IRAM 分档的判据与三结局

方法是同一套：用 PC 采样选帧循环热点符号，按累计 IRAM 预算分档（base / frame / fast，预算口径与 mirui 一致），经链接器 rwtext hook 把热点从 Flash 迁到 IRAM，不改渲染内容。结果迥异，判据不在优化本身，而在移植前能否回答两个问题：热点代码 footprint 有多大、热点符号是否独立可搬。

- **判据一：Flash `.text` 总量与符号分布**。移植前先 `nm` 看基线：Slint `.text` 462,577 B、eg 仅 80,549 B。footprint 越大、取指缓存越难覆盖，放置收益越高。
- **判据二：符号能否独立命名**。mirui/Slint 的热点以独立符号存在（paint、damage、场景遍历、文本布局等），可按组分档；eg 的 `draw_scene`/`draw_text` 等被 fat-LTO 全部内联、没有独立符号，「帧档」只能整段搬 embassy `poll`，子路径分档不存在，热点总量约 42 KiB、fast 档再无可搬（仅 +251 B）。

三结局速览（构成与段大小全表见 IRAM 复盘文及仓内 `docs/{mirui-app,slint,eg}-iram-tiers.md`）：

- **mirui-core 值得**：BAR 主机口径 Flash 5.942 → base 4.861 → frame 2.845 → fast 1.320 ms。同码异位拆分给出性价比排序：damage 组最优（64.25 µs/KiB）、paint 组 46.69 µs/KiB，两组合起来约占 95% 增益；DIO80 因果配对里同组符号迁入 IRAM 使 `try_step` 5.455 → 4.441 ms（−18.59%）、IBUS 未命中 2,413 → 1,909 次/帧，收益确系取指而非调度噪声（`docs/mirui-frame-timing.md`）。
- **Slint 值得**：BAR 设备 period plain 3,483 µs → fast 两采 1,834 / 1,829 µs（−47%），收益几乎全在 `internal` 1,698 → 566 µs（−67%）与渲染叶的约三成；`window` 输入分发纳入即超 104 KiB 断言、故意排除（触摸冷路径）；payload 累计距上限仅余约 8 KiB（`docs/slint-iram-tiers.md`）。
- **eg 不值**：BAR 设备 period plain 3,428/3,433 µs → fast 3,412 µs（−0.5%，与 plain 两轮自身差同量级）。瓶颈在计算（PSRAM 写入 + 字形遍历）不在取指，下一步杠杆是重绘粒度而非代码放置（`docs/eg-iram-tiers.md`）。
- **retained 居中**：diag 壁钟 plain → frame → fast 为 10.070 → 6.137 → 4.174 ms（−39.1% / −58.6%），每 KiB 收益约 62 µs 高于 core 约 47 µs（大树每帧足迹更大），但终点仍远逊 core——结构工作量不是代码位置能解决的；绑定税修复、DMA、栈高水位实测等未移植项不在本档内（`docs/mirui-app-iram-tiers.md`）。

placement 的固有风险须与收益一起说：组名按长度前缀匹配的 mangled 符号，依赖生成代码与泛型实例化现状，版本升级后须以 `nm` 复查；组断言只兜整组落空，单个符号静默脱落不会报警。

## 五、重绘粒度：失效层与回放层必须一起收窄

放置决定代码在哪跑，粒度决定每帧要不要跑。本节是 mirui 两形态与 LVGL 的本地增量区，eg 是反例（第三节已述，其 footer 跳过未做）。

先立两层模型：**失效层**（prop 归零决定脏区范围）与**回放层**（区内相交的 view 无条件 paint）。只收窄一层无效——IMAGE 页的垫底组件曾在失效已收窄后仍对 256×230 区域回放全幅填充（约 50k px 纯浪费）。

mirui core 的逐页增量（fast 基线之上，主机口径；起点 BAR 1.319 / RING 28.776 / COMPLEX 34.364 / IMAGE 30.359 ms，`docs/core-vs-app-four-page-benchmark.md`）：

- **RING 象限拆分（主赢家）**：整环 `RingQuad×4 + RingCenter`，每 tick 只 poke 头/尾象限（含上帧并集防残影），28.776 → 18.704 ms（−35.0%）。激活象限仍每 tick 重建两条路径（cos/sin 未缓存），是残余项。
- **IMAGE 三修链**：紧 blit 到 225×225 → 27.810 ms；PAGE_IMAGE 补零守卫（次因，噪声内）→ 27.59 ms；只填 blit 外 4 条边距（8,205 px）→ 24.60 ms（全跳过测得 24.44 同噪声）；badge 并入 blit 单次 paint → 24.23 ms（`docs/mirui-core-perpage-optimization.md`）。与 retained 自始紧致的单 Blit 打平时只差同一量级，直到第六节直推才拉开差距。
- **COMPLEX 方角**：16 瓦片去圆角 AA 后 33.495 ms（−2.5%，噪声内不强声明）；残余大头在 header/火花条/行文本每 tick 全量重绘，分带 poke 未做。
- **不可见子树要退订**：`visible=false` 不停止绑定通知，隐藏子树的活绑定仍每 tick 刷新（input +0.39 ms、wall 6.31 → 6.85 ms）；改派生信号（仅本页活跃时更新）恢复约 6.3 ms。切页式多页面固件里「隐藏」不等于「停机」（`docs/mirui-frame-timing.md` 同名节）。组件形态沿用官方推荐：paint-only 组件 + prop 直 poke，且官方 `ProgressBar` 已替代过自绘条测得中性后保留（`docs/fps-optimization-mirui-slint.md`）。

LVGL 的三处失效粒度缺陷是同一原理的三例（修复后数字，`docs/lvgl-four-page-benchmark.md`）：

- **BAR 双峰（1.89 / 25.9 ms）**：bar 的 range 误设为 0..1000 而传入 0..9999，钳位后等值更新不再触发失效；改 max 10000 后双峰消除（四页终版 BAR 1.88 ms）。
- **COMPLEX 整屏失效（82.1 ms、259,200 B/帧）**：失效区缓冲仅 32 项（`LV_INV_BUF_SIZE`），溢出时 LVGL 直接把整屏标脏；火花条改竖 Bar、先整 track 一次 invalidate 去重、总失效区 ≤22 后降到 18.7 ms（栈内 4.4×）。
- **RING 整环失效（34.0 ms、107,640 B/帧）**：`set_rotation` 使整个 230×230 对象失效；改四象限容器 + 只 poke 相交象限后 flush 由 15.6 ms 降到终态 0.78 ms（约 4.0 KB/帧）、周期 15.7 ms（栈内 2.2×）。点亮段续有两轮错位：只传长度会粘界留缝，长度加移起点又可能绕环多画；终修法是按终点偏移 `e-qs` 传值再移起点（真机目视校验，`targets/esp32s3-lvgl/src/ui.rs`）。

视觉边界一并声明：core 的 RingCenter 几何（角点约 78 px 小于内半径 94 px）与方角瓦片的视觉变化，源文档标为几何推断、未在真机目视验；LVGL 的 RGB565 字节序按代码推理与 eg 同款、标「待验证」。本文不宣称任何一处已目视确认无误。

## 六、flush 选路：扫描比对与直推写满

mirui-core 的 surface 有两条共用同一 QSPI 写尾的 flush 路：shadow 路持 PSRAM 镜像与每 64 B 一个 bit 的位图，逐块比对后只写变化块（成本 = 扫描 + 拷贝 + 写）；直推路不比对、无条件写满脏矩形。谁赢取决于一帧变多少：BAR 页真变仅边缘细条，扫描约省写 0.22 ms；IMAGE 页 101 KiB/帧几乎全变，扫描纯属白付约 7.8–7.9 ms。两栈 blit 本身同构（同快路径、同帧缓存），差距全在 flush（`docs/mirui-core-perpage-optimization.md`）。

直推四页终数（fast，最终二进制，主机口径）：BAR 1.312 → 1.470 ms（+0.16，布局彩票带 1.41–1.47）／ RING 18.704 → 16.71 ms（−1.99）／ COMPLEX 33.495 → 25.27 ms（−8.23）／ IMAGE 24.23 → 16.46 ms（−7.77；分流版同配置复测 16.42 ms 同噪声并列）。

![shadow 与直推 flush 机制及四页周期对比](./core-vs-app-shadow-vs-direct.svg)

为什么不做运行时按页混切？六个变体（面积阈值一组 / 按页旗标 / 拆函数运行时选 / 尾部强制内联 / 图案重排 / 符号排尾加阈值）测下来 BAR 恒为 1.62–1.76 ms；同构对照里 cfg 编译期选择为 1.304 ms、运行时选择为 1.640 ms——选择开销本身已被排除，机理只剩布局与代码生成扰动 `[INFERENCE]`，未定位到具体循环。终版故为编译期 cfg 二选一：`flush-shadow` 的 `boot-bar` 纯扫描（BAR 1.302/1.304 ms），其余构建纯直推；单固件全页最优仍未解，逐页最佳须注跨构建拼表（总表已注）。两条「源头拆小」路线双败已回滚：只画 prev→new 细条测得 1.359 ms 但真机丢色（清底机理未在上游源码层定死）；16 段实心条写法测得 2.253 ms 更差。PSRAM 省额须限定范围：纯直推变体删 shadow 可省 259 KiB，落地分流版保留双路代码、PSRAM 1,180 KiB，省额不计入终版固件。

:::warning
更正：《ESP32-S3 帧优化一日复盘》第六节的 core-vs-app 表是直推前快照，其「IMAGE 由 app 反超」结论已被本节翻转——终版为 core 直推 16.46 ms 反超 app 壁钟 22.49 / MON 23.81 约 6–7 ms（blit 同构、差全在 flush）。旧文表格只作直推前快照引用，现行结论以本文总表与仓内 `docs/core-vs-app-four-page-benchmark.md` 追加修正段为准。
:::

横向看写量即知结构性差距：RING 页 LVGL 约 4.0 KB/帧、eg 105.8 KB/帧、Slint 约 90.6 KB/帧（行缓冲重绘）；把脏区从源头拆小（LVGL 象限 poke、mirui 象限拆分）与删掉扫描（直推）是同一枚硬币的两面。

## 七、库基线与内存账

**先分清官方基线与本地增量。** A/B/C 三臂同板对照（diag 稳态）：A（0.62 + 本地 perf 提交）BAR 7.65 / RING 50.73 / COMPLEX 53.60 / IMAGE 46.24 ms；B（纯上游 0.63）6.31 / 34.49 / 44.16 / 41.44 ms；C（B + 合入 perf 提交）与 B 仅差 +0.3%～0.6%（噪声内）。即：A 慢主因是 0.62 基线而非本地改动，上游 0.63 的官方优化（layout、ring/complex 渲染吞吐）贡献了基线差的大头，本地增量须在其上计量（`skill://wsesp32-mirui-abc-perf-compare`）。

**core heap 增量链**（内部池 64+36=100 KiB）：扩页前 73 KiB → 六页扩容 82 KiB → fast 基线 81–83 KiB → 逐页优化的 `build_pages_extra` 常驻束（复制 wrapper + RingQuad×4 + RingCenter + ImageBlit，现 8 实体）约 +17 KiB 到 98 KiB（切页只改 `visible`、从不 despawn，四页同付）→ badge 合并删一实体后 97 KiB，余量约 3 KiB。新增内部瞬态分配有失败风险（`docs/mirui-core-perpage-optimization.md`）。

**三池与三数不可混**：retained 为 99/100 KiB 静态池、三档不变，与 core 的 97/100 KiB 是不同固件不同池，不可比「谁省内存」论放置；`.stack` 预留 166–271 KiB（链接空间，placement 冲减的是它）≠ 栈高水位实测 20,428 B（运行时峰值）≠ IRAM 热区上限与栈下限的断言门（64/104 KiB、96 KiB）；LVGL 的池与缓冲全在 PSRAM（内部 heap_used 四页固件测点约 4 KiB、DASHBOARD 看板测点 7 KiB，两值并存，PSRAM 约 1,155 KiB，ELF text 1,128,537 B，`docs/lvgl-four-page-benchmark.md`）。

## 八、逐页横评（同口径内才排名）

- **BAR**：设备口径 Slint fast 1.83 与 LVGL 1.88 同量级，eg 3.41（写 7168 B 的地板，三栈 flush 同为约 1.0 ms，差距在渲染侧重放）。mirui 侧 core 1.30（纯 shadow 构建；直推 1.47）对 retained 壁钟 4.174，周期比约 3× 只作家族内方向对照（异口径）。共同点：四者每帧写量都在 7 KB 级，胜负由上游遍历/重放决定。
- **RING**：设备口径 LVGL 15.7 < eg 22.36 < Slint fast 31.14 ms。排名即写量排名（约 4.0 KB vs 105.8 KB vs 约 90.6 KB 每帧）；eg/Slint 是 48 点阵形态、LVGL/mirui 是弧段形态，周期比只作量级参照。mirui core 象限拆分 + 直推 16.71 ms（主机口径）与 LVGL 的数量级结论同向：象限级拆小是本页的决定性优化。
- **COMPLEX**：设备口径 LVGL 18.7 < eg 45.1* < Slint 53.6*（* 历史值）；mirui 家族内 core 直推 25.27 对 retained 壁钟 56.036（周期比约 2.2×，家族内对照）。整页全脏时写屏地板（约 26 ms）是任何框架绕不开的下限，差距在地板之上：eg 无布局层、Slint internal 膨胀、retained layout+render 占壁钟约 75%。
- **IMAGE**：core 直推 16.46 < retained 壁钟 22.489（MON 23.81）< LVGL 27.4 < eg 33.66* < Slint 49.36*。blit 路径同构已证；翻转点全在 flush（第六节）。LVGL 的每帧写量与各栈同为 101,250 B，差距在渲染侧（11.0 ms）与写段实现。

## 九、收官：归因、投入不对等与未解项

归因一句照源文档：速度差来自页面实现形态（单视图手绘对保留树）与 surface flush 策略，不来自 mirui 库本身（`docs/core-vs-app-four-page-benchmark.md`）。

优化投入分布声明在前：本文不是同等投入的框架横评。mirui core/app 两形态参考上游官方方案并在其上做了逐页粒度优化（先跟进 0.63 官方基线、沿用官方组件形态，本地增量做象限拆分、紧 blit 与边距填充、flush 直推选路、派生信号去绑定税）；Slint、eg、LVGL 三栈基本没有做应用层优化，只有统一 pacing 与 IRAM 放置试错——Slint fast 档是纯代码放置且 `window` 输入分发因预算故意排除，eg 的 IRAM 分档实测零收益、footer 跳过等重绘粒度优化未做，LVGL 只修三处失效粒度缺陷使四页可用、未做帧率调优。换言之，表里是「优化后的 mirui」对「移植加放置试错后的三栈」；三栈若补做同等粒度优化，名次未必如此（此句为范围声明，非实测结论）。

未解项按杠杆排序：单固件全页最优（同一二进制里 shadow 与直推不能运行时混切，第六节）；大块长写屏 / DMA 传输（64 B 分块是三页共同地板，retained 已有同步 DMA 仅小矩形无收益、大图约 −1 ms 量级，未做终版归因）；eg 的 footer/静态文本跳过（第三节不变式指明的最大单项）；COMPLEX 分带 poke 与 RING 轨路径缓存（第五节残余项）。后续优化的顺序仍是：先量失效区与每帧写量，再谈代码放置。

## 十、配套代码仓库

本文全部固件代码、四页测试页实现与仓内实测文档（`docs/*-benchmark.md`、`docs/*-iram-tiers.md`、五固件四页对比图）已同步到 GitHub 公开快照仓库 [izumkineno/esp32s3-five-ui-comparison](https://github.com/izumkineno/esp32s3-five-ui-comparison)，可直接 clone 后按仓内 README 的逐 target 命令构建上板（mirui 目标需同级放一份 mirui checkout，路径只在根 `Cargo.toml` 一处命名）。

::github{repo="izumkineno/esp32s3-five-ui-comparison"}

补记一条本文之后的增量：LVGL 已随后补测 IRAM 三档（同 eg/Slint 的 rwtext hook 移植，C 符号直配 `.text.<func>` 分节），BAR 设备 period 1.892 → 1.645 ms（−13.0%，收益全在 render 806 → 621 µs，flush 同步 SPI 不变）、IMAGE −12.7%、COMPLEX −8.5%、RING ±0.0%（arc 路径计算-bound）。该增量目前在 wsesp32-rs 开发树（`docs/lvgl-iram-tiers.md`），尚未同步到上述快照仓库，仓库 README 已注明。

---
title: "ESP32-S3 帧优化一日复盘：同一 IRAM 方案在四个 UI 栈上的四种结果"
published: 2026-12-20
description: "同一天、同一块板、同一套「把帧循环热点从 Flash 搬进 IRAM」方法，在 mirui-core 上把 BAR 周期从 5.94 ms 压到 1.32 ms，在 Slint 上腰斩，在 embedded-graphics 上毫无收益，在保留式 mirui app 上反而每 KiB 收益最高。再叠加四页逐页重绘粒度优化与 core/app 形态对比：为什么取指是不是瓶颈，先看 nm 分布再选招。"
tags:
  - ESP32
  - Rust
  - mirui
  - Slint
  - embedded-graphics
  - IRAM
  - 性能优化
category: 嵌入式与硬件
lang: zh_CN
draft: false
---

前两篇（《ESP32-S3 三套 Rust UI 固件上板测试记录》《ESP32-S3 四套 Rust UI 固件 bar 页帧率优化复盘》）测的是基线与应用层移植配方。本篇是 2026-12-20 当天的后半场：围绕一个新假设——**帧循环热点代码在 Flash 里反复取指的等待，是否值得把它们搬进片内 IRAM**——用同一块 Waveshare ESP32-S3-Touch-LCD-1.85C、同一套分档方法（24 / 64 / 104 KiB 累计预算、esp-hal `rwtext` hook 把字面量池与代码成对搬移、不改库源码、不删任何渲染内容），先后在 mirui-core、embedded-graphics（下称 eg）、Slint、保留式 mirui app 四个栈上实测，最后再做逐页重绘粒度优化与 core/app 形态总对比。

结论先行：同一种方法，四种结果。mirui-core 大幅受益，Slint 腰斩，eg 无感，retained app 每 KiB 收益反而最高。决定因素不是方法本身，而是各栈热点代码的 footprint、取指缓存命中与数据侧成本结构——移植前先看基线 `nm` 的符号分布，比先猜招数重要。

## 口径（先读，后文所有数字都受它约束）

- 硬件与构建：ESP32-S3-Touch-LCD-1.85C，DIO80、PSRAM 80 MHz，espflash 直调烧录，16 s 串口采样。
- mirui-core：干净固件（无诊断插件），`[UI1] steps=` 主机时间戳呈现间隔，**含** 1 Hz 指标刷新帧与调度。
- eg / Slint：设备端帧起点间隔（`[EGPHASE]` / `[SPHASE]` 60 帧窗口），口径与 mirui 不同。
- retained app：`phase-log` 诊断开启，`[PHASE]` 30-op 窗口壁钟取底部 75% 均值，**剔除** 1 Hz 刷新窗；MON FPS 为含刷新含诊断的交叉参考。

:::warning
不同计时口径不可类推倍速。跨栈只比较方向与量级，栈内前后比才严格有效；diag 开启本身在 BAR 尺度约 +0.5 ms。
:::

## 一、起点：mirui-core BAR 的取指归因与 IRAM 分档

core 版是单视图 paint-only 手绘固件，BAR 页在 Flash 构建下周期约 5.94 ms。归因证据来自程序计数器采样：在原档布局的采样固件上每 103 µs 采一次 PC，16384 次采样中 14992 次（91.5%）落在 Flash 代码。按采样热点选函数，三档累计布局的结果：

| 配置 | 平均周期 | Presented FPS | 热区 IRAM |
| --- | ---: | ---: | ---: |
| 原档 `mirui-iram`（base） | 4.861 ms | 205.7 | 19.9 KiB |
| `mirui-iram-frame` | 2.845 ms | 351.5 | 58.9 KiB |
| `mirui-iram-fast` | 1.320 ms | 757.5 | 97.4 KiB |

两档新增代码分别覆盖采样命中的 31.66% 与 62.23%（这是选函数依据，不是缓存未命中率）。若只要求平均周期低于 3.4 ms，选 frame 档即可；要最快选 fast 档。

两个必须交代的边界：

- **软件呈现 ≠ 写屏**。BAR 每约 6.25 ms 才变化一列像素；另用「每次写完整脏矩形」的对照固件（每帧至少写 7168 字节像素）测得 1.738 ms，仍低于 3.4 ms 目标——说明 1.32 ms 不是「不写屏刷出来的」。差分扫描组在 1 Hz 指标更新后首帧最长 29.6 ms，那是另一个尾巴问题（见第五节）。
- **IRAM 冲的是栈缺口，不是堆**。fast 档 `.stack` 预留由原档约 244 KiB 降至约 166 KiB，仍远超 96 KiB 下限断言；BAR 内部堆开前后同为 81 KiB。

## 二、移植到 eg：同一方法，零收益

eg（embedded-graphics）侧结构与 mirui 相反：LTO 把 `draw_scene` / `draw_text` / 脏矩形 / `write_rect` 全部内联，没有独立符号，帧循环主体只有一个约 27.9 KiB 的 embassy 主任务 `poll`。所以 eg 的「帧档」只能整段搬 `poll`，无法像 mirui 那样按子路径分档；搬入的总量也只有约 42 KiB（fast 档仅比 frame 档多 251 B 叶符号）。

板上 A/B（同为 `boot-bar`，无 diag）：

| 固件 | 周期（含 1 Hz 刷新） | 仅条带窗 | render |
| --- | ---: | ---: | ---: |
| plain | 3.428 ms | 3.373 ms | 2146 µs |
| `eg-iram-fast` | 3.412 ms | 3.365 ms | 2139 µs |

差异 −0.5% 落在 plain 两轮自身差异量级内，判为无收益。原因：eg 稳态 render 约 2.14 ms 由 PSRAM framebuffer 写与字形遍历计算主导（诊断口径下文本/footer 重放约占 render 90%），42 KiB 热点循环体在 Flash 里已被取指缓存覆盖。flush 条带窗恒为 1019 µs（SPI FIFO 硬 bound），代码放哪都不改变它。另外踩过一个误判坑：开机头几窗两版均为约 3.20 ms，那是 `fps=0` 时文本位数少，不是 IRAM 提速——比较必须用开机后稳态窗。

eg 下一步的真实杠杆是重绘粒度（脏矩形帧跳过 footer/文本重放、缓存静态字形层），不是代码放置。

## 三、移植到 Slint：腰斩，瓶颈确为取指

Slint 侧 `.text` 总量 462,577 B，远大于 eg（80 KiB）与 mirui-core。每帧渲染叶在 `i_slint_renderer_software`（矩形填充、行范围遍历），场景遍历 `visit_item` 与文本布局 `layout_lines` 每帧在脏项上重跑；生成代码约 40 KiB 只在构造时运行，属冷代码、故意不搬。分档累计 payload：base 11.3 KiB、frame 58.0 KiB、fast 96.0 KiB（距 104 KiB 预算仅余约 8 KiB；`window` 输入分发组曾试纳入，被预算断言在链接期拦下，而它本来也不是 BAR 稳态热点）。

板上 A/B（`[SPHASE]` period，排除首窗）：

| 固件 | period | draw | internal（内部走查） |
| --- | ---: | ---: | ---: |
| plain | 3.483 ms | 3014 µs | 1698 µs |
| `slint-iram-fast`（两轮复采） | 1.834 / 1.829 ms | 1605 µs | 566 µs |

周期约腰斩（−47%），两轮复采差 5 µs，可重复。收益几乎全在 `internal`：生成代码与 `i_slint_core` 走查代码在 462 KiB Flash 中的取指成本，搬进 IRAM 后直接下降三分之二。fast 档的 1.83 ms 已低于 eg 的 3.41 ms（口径同为设备端帧起点，此处可比）。

## 四、移植到 retained app：最大的赢家，和一个被纠正的误判

保留式 mirui app（约 100 个实体、四页全常驻的组件树）此前因「内部堆 99/100 KiB 已满」被推迟做 IRAM。本轮核实这是误判：内部堆是编译期静态池，IRAM 占用冲的是 `.stack` 缺口，与堆无关；fast 档板上 MON 堆读数仍为 99/100 KiB，与 plain 一致。

移植后 diag 口径壁钟（稳态、剔除刷新窗）：

| 臂 | 壁钟 | MON FPS | input/layout/seed |
| --- | ---: | ---: | ---: |
| plain | 10.070 ms | 85.4 | 2299 / 1607 / 416 µs |
| `mirui-iram-frame` | 6.137 ms（−39%） | 132.7 | 1208 / 803 / 238 µs |
| `mirui-iram-fast` | 4.174 ms（−59%） | 190.7 | 712 / 483 / 114 µs |

三栈里 retained 的 IRAM 相对收益最大，且每 KiB 收益反而高于 core（约 62 µs/KiB 对 core 约 47 µs/KiB）：大树每帧执行的库代码足迹更大，`input`/`layout`/`seed` 三段降幅 68–73%。降幅最小的是 `flush`（1099→830 µs）——surface 影子扫描/拷贝在数据侧，代码位置优化碰不到。`.stack` 预留由 271 KiB 降至 174 KiB（fast 档），仍在安全区；但单步栈高水位未测，长期运行前应补 sentinel 水位测量。

:::caution IRAM 余量与栈
三栈 fast 档都逼近各自预算（Slint 距 104 KiB 仅余约 8 KiB），模式串又是长度前缀 mangled 名——依赖或工具链升级后必须用 `xtensa-esp32s3-elf-nm` 复查符号在册，组断言只兜整组落空，单符号静默脱落不会被发现。
:::

## 五、第二条杠杆：逐页重绘粒度（core 四页）

IRAM 解决取指后，core 四页在 fast 档之上逐页收窄重绘范围（共同病灶：全部 prop 绑在同一个 256×230 单组件上，任一变化整页重绘且每帧先全幅填充）：

| 页面 | 优化前（fast） | 优化后 | 变化 | 手法 |
| --- | ---: | ---: | ---: | --- |
| BAR | 1.319 ms | 1.312 ms | −0.5% | 1 Hz 指标零值守卫，杀每秒一帧的 25 ms 级尾巴 |
| RING | 28.776 ms | 18.704 ms | **−35.0%** | 四象限拆 4 个兄弟组件，只 poke 头/尾象限 |
| COMPLEX | 34.364 ms | 33.495 ms | −2.5% | 16 个 tile 方角化（去抗锯齿路径） |
| IMAGE | 30.359 ms | 27.810 ms | −8.4% | 225×225 紧致 blit 组件，去边距扫描与 bg 重放 |

三点教训：

- **RING 是当天最大的应用层收益**，与前文「约 4106 px 变更却重绘/扫描整页」的归因一致。
- **COMPLEX 的方角假设被证伪**：量级远小于预期，AA 不是 complex 主成本，剩余大头在 header/sparkline/行文本的每 tick 全量重绘。先测量再动手，猜招会被证伪——这正是逐页 A/B 的价值。
- **均值会吃掉尾巴**：BAR 的 1 Hz 尾巴稳态均值口径下不可见（摊薄 <0.05 ms），必须用最大帧口径另行验证。均值达标 ≠ 无卡顿。
- 附带一个工具链坑：新兄弟组件塞进原 compose 后，fat LTO 在约 89 个插值处触发 rustc `end of query stack` ICE；把兄弟移入独立 compose 二次注册后恢复。几何与绑定逐项不变，仅换分组方式。

## 六、core vs app 四页总对比：差在形态，不在库

同一天把 app 侧补测齐四页，与 core 对齐（app 为 diag 稳态壁钟 / MON 周期，core 为干净呈现间隔）：

| 页面 | core plain | core fast+逐页opt | app plain（壁钟/MON） | app fast（壁钟/MON） |
| --- | ---: | ---: | ---: | ---: |
| BAR | 5.942 | **1.312** | 10.070 / 11.71 | 4.174 / 5.24 |
| RING | 32.880 | **18.704** | 31.015 / 33.33 | 24.721 / 26.48 |
| COMPLEX | 38.791 | **33.495** | 72.234 / 76.92 | 56.036 / 58.82 |
| IMAGE | 34.828 | 27.810 | 27.119 / 28.57 | **22.489 / 23.81** |

逐页解读：

- **BAR：core 快约 3–4 倍**。app fast 档剩余约 1.3 ms 是保留树每帧全树走查的结构性成本，代码位置优化到顶也消不掉；反过来需要真实保留树语义（布局、绑定、嵌套）时 app 是唯一选项，代价即此。
- **RING：起点打平，优化后 core 略优（约 1.3 倍）**。app 的 `QuadrantRing` 本来就是分段绘制，plain 已与 core plain 打平；core 靠本轮象限拆分才反超。两栈 ring 的 flush 纹丝不动——大 dirty bbox 的影子扫描+拷贝在数据侧。
- **COMPLEX：core 快约 1.7 倍**。app 约 85 实体声明式树的 layout+render 占壁钟约 75%，32 个 spark 绑定每 tick 全量求值+重排是结构成本；core 单视图手绘绕开了布局/绑定机器。
- **IMAGE：app 反超约 1.2 倍**。app 的 `FrameArt` 从一开始就是紧致单 blit + PSRAM 缓存的优化形态，plain 已打平 core 本轮优化后的水平；两栈此页都是 flush bound（约 101 KiB/帧 QSPI 写入是硬地板），后续杠杆在传输侧（DMA/分块）。

一句话：**速度差主要来自页面实现形态（单视图手绘 vs 保留树），不来自 mirui 库本身**——同一库上，app 的 RING/IMAGE 因实现一开始就分段/紧致而占优，BAR/COMPLEX 因保留树固定成本而落后。

## 七、方法论小结

1. **先看分布，再选招**。eg 的教训：热点不在取指时，搬 IRAM 纯属无用功。基线 `nm` 的热点符号分布与 `.text` 总量，决定这招值不值。
2. **IRAM 只削取指那条固定路径**（每页绝对约 1–6 ms），重绘/刷屏重的页面相对收益只有一到两成；轻页（BAR 类）才是大头。`flush` 的影子扫描/拷贝与像素写入在数据侧，两栈都不动。
3. **均值掩盖尾巴**。1 Hz 刷新制造的每秒一帧长帧，在均值口径里 <0.05 ms；尾巴问题要用最大帧/步口径看。
4. **口径先统一**。host 时间戳 vs 设备端帧起点、diag 开/关、MON 整数 FPS 粒度——不同口径拼出的「倍速」不可信，栈内同口径 A/B 才作数。
5. **下一杠杆在数据路径**：complex 改 paint-only 自绘组件绕开 layout/bind、flush 走 DMA/分块传输、ring 的 FillPath 按象限缓存。取指这条已到顶。

复现要点（以 core BAR fast 档为例，其余栈同型）：

```powershell
Set-Location targets/esp32s3-mirui-core
cargo build --release --locked --features boot-bar,mirui-iram-fast
espflash flash -p COM3 --flash-size 16mb --flash-mode dio --flash-freq 80mhz ..\..\target\xtensa-esp32s3-none-elf\release\wsesp32-esp32s3-mirui-core
# 采样 16 s，串口日志取 [UI1]/[PHASE]/[SPHASE] 稳态窗复算周期
```

全天零 PANIC / STEP_ERR，画面逐像素对照一致（隔离验证固件四页进出各 2 帧与原档 RGB565 一致）。全部原始日志、逐页分档表与分段拆分保存在仓库 `docs/`（`mirui-frame-timing.md`、`eg-iram-tiers.md`、`slint-iram-tiers.md`、`mirui-app-iram-tiers.md`、`mirui-core-perpage-optimization.md`、`core-vs-app-four-page-benchmark.md`）。

:::tip
一句话 takeaway：同一个优化在四个栈上分别是「大幅受益 / 腰斩 / 无感 / 最大赢家」——评测任何优化前，先测它在这条栈上到底是不是瓶颈。
:::

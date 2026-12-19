---
title: "ESP32-S3 四套 Rust UI 固件 bar 页帧率优化复盘"
published: 2026-12-20
draft: false
description: 续前文三套固件基线：把 ui1（core-only mirui）的优化移植到 retained mirui，再推广到 Slint 与 embedded-graphics。逐项隔离实测 opt-level s、属性直写 poke、分数 permille、节拍让出、诊断开销与烧录参数；含 QIO 开机失败的 QE 位调查翻车记录，以及 layout 页与 embedded-gui 试作两个附带实验。
tags:
  - ESP32
  - Rust
  - mirui
  - Slint
  - embedded-graphics
  - 性能优化
category: 嵌入式与硬件
lang: zh_CN
---

前文（《ESP32-S3 三套 Rust UI 固件上板测试记录》）在同一块 Waveshare ESP32-S3-Touch-LCD-1.85C 上测得 bar 页基线：mirui 58.1 FPS、Slint 177.9 FPS、embedded-graphics 136.9 FPS。此后 ui1——core-only 裁剪版 mirui 单视图 demo——靠 paint-only 渲染与属性直写把 bar 页推到 111–113 FPS。本篇记录 2026-12-20 的后续优化：把 ui1 的招数移植回 retained mirui，再把其中与框架无关的部分（编译参数、节拍、烧录参数）推广到四套固件，逐项隔离测量到底哪一项在起作用。

口径不变：bar 页 256×14 进度条、1.6 s 锯齿；FPS 取采样器 1 s 归一化值（MON），16 s 串口捕获。需要先说明一个差异：前文 mirui 基线 58.1 FPS 与本轮同批对照基线 44–46 FPS 不是同一构建（其间页面树与诊断插件状态变过），下文以本轮同批逐项对照为准，不跨轮拼数字。

## 1. 编译参数：opt-level z→s 是最大单项

工作区 `[profile.release]` 本就是 fat LTO、`codegen-units = 1`、关溢出检查，此前 `opt-level = "z"`（极限体积）。逐项叠加测量（mirui retained，bar 页）：

| 配置 | MON FPS | wall / 关键阶段 |
| --- | ---: | --- |
| 基线（-Oz，诊断开，anim 走绑定，16 ms tick，每帧 1 ms 节拍） | 44–46 | wall ~18.6 ms，input 5.05 ms |
| + 直写 poke / permille / 每 16 帧让出（-Oz，诊断开） | 47–48 | wall ~18.8 ms，input 4.9 ms |
| + opt-level s（诊断仍开） | 63–66 | wall 13.4 ms，input 3.3 / layout 2.7 / render 3.6 / flush 1.1 / seed 0.7 |
| + 诊断插件关闭（干净构建） | 77–78 | — |

结论很直白：**-Os 单项 +18 FPS**，比前三项 ui1 招数加起来还多；代价是 app 镜像 1.65→1.70 MB（+55 KB，16 MB flash 无压力）。ESP32-S3 上 -Oz 的体积优化在全代码路径上都慢一截，这个结论在后面 slint/eg 上复现（见 §5）。顺带纠正一个误判：`scripts/flash-switch.ps1` 本来就跑 `cargo build --release`，不存在"默认 debug 构建"的问题。

## 2. 动画驱动：分数 permille + 直写 poke

ui1 bar 页的两个关键招数：

- **permille 分数扫描**：`anim_pct: u8` 每 16 ms 才变一次，呈现率天花板约 62/s。改成千分比：`permille = ((now_us % 1_600_000) * 10_000 / 1_600_000)`，量化步长 0.16 ms，扫描周期不变。pct 仍由 permille 派生给 ring/complex 用，无感衔接。
- **paint-only 进度条 + 直写 poke**：进度填充不再用布局宽度绑定（或内置 ProgressBar 的 value 绑定），而是一个 paint-only 组件 `BarProgress`，壳层解析其实体后每步直接写属性 + 发视觉失效（`world.invalidate_visual`），跳过模型绑定 effect 链。ui1 上先前实测这一跳省 ~0.8 ms/step（input 1.68→0.82 ms）。

移植到 retained mirui 后只涨了约 3 FPS——因为 retained 的 input 阶段（~5 ms）主体是框架扫描而非 effect 链，poke 只抠掉了其中一小块。同一招在不同框架占比下收益完全不同，这是本轮最有价值的对照结论之一：**先测阶段构成，再决定抄哪一招**。

## 3. 节拍：每帧等 1 ms 是纯死时间，但全去掉会饿死采样器

三套壳层的高刷循环原本每帧 `Timer::after_millis(1).await`。在 5–7 ms 的帧周期里这白白占掉 15–20%。

改造为每 16 帧用 1 µs 定时器让出一次。但第一版"完全去掉让出"在 retained mirui 上翻车了：16 s 捕获里 sampler 的 MON 行整段消失（0 行），而 UI 呈现照常——retained 的 presented step 内部没有 await 点，执行器永远轮不到 sampler 任务。ui1 没这个问题，因为它没有独立 sampler 任务（主循环自己发快照），所以 ui1 可以全去掉；有 sampler 任务的壳层必须保留周期性让出，每 16 帧是实测安全点（MON 恢复 ~14–16 行/16 s）。

## 4. 烧录参数：QIO 80MHz 在这块板上开机即死循环

`espflash` 的 `--flash-mode qio --flash-freq 80mhz` 是很多人到 ESP32-S3 后的第一反应（大全 SPI + 高频）。实测结果：

| 组合 | 结果 |
| --- | --- |
| QIO 80MHz | TG0WDT 看门狗复位循环，不开机 |
| QIO 40MHz | 同样复位循环（串口头已变为 `mode:QIO, clock div:2`） |
| DIO 80MHz | 正常启动，FPS 与默认（DIO 40MHz）持平（77–78） |

与频率无关、只与 QIO 有关。板载 flash 是 W25Q128JVSI，芯片本身支持 Quad I/O 快读；最吻合的解释是 Winbond 的 Quad 读要求状态寄存器 SR2 的 QE 位先置 1，否则 IO2/IO3 高阻、读数上半部为垃圾——而 ESP32-S3 ROM 一级 bootloader 只按镜像头切 QIO 加载，不写 QE（IDF 的 bootloader 初始化时会写，所以 IDF 镜像没事）。

为验证这条理论写了 ROM 状态函数探测（`esp_rom_spiflash_read_status` 等 ROM 导出符号）：签名猜错，板子静默崩溃进复位循环、串口无输出，重烧 DIO80 固件恢复。QE 位终究没能写成，理论未实证。反正 DIO40 与 DIO80 帧率相同，flash 时钟已不是瓶颈（热代码在 I-Cache 里），结论是保持 `--flash-mode dio --flash-freq 80mhz`，不折腾 QIO。

## 5. 四套固件最终对比

把 -Os（工作区 profile，全局生效）、DIO80 烧录、每 16 帧让出推广到 slint/eg，bar 页复测（slint/eg 的增益为 -Os 与节拍合并值，未再逐项隔离）：

| 固件 | 优化前 | 优化后 | 增幅 |
| --- | ---: | ---: | ---: |
| mirui retained | 44–46（同批基线） | 77–78 | +70%（含关诊断） |
| mirui ui1（core-only） | 111–113 | 142 | +26% |
| Slint | 177.9 | ~284（262–297；SPHASE period 3.4 ms 交叉验证） | +60% |
| embedded-graphics | 136.9 | 289–291 | +112% |

新格局：eg ≈ slint（~290）> ui1（142）> retained mirui（78）。eg/slint 在 3.45 ms 周期附近撞到同一面墙（触摸轮询 + 最小渲染/推送成本），继续往上的杠杆只剩异步 DMA 刷屏；mirui 两条线剩下的差距全是框架固定过路费（-Os 后 retained 仍是 input 3.3 + layout 2.7 + render 3.6 ms）。

一个意外收获：retained mirui 在诊断关时测到单项 +13 FPS（65→78），和 -Os 是同量级的"免费"项——但代价是没有 `[PHASE]` 了。测量时的取舍是：先开诊断量构成，再关诊断量上限，两轮分开做。

## 6. 附带实验一：给 ui1 加一个真布局页

应"能体现布局"的需求，给 core-only 的 ui1 加了第 6 页 LAYOUT：真 `Column`/`Row` 容器 + 9 个 paint-only 格子，格子用官方 `grow` 配比轮转，右下角印自己被布局分配到的实际宽度。结果：

- layout 页零错误运行（模式每 1.6 s 轮转重排），但 **HEAP 34→71 KiB（+37 KiB）**：13 个新节点（9 格 + 4 容器）约 2.8 KiB/节点——节点本体（样式/布局/绘制/命中全套常驻结构）加每格 5–7 个绑定（合计约 55 个响应式 effect）。且子树安装时全量构建，dashboard 开机就已是 71 KiB，`visible` 只省绘制不省内存。
- 意外发现：`grow` 只对内置容器（Column 等）生效，给自定义组件子件写 `grow:` 时 ui! 宏直接报"字段不存在"（E0609），最后改用按模式绑定的 px 宽度表。

一句话：布局在 mirui 里按"节点 + 绑定"计价，ui1 的低占用红利主要来自零节点零绑定，不是来自编译裁剪。

## 7. 附带实验二：embedded-gui 五页 demo 试作（已弃）

用 embedded-gui 0.2 复刻同一套五页 demo（dashboard/bar/ring/complex/image），直连 QSPI DrawTarget、无 framebuffer。五页均跑通零错误，但性能全面落后 ui1：bar ~90 FPS（vs 112–142）、ring 10、complex 5、image 不到 1 FPS，HEAP 68 KiB。它赢在 PSRAM（无 framebuffer、精确脏区），输在 buffered renderer 的逐行程窗口推送开销（7 KB 脏数据也要 9.3 ms）和 CustomCanvas 只有填充/文字原语、没有 blit。试作结束后已烧回 ui1，代码留在工作区未提交。

## 8. 还剩什么没做

| 项 | 状态 |
| --- | --- |
| QSPI 异步 DMA 刷屏 | 未做。当前是 64 B 分块阻塞半双工，异步化需重写 surface 刷屏路径（高风险，mirui 侧 plan B2） |
| `visible` 改条件渲染 | 未做。隐藏页跳绘制但绑定仍求值，收益未测前不动刀 |
| 环形图 Path 复用 | 未做。ring 页每帧 `Path::new()`（4 象限每帧 4 条），只影响 ring 页 |
| rwtext/IRAM 热点段 | 不可行。内部 HEAP 99/100 KiB 已满，没有 SRAM 余量；先减常驻占用才谈得上 |
| mirui collect/seed 全树走查 | 框架层剩余大头（每帧约 2–3 ms），需要子树脏标记剪枝设计，属高风险区 |

## 复现要点

```powershell
# 编译参数在根 Cargo.toml [profile.release] opt-level = "s"（fat LTO 原已开）
# 烧录：DIO 80MHz（QIO 在本板开机死循环，勿用）
powershell -File scripts/flash-switch.ps1 mirui   # 或 slint / eg
espflash flash -p COM3 --flash-size 16mb --flash-mode dio --flash-freq 80mhz target/xtensa-esp32s3-none-elf/release/<elf>
# bar 开机需临时关 test_image（mirui: app/src/model.rs；slint: dashboard.slint；eg: app-eg/src/ui.rs），测完恢复
powershell -File .omc/scripts/readport.ps1 -Seconds 16
```

本轮结论汇总：**-Os 与"诊断关"是最便宜的两个大额增益；poke/permille 的收益取决于框架固定成本占比；节拍让出必须给 sampler 留口；flash 模式在默认帧率段不影响 FPS**。四套固件的差距在编译统一后重新收窄为"框架固定成本 vs 裸渲染"的差距——eg/slint ~290 FPS 的墙和 mirui 78/142 的墙，分别在刷屏带宽和框架走查上。

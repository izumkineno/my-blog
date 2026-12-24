---
title: "ESP32-S3 SD 卡折腾记：从手写 DW_MMC 到 embedded-sdmmc SPI"
published: 2026-12-24
description: "一块 Waveshare ESP32-S3-Touch-LCD-1.85C、两张卡、先手写 DW_MMC 寄存器驱动踩满六个坑并被楔死问题逼到墙角，再去官方 Rust 生态查无此案，最终换到 embedded-sdmmc 的 SPI 驱动并完成多卡 + 热拔插验收。含焊盘级取证、CMD58 插曲、10MHz 重 acquire 翻车修复与完整验证矩阵。"
tags:
  - ESP32
  - Rust
  - SD卡
  - DW_MMC
  - embedded-sdmmc
  - esp-hal
category: 嵌入式与硬件
lang: zh_CN
draft: false
---

这篇是 2026-12-24 一整天的 SD 卡折腾复盘。起点是 `esp32-ws-driver-mirui` 里两千行上下的手写 SD 子系统：自己撸 ESP32-S3 的 DW_MMC 控制器寄存器（1-bit 模式，CLK=GPIO14、CMD=GPIO17、D0=GPIO16），自己写 FAT32/exFAT 只读文件系统。终点是把块设备层换成 `embedded-sdmmc` crate 的 SPI `SdCard` 驱动，手写 FAT 层原样保留——在两张卡、十几次启动/烧录/热拔插中零楔死，MP3 流播放、目录浏览、30 秒 liveness 轮询全部正常。

结论先行：DW_MMC 路径不是写错了，而是这条路径上每一个主机侧怪癖都真实存在且大多静默失败；真正压垮它的是「复位中途读卡 → 卡内部闩锁 → 只能真断电恢复」这个与驱动无关、连官方 IDF 固件都中招的物理问题。换到 SPI 后端不是因为 SPI 更先进，而是它绕开了全部 DW_MMC 主机坑，并用 crate 里久经验证的 SdFat 式 acquire 序列替代了我们逐个对表 IDF 的手写复刻。

## 一、手写 DW_MMC 的由来与踩坑链

项目起步时钉的 esp-hal 1.1.1 没有 SDMMC 外设驱动（官方驱动 2026-07-09 才由 PR#5760 合并进 main，这一点后面第三节细说），所以 `src/drivers/sd_card.rs` 是寄存器级移植：先移植 esp-hal main 上 PR#5760 的序列，再发现与官方 ESP-IDF v5.5 的初始化路径（`sdmmc_host_init_slot` → `sdmmc_card_init`：CMD52 → CMD0+SEND_INIT → CMD8 → CMD5 → CMD55/ACMD41 → CMD2/3/9/7 → CMD16 → ACMD51 SCR → CMD13 → 20MHz）有结构性差异后，逐项对表改成「IDF 复刻」。下面六个坑每一个都以「卡完全静默、日志只有超时」的形态出现，定位全靠焊盘采样和读寄存器回读：

| # | 现象 | 根因 | 修法 |
| --- | --- | --- | --- |
| 1 | CMD8 静默，卡钟实测只有 ~88kHz | SDMMC 时钟源 `clk_sel=1` 选 PLL160M，但 CPU PLL 没开时回落到 XTAL 路径 | `CpuClock::max()` 开 PLL（实测 88kHz → 399kHz） |
| 2 | 全部命令无响应，代码编译干净 | GPIO matrix 常量输入编码错：`func_in_sel_cfg` bit7 清零时选信号编号、bit6 取反；卡检测/写保护/卡中断三个常量输入写成真引脚编码 | CD=`SIG_CONST_ZERO(0x3c)`、WP=`SIG_CONST_ONE(0x38)\|(1<<6)`、INT=`SIG_CONST_ONE` |
| 3 | DW_MMC 寄存器写不进，CLKDIV/CLKENA 读回全零 | `sdio_host_rst` 上电即 asserted，核心寄存器被复位锁住 | 清 `PERIP_RST_EN1` bit7（不打复位脉冲），再编程时钟 |
| 4 | CMD8 在焊盘上逐位正确、时钟 398.8kHz 实测正常，卡零响应 | 前三项叠加 + CMD0 未融合 SEND_INIT（IDF `make_hw_cmd` 对 CMD0 置 `send_init=1`，80 个前导时钟与帧融合且不等完成） | CMD0 融合 SEND_INIT + 20ms 静置 |
| 5 | ACMD51/ACMD13 失败或容量读错 | ① CMD55 参数须 `rca<<16` 非 0（ACMD41 在 RCA 存在前才用 0）；② DW_MMC 136-bit 响应字序 RESP0 为最后字，CSD 字节序反了也能解析出「像样但错误」的容量（11693MiB vs 真值 30436MiB） | CMD55 带 RCA；CSD 按 `b(i)=csd[3-i/4]>>(24-8*(i%4))` 取字节，并与 FAT 空闲空间交叉核对 |
| 6 | IO 卡误判、楔死后报 `Acmd41Illegal` | DW 控制器在卡静默时回 CMD_DONE + RESP0=0，CMD5 假阳性 | 按 IDF `sdmmc_init_io`：仅 OCR[30:28]≠0 且 OCR[27]==0 才判 IO-only |

走通后的数据通路是 PIO FIFO 同步轮询（不用 DMA、不用中断），20MHz 1-bit 读扇区，FAT 挂载、列目录、MP3 解码流播放全部正常。直到楔死问题出现。

## 二、楔死：与驱动无关的物理闩锁

症状：某次烧录/复位之后，串口持续报 `sd=none:Acmd41NeverReady`，5 秒探测重试永远不恢复，卡在电脑上完好。按排查顺序做了三件互相独立的事：

1. **焊盘取证**：采样 GPIO17（CMD），CMD55 帧逐位完整上焊盘、约 585 个 CLK 边沿、CLOCK 寄存器正确，但响应窗口 CMD 保持高电平、RESP0=0——卡在导线上真静默，不是接收路径或采样相位问题。
2. **官方 A/B**：把官方 Waveshare ESP-IDF demo 的 ELF 用 espflash 直刷进同一楔死状态的板子，结果一模一样：`sdmmc_init_ocr: send_op_cond (1) returned 0x107 / ESP_ERR_TIMEOUT`。我们的初始化序列此时已与 IDF 逐字节对齐，但官方固件同样失败——没有「官方独有恢复操作」。
3. **真断电验证**：拔 USB 且 SW1 关 10 秒再上电，两边固件立刻识别。且发现一个关键陷阱：**只关 SW1 不拔 USB 不算断电**——USB 5V 经 LDO 持续给卡轨供电，卡状态跨 MCU 复位/烧录保持。很多「官方能认、我们的不能」的假对照，都是测试时恰好拔过 USB。

软件侧试过的恢复手段全部无效（都在楔死态实测过）：CMD0×3、CMD12、25ms 自由时钟、100kHz×200ms 慢时钟排空（约 20000 时钟）、整机 host 全量重初始化（SYSTEM 脉冲 + CTRL 复位）、CMD52。楔死入口未能单独复现，推测是 MCU 复位/烧录发生在扇区读中途，卡停在数据态且只认期望时钟；本板没有 SD 电源控制脚（TCA9554 的 EXIO_PIN4 只是 1-bit 模式的 SD_D3 选择位），固件无力自救。

最终落地的缓解（已在 DW 路径上）：探测失败即停卡钟、每次探测全量 host 重初始化、失败升级为「慢时钟排空 + CMD12 + CMD0」再试一轮、liveness 读从 5 秒降到 30 秒（每个周期读本身就是一次「复位中途」窗口）。这些降低暴露，但不根治。

:::warning
「SW1 关了为什么卡还没断电」和「刷了官方固件为什么也读不到」是同一个答案：USB 不拔，卡轨就不断电。判断楔死前先做一次真断电（拔 USB + SW1 关 10 秒），且在断电前不要反复烧录——每次烧录都是一次中途复位，只会延长楔死。
:::

## 三、去官方 Rust 生态找同类问题：查无此案

楔死定性后第一个问题是：官方 Rust 生态有人遇到过吗？三路并行检索（esp-hal 官方仓、embedded-sdmmc 通用生态、社区裸机移植帖），逐条打开核实：

| 来源 | 发现 |
| --- | --- |
| esp-rs/esp-hal | PR#5760「SDMMC/SDIO host」2026-07-09 合并（50 commits，ESP32/S3/P4 初始驱动），进 1.2/1.3 的 `unstable` feature；`peripheral:sdmmc` 标签 open 仅 3 条（#6774 特性完整性 tracking、#6572 P4 LDO4 假设、#6518 UHS-I），无一为楔死/CMD8 类 bug。关键背景：#6774 明示 **HIL 硬件测试只在 ESP32-P4 跑过，S3 没有**——驱动五个月大、S3 路径未测，「没报告」是覆盖缺口，不是问题不存在 |
| esp-hal 相邻 PR | 唯一直接命中「初始化命令超时/冷启动轮询」的 [PR#6519](https://github.com/esp-rs/esp-hal/pull/6519) 仍 open 未合并（给 CMD0/8/55/ACMD41 加 response-timeout 重试 + cold-boot heartbeat），且只在 P4 板实测；[PR#7033](https://github.com/esp-rs/esp-hal/pull/7033) 已合并的 pin-drop 断电循环处置明确写「仍需板级代码配合」——官方同样没有板内自恢复语义。PR#6519 评论里作者对 1.8V 锁存卡的结论也是「only a power cycle」 |
| embedded-sdmmc（rust-embedded-community） | 仓内只有 SPI `BlockDevice` 实现，SDMMC host 在下游仓外；无楔死报告。可用教训三条：[PR#65](https://github.com/rust-embedded-community/embedded-sdmmc-rs/pull/65) CMD0 前别盲等 idle、超时就 flush 0xFF（SdFat 式）；[PR#249](https://github.com/rust-embedded-community/embedded-sdmmc-rs/pull/249) CMD55 后等 idle gap 再 ACMD41（修了 SanDisk Ultra 64GB 回归）；[#253](https://github.com/rust-embedded-community/embedded-sdmmc-rs/issues/253) open：ESP32-S3 热插后可能把 A 卡缓存写进 B 卡（我们只读场景无此风险） |
| 官方 IDF C 生态（决定性证据） | [esp-idf#11438](https://github.com/espressif/esp-idf/issues/11438) 仍 open，2023 年报告与楔死逐字重合：「系统重上电或软复位后，卡有概率不响应，`send_op_cond (1) returned 0x107`」；官方 sdspi example README 的 Troubleshooting 原文写明「reset the ESP board or host controller without power-cycling it … the card may remain in its previous state」；#14000 中 IDF 维护者直接建议「add a mosfet. I recommend power cycling your sd card after every boot」 |

还有一条必须记的反证警告：IDF#12986 同样报
0x107、同样「SPI 能用 SDMMC 不能」，最终根因是外部 3.3V
供电不足——**同症状不同根因**。我们能把楔死与供电/TX
问题分开，靠的是焊盘采样（TX 逐位对、时钟实测正常、
零响应边沿），外部报告普遍没做到这一步。

:::tip
「官方仓里没有这个 issue」在新驱动上几乎没有信息量：先看驱动年龄和 HIL 覆盖。esp-hal SDMMC 五个月大、S3 无硬件测试，无报告是预期结果；同一物理问题在 IDF C 生态躺了两年还有 open 单，才是真实的先验。
:::

## 四、路线选择：SPI 整栈替换

确认楔死无软件解后，摆在面前的是三条路线（选型时已与人确认）：

| 路线 | 内容 | 代价 |
| --- | --- | --- |
| A. SPI 整栈 | `embedded-sdmmc` 的 `SdCard`（SPI）替掉 DW_MMC 驱动 + 我们的 `sd_fs` | CS 只能经 I2C 扩展器且运行时 I2C 归触摸；须处理 400kHz 初始化时钟与变速 |
| B. 留 DW_MMC 换 FAT 层 | 手写主机实现 crate 的 `BlockDevice`，`sd_fs` 换 `VolumeManager` | 手写驱动还在，楔死照样在；且 `VolumeManager` 无 exFAT |
| C. 官方 esp-hal sdmmc + embassy sdio + embedded-sdmmc | 全上游栈 | 改动最大；本板 14/17/16 引脚在官方 S3 Slot 表内的支持未核实；DMA 需 bounce buffer |

选 A，实验在 ovnfs 隔离副本 `sd-embedded-exp` 里做（主树未提交改动不碰）。关键设计决定两个：

- **CS 常低**：SD 卡的 CS（DAT3）在本板只能经 TCA9554 扩展器，而运行时 I2C0 已移交给触摸驱动。解法是开机初始化内发完 74+ 时钟前导后把 CS 拉低不再动——crate 的 `card_command` 每条命令前都 `wait_not_busy` 轮询 0xFF 空闲字节（CMD0/CMD12 除外），字节流靠空闲字节同步，CS 边沿冗余。实测成立。
- **只换块设备层**：`SdProbe::{probe, read_sector, stop_card_clock}` 接口不变，`sd_fs` 的 `BlockDev` trait 实现改到 SPI 后端。crate 的 `VolumeManager` 不引入——它只支持 FAT12/16/32、没有 exFAT，500G 卡和现有浏览器/MP3 代码都建立在手写 `sd_fs` 上（挂载、目录游标、文件流读），换上层等于重写且丢 exFAT。

接口层踩的三个小坑也记录一下：embedded-hal 1.0 的 `SpiDevice` 用 `ErrorType` trait 而非关联 `Error` 类型（且 `Operation` 没有 `SetCs` 变体，延时是 `DelayNs`）；esp-hal SPI 模式常量写作 `Mode::_0`；运行时变速走 `Spi::apply_config`。

## 五、CMD58 插曲：卡在 CRC 与一堵看不见的墙

SPI 后端第一次上板，probe 失败序列是这样的：

```text
[SDSPI] num_blocks err: CantEnableCRC
→ 关 CRC (AcquireOpts.use_crc=false) 后：
[SDSPI] num_blocks err: Cmd58Error
```

CMD0 已通（卡有响应）、CMD8/ACMD41 已过，只卡在 CMD58（读 OCR）返回非零 R1。CRC 那个是真问题：这条板卡路径上 CMD59 使能被拒，而卡上电默认 CRC off，关闭后数据完整性靠物理层——决定关。CMD58 则必须定性：是 crate/CS 的锅，还是卡状态的锅？

按「先绕过被测对象」的原则写了一段裸 SPI 诊断（绕过 crate 手发 CMD0/CMD8/CMD55/ACMD41/CMD58，打印每步 R1 与附加字节），结果：

```text
[SDDIAG] CMD0  r1=01
[SDDIAG] CMD8  r1=09  extra=[ff, ff, ff, ff]
[SDDIAG] CMD58 r1=05  ocr=[ff, ff, ff, ff]
[SD] card detected: 30436 MiB free Some(30419)
```

读法：卡在 SPI 入口的 CMD0 立刻回 idle——楔死在 DW 模式的卡被 SPI 模式入口重置了状态机（这也解释了为什么「刚刚还读不到、刷上 SPI 版突然就好了」）；紧接着 CMD8/CMD58 非法码说明卡刚入口还没落稳；诊断里 100 轮 ACMD41 跑完后，crate 正式 acquire 一次通过。定性：CMD58 失败是卡首次进入 SPI 模式时内部初始化未落稳的症状，卡真断电（POR）后在第二张卡上冷入口一次成功，证明非库兼容问题。这个诊断代码没有进主树（落地时已删），但它值回票价：把「库能不能用」从猜测变成了可重复的证据。

## 六、热拔插翻车：10MHz 下永远重连不上

多卡测试中插入第二张卡（500G，POR 开机）一次成功，证明冷入口没问题。接着测热拔插：通电拔卡、停 5 秒、插回。第一版 SPI 固件表现为：拔卡后正确报无卡，但插回后永远 `CardNotFound`，点进 SD 页像卡死一样。

根因是时钟纪律：SD 规范要求初始化阶段 100–400kHz，我们的 `probe()` 成功后把总线升到 10MHz，此后每次重试探测都还在 10MHz 发 CMD0——POR 新卡在超频下根本不响应初始化帧。修复是每次 acquire 前先把总线降回 400kHz（`set_slow`），成功后再升速（`set_fast`）。修复后完整日志闭环：

```text
[SD] card lost (liveness check failed)
[SD] card detected: 30436 MiB free Some(30419)
```

之后连续多个 30 秒 liveness 周期稳定，uptime 171 秒仍在正常报 `sd=30436MiB`。

:::caution
「进 SD 页卡死」这类表象很容易被归因到页面代码，实际根因在时钟状态机：页面进入会同步触发探测，10MHz 下的 acquire 反复失败（crate 默认 50 次 CMD0 重试带延时）堵住主循环。状态类 bug 先看日志里的时间分布，再猜页面逻辑。
:::

## 七、多卡与全功能验收矩阵

| 卡 | 开机识别 | 冷入口 acquire | 热拔插 | 附带验证 |
| --- | --- | --- | --- | --- |
| 卡1 30GiB FAT32 | ✓ `30436 MiB free Some(30419)` | ✓ | ✓ 多周期 | MP3 流播放 ✓（87 帧解码零错误）、liveness ✓ |
| 卡2 500G | ✓ `488960 MiB free Some(300547)` | ✓ 一次成功 | 未单测（同机制） | 挂载/空闲读取 ✓ |

SPI 路径下十几次启动、烧录、热拔插零楔死；同期 DW_MMC 路径多次楔死。速度账：SPI 10MHz ≈ 1.25MB/s，约为 DW 20MHz 1-bit 的一半——浏览和 128kbps MP3 流无感，大文件拷贝场景会慢一倍。

## 八、落地与分工

最终形态（2026-12-24 提交进主树，commit `87310db327`）：

| 层 | 实现 |
| --- | --- |
| SPI 总线 | SPI3（CLK14/DI17/DO16，Mode0），`board.rs` 初始化 |
| 片选 | EXIO SD_D3 初始化时拉低常低 |
| SpiDevice 适配 | `SdSpiDevice`（变速、DelayNs 转发） |
| 卡协议 | `embedded-sdmmc::SdCard`（crate，CRC 关） |
| 块接口 | `SdProbe` 实现 `sd_fs::BlockDev` |
| FAT 文件系统 | 手写 `sd_fs`（FAT32+exFAT，未动） |

同日另一个小尾巴：开机后要一两秒才能读到卡，账算下来大头不在探测——bootloader 加载镜像约 0.1 秒，`probe` 本体固定开销只有 CMD0 后 20ms 与每 10ms 一次的 ACMD41 轮询（等卡内部就绪，几十毫秒起），面板 120ms + 初始化流延时、LCD/触摸复位各 60ms、PSRAM 初始化才是大头；楔死失败路径则要走两轮完整 init + 200ms unwedge，所以「没卡时显得更慢」。优化入口是把探测提前到面板初始化之前与之重叠。

## 九、方法论小结

1. **症状必须落到信号层定性**。驱动日志里的超时是症状不是根因；焊盘采样（TX 逐位、时钟频率、响应窗口电平）是把「卡死了」和「我们发错了」分开的唯一手段。
2. **同症状不同根因是常态**。0x107 在一个案例里是供电不足、另一个里是真楔死；不做信号级区分就会拿错药方。
3. **无报告 ≠ 无问题**，尤其当驱动年轻、硬件测试缺位时。先查 issue 年龄与 HIL 覆盖，再决定先验。
4. **坑在责任域里消失才算消失**。DW_MMC 的六个坑大多是主机原语层问题；换到 SPI 后它们结构性不存在，而不是被逐个修好。选型时先问「这条路的坑属于谁、还在不在」，比「哪条路代码更新」更重要。
5. **软件救不回硬件状态时停手换路径**。楔死试遍六种软件恢复全无效后，正确动作是承认板级限制（无卡电源脚）、记录真断电规程、把精力转到换协议路径；继续在驱动里加恢复分支只会增加回归面。
6. **隔离副本做破坏性实验**。整个 SPI 切换在 ovnfs 副本里完成（含推倒重来的自由度），主树只在验收通过后落码；实验失败过两次（CRC、CMD58、10MHz 重连是第三次），主树全程可回滚。

保留风险三条：CRC 关闭存在静默数据损坏的理论风险（本次全量读零错误）；SPI 模式在 IDF 生态也有楔死报告，本次零楔死是观察结论不是保证；样本只有两张卡，混品牌 SD1 老卡未测。卡侧若再现楔死，恢复规程仍是真断电（拔 USB + SW1 关 10 秒），固件侧无解——根治方法是给卡座 VCC 加一颗 MOSFET 由固件控制上下电，这是本文唯一留给硬件的尾巴。

全部原始日志、寄存器级对照与移植细节保存在固件仓库 `docs/sd-dwmmc-pitfalls.md` 与 `docs/sd-embedded-sdmmc-spi.md`。

:::tip
一句话 takeaway：手写驱动踩的坑大多不在「写得对不对」，而在「这条协议路径的主机怪癖有多少」——SPI 用最笨的字节流绕开了整类问题，CRC 与时钟纪律是仅剩的两个需要显式管理的部件。选协议层时，数怪癖比比性能。
:::

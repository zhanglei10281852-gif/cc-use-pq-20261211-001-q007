# 水站光谱采样取证
交班工程师可以用同一份本地捕获重建仪表开机、同步、通道采样和采样关闭的过程。报告区分完整、取消、中断、读数不合格和未结束的窗口。报告中的两项读数是台架用代理量。
## 运行
使用 Node.js 22.23.4 和 npm 10.9.9。项目仅用 Node 内置模块。
```sh
npm test
npm run build
npm run acceptance
node samples/bench.mjs /tmp/spectrometer-bench
node bin/station-trace.mjs --help
```
`scan` 接收捕获、校准清单和案件目录。每次提交一代检查点。指定事件数可以分段办理，之后用相同输入继续。完整案件再次扫描返回同一提交。默认考察最新代，`report`、`audit`、`explain`、`witness` 可以用 `--generation` 查历史。 `compare` 显示两代之间新增的字节区间、丢失、开机变化及采样结论。
`report` 给出整案摘要。 `explain` 以十进制开机号和采样号组成的 `boot:cycle` 展开某次采样的通道证据及关闭原因。 `audit` 从任意字节偏移列出相交的第一个记录及其后记录，使用返回的 `continuation` 翻页。 `witness` 需要原捕获，核对采样点及其时钟锚在原始字节中的位置、摘要与 ADC 数据。 `verify` 需要原捕获和清单，对全部已提交代从头重放并核对。
捕获上限 8 MiB，案件单次捕获最多 20,000 个取证事件，每案最多 256 代，每代最多 32 MiB。案件目录位于支持硬链接的本地文件系统。Linux 上提交会同步文件与目录。案件快照做内容校验与重放，持有原捕获和校准文件才能对数值归属完成独立验证。
## 二进制协议
字段均为小端。每帧以 ASCII `SPTR` 起始，接版本 u8、类型 u8、负载长度 u16、开机号 u32、序号 u32、原始毫秒计数 u32、负载，最后是 CRC-32/ISO-HDLC u32。校验范围从版本字节到负载末尾。版本为 1，负载最多 256 字节。证据偏移是从文件开头计算的半开区间。帧边界恢复会记录坏候选及跳过的字节。校验通过但无法理解的帧保留实际边界。
| 类型 | 有序负载字段 |
| --- | --- |
| 1 BOOT | 设备 u32、板卡 u16、固件 u16 |
| 2 SYNC | UTC 微秒 u64、不确定度微秒 u32 |
| 3 BEGIN | 窗口 u32、校准版 u16、曝光微秒 u32、通道数 u8、亮采重复数 u8 |
| 4 ADC | 窗口 u32、采样序位 u8、通道数 u8、各 ADC u16 |
| 5 SEAL | 窗口 u32 |
| 6 CANCEL | 窗口 u32、原因 u8（1 人工、2 光源联锁、3 电源切换） |
| 7 SHUTDOWN | 空 |
同一捕获来自一台设备。开机标签在本文件内不可复用，窗口号在所在开机内不可复用。滑过 32 位边界时仍按前向距离判断，只接受小于半圈的推进。精确重送按最后一帧判定。丢帧和弃用字节打断正在采样的窗口并使当前时间锚失效。校验通过的同序号冲突打断窗口。不同启动周期重新建立 UTC 证据。可信时间最长延伸 900 秒并增加 50 ppm 的计时不确定度。跨锚的窗口报告会单独标明。
## 采样和校准
校准清单由 `schema: 1` 和 `revisions` 组成。每个版本声明设备号、板卡号、适用固件闭区间、校准版本、通道定义和质量阈值。通道按物理顺序排列，包含波长、两项代理量响应、权重和饱和界。示例可以由台架脚本生成。测量先有同窗口遮光读数，随后是 1–5 组顺序亮采，再由封口帧确认。拟合以 1000 微秒曝光为参照。所有设置、帧内容和估计值只适用于自带的合成台架。
## 站点接管与并行试采
换记录器时两台机器从相同开机号和采样号重新计数，单写 `boot:cycle` 在并行段无法区分来源。站点案件把每台设备各自的单设备案件、校准清单和原始捕获作为独立 `source` 保管，再叠加只增不改的交接时段登记表。设备级证据（原始开机、周期号、通道字节、光谱结论）仍由各自的单设备案件生成，站点层不合并两台记录器的状态。
站点案件目录下每代写一个 `station-NNNN.json`，设备案件保存在 `sources/<id>/`。站点提交会核对每个来源的检查点哈希、输入身份和设备号，并拒绝同设备重叠的交接时段；已确认条目不可改写，待确认条目只能翻转为已确认。
```sh
node samples/handover-bench.mjs /tmp/handover-bench
node bin/station-trace.mjs station-ingest --station <dir> --source old --capture <old.capture> --calibration <old.json>
node bin/station-trace.mjs station-ingest --station <dir> --source new --capture <new.capture> --calibration <new.json>
node bin/station-trace.mjs handover-register --station <dir> --source old --start <utc-us> --end <utc-us> --confirmed
node bin/station-trace.mjs handover-register --station <dir> --source new --start <utc-us>
node bin/station-trace.mjs coverage --station <dir>          # 并行试采中途：新机时段仍待确认
node bin/station-trace.mjs handover-confirm --station <dir> --handover <id>
node bin/station-trace.mjs coverage --station <dir>          # 登记新接管时段后重新出表
```
交接时间为十进制 UTC 微秒，`--end` 省略表示开放时段。某窗口只有在“完整曝光范围”按两端各自的时钟不确定度保守外扩后，仍整体落在本设备某条**已确认**时段内，才计入 `official` 正式覆盖。其余读数分桶且全部可沿来源追溯：
- `trial` 可追溯试采：读数本身可用，但归属尚未确认（`handover-unconfirmed`）、窗口骑跨交接边界（`boundary-straddle`）、落在已登记时段之外（`no-registered-period` / `outside-responsibility`）或时间锚不满足正式归属（`timing-unbounded`、`anchor-changed`）。
- `excluded` 无有效覆盖：读数被质量判退（`reading-rejected:*`）、窗口取消或中断、窗口未结束，或两台设备对同一段曝光同时提出正式覆盖（`conflicting-official-claim`）。
`coverage` 同时给出按微秒切开的 `segments` 时间轴（`official` / `trial` / `gap` / `conflict`）和 `gaps` 缺口清单；相邻同状态区间合并，正式覆盖出现缺口时表如实断开，试采窗口仍保留来源、捕获哈希和字节偏移。冲突条目附两台设备各自的捕获哈希与 BEGIN 偏移，可分别核对原始证据。
`station-explain --cycle <boot>:<cycle>` 在同号并存时返回全部持有设备（`ambiguous: true`），加 `--source` 可定位单一来源；每条匹配带原捕获哈希和设备号，旧工单里的旧采样键因此仍能查到原设备和原字节。`station-witness` 必须带 `--source`，再用该设备的原始捕获核对帧字节、摘要与时钟锚。`station-verify` 重放站点链和各来源案件，提供对应捕获与清单时还会从头复算数值证据。



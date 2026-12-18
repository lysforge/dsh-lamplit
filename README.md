# 灯下 · Lamplit

<img src="assets/banner.svg" alt="灯下 Lamplit" width="100%">

<img src="assets/demo.gif" alt="灯下 30 秒演示：扫码同步微信读书 → 打开一本书 → 划词问 AI → 存成笔记" width="100%">

<p align="center"><sub>30 秒：扫码同步微信读书 → 打开一本书 → 划词问 AI → 存成笔记（界面示意，按最终实现绘制）</sub></p>

**One quiet shelf for WeChat Reading, GitHub book repos and your own files — inside [DeepSeek Harness](https://github.com/deepseek-ai).**

[![npm](https://img.shields.io/npm/v/dsh-lamplit?color=c9603c)](https://www.npmjs.com/package/dsh-lamplit)
[![test](https://github.com/lysforge/dsh-lamplit/actions/workflows/test.yml/badge.svg)](https://github.com/lysforge/dsh-lamplit/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-f2c987)](LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D22-5b8f4e)

灯下是 DeepSeek Harness 的一个读书插件：**一个书架 + 一个沉浸式阅读器**，把你散在三处的阅读收进同一盏灯下。

- **微信读书** —— 扫码登录你自己的账号，书架、目录、正文、书城搜索都在插件里，不跳浏览器
- **GitHub 书库** —— 填一个 `owner/repo`，把它里面的 PDF / EPUB / TXT 当书架用
- **自己的文件** —— Markdown / TXT / EPUB / PDF 直接导入；扫描版 PDF 走页面渲染，不硬抽文字

> 名字取自「灯下夜读」。不推送、不社交、不做阅读排行，只负责让一本书在你面前摊开。

## 四个页面

> 下方图片为早期设计稿。当前界面以实际插件为准。

**首页** — 继续阅读、本周阅读、书架概览、微信读书状态、最近在读、最近笔记

![首页](design/home-dark.png)

**书架** — 来源筛选 + 在读/读完 + 排序 + 密度，封面网格 6/4/3/2 列自适应

![书架](design/shelf-dark.png)

**广场** — 左边书源（微信读书 / 番茄小说 / 你的 GitHub 仓库），微信读书 tab 直接搜书城，GitHub tab 列仓库文件（每页 10 个）

![广场](design/plaza-dark.png)

**设置** — 来源（微信读书、GitHub 书库）、阅读默认值、数据（导出/备份/缓存）、关于

![设置](design/settings-dark.png)

## Why another reader

Harness 里已经有聊天、终端、文件系统。读书缺的从来不是「再一个阅读器」，而是这三件事：

1. **书不在一处**：微信读书一个 App、下载的 PDF 一个文件夹、GitHub 上的资料又是一个仓库。
2. **进度记不住**：本地阅读器关掉，下次还得自己找位置。
3. **想留住一句话**：划线要另开笔记软件。

灯下把这三件事塞进一个面板：统一书架、按章记进度（还会读你微信读书那边的云端进度）、选中就能问 AI 并存成笔记。

## 功能

| | |
|---|---|
| 📚 **一个书架** | 微信读书 / 番茄小说 / 本地文件 / GitHub 下载混排，封面网格 + 继续阅读，来源筛选与排序 |
| 🔐 **用你自己的账号** | 微信读书、番茄均扫码登录，凭据只落本机；GitHub 可用 token 提高限额 |
| 🔄 **本机优先的双向同步** | 先保存本机快照，再上传并回读云端确认；位置分歧不覆盖，交给用户选择 |
| 🏪 **广场** | 微信读书书城**真搜索**（搜「基督山伯爵」出 51 条）+ 分类书目；GitHub 仓库按页浏览 |
| 📖 **沉浸阅读** | 四套纸张（纸白 / 米黄 / 夜墨 / 护眼）、衬线限宽、分页与滚动、目录抽屉、工具条自动淡出、键盘翻页 |
| 🖍 **划词 AI** | 选中一段 → 解释 / 补充 / 记笔记 / 复制，走 Harness 当前默认模型 |
| 🗂 **笔记** | 按书分组、跳回正文那一句、导出 Markdown（本书 / 全部） |
| 📄 **导入** | Markdown、TXT、EPUB（自研 ZIP + OPF/spine）、PDF（文字层则排版，扫描件则页面渲染） |
| 📊 **统计** | 今日 / 本周 / 总计 / 连续天数 / 读完，7 天柱状图，数据只在本机 |
| ⚡ **不重复拉取** | 分类书目 30 分钟缓存、仓库目录 5 分钟缓存、前端会话缓存，切页签不再重拉 |
| 🎯 **零依赖** | Host 与 Client 都是纯 JS：PDF 抽取、EPUB 解析、二维码渲染全部自己实现 |

## 支持矩阵（实话实说）

| 能力 | 状态 | 说明 |
|---|---|---|
| 微信读书 · 书架/目录/正文 | ✅ | 扫码后自动同步书架；打开书时按需拉目录，正文懒加载并缓存 |
| 微信读书 · 进度双向同步 | ✅ | 本机保存后上传章节 + 字符偏移，**回读 chapterUid/chapterOffset 一致才算确认**；阅读时长只读，始终以 `rt=0` 上报进度 |
| 微信读书 · 划线/想法回写 | ✅（有坐标保护） | 带可验证云端 `range` 的本地划线和想法可上传；没有可靠坐标的只留本机。云端删除走待确认墓碑 |
| 微信读书 · 评论区写入 | 仅读取 | 热门划线、公开书评与想法回复可读；发布评论/回复尚未验证，不宣称支持 |
| 微信读书 · 书城搜索 | ✅ | 搜索页在**不带 Cookie** 时才是服务端渲染的完整结果（带 Cookie 会返回空壳） |
| GitHub 书库 | ✅ | 列 PDF/EPUB/TXT/MD，支持 `owner/repo#子目录`、Git LFS、可选 token；单文件上限 120MB |
| 本地 Markdown / TXT | ✅ | 按标题 / 「第 X 章」切章 |
| EPUB | ✅ | 自研 ZIP + OPF spine + XHTML → 块，目录取 nav/ncx |
| PDF · 有文字层 | ✅ | 零依赖抽取（Flate + Tj/TJ + ToUnicode CMap），可划词 |
| PDF · 扫描/影印 | ✅ 页面渲染 | 标记为「影印」，用浏览器内置 PDF 渲染器显示原页面，不能划词 |
| 番茄小说 · 公开阅读 | ✅ | 推荐、近期更新、作品目录、公开章节与试读始终可用，不需要登录。 |
| 番茄小说 · 账号与书架 | ✅ | 番茄 / 抖音扫码登录；账号书架读取、加入、移除；本机导入与账号书目分开管理。 |
| 番茄小说 · 段落级进度双向同步 | ✅ | 用 saas `start_container_index` 写入段落号，回读 `paragraph_id` 确认；无段落的旧数据不冒险写 0 |
| 番茄小说 · 段评与回复 | ✅（自己的） | 本地想法可发布为段评，回复与楼中楼带云端编号同步；可拉回当前账号自己的段评并去重。点赞仅展示计数 |
| MOBI / AZW3 / KFX | ❌ | 亚马逊私有容器，先用 Calibre 转 EPUB |

## 安装

**在 Harness 里装（推荐）**

```
插件（Plugins）→ 安装 → 输入 dsh-lamplit
```

或者命令行（npm 上是 `dsh-lamplit`，带 SLSA provenance）：

```bash
dsh plugin --profile web add dsh-lamplit
```

**装不上 npm 时用 Release 附件**

```bash
dsh plugin --profile <profile> add https://github.com/lysforge/dsh-lamplit/releases/download/v0.1.3/dsh-lamplit-0.1.3.tgz
```

**从源码装**（开发用）

```bash
git clone https://github.com/lysforge/dsh-lamplit.git
cd lamplit
node --test test/*.test.mjs
```

然后在插件页用「从本地目录安装」选中这个目录。

## 第一次用

1. 在「灯下」顶栏点 **导入**，或把 Markdown、TXT、EPUB、PDF 拖进书架。导入成功后会自动打开。
2. 想读微信读书：**设置 → 来源 → 微信读书 → 用微信扫码登录**，扫完自动同步书架；阅读后打开笔记抽屉点「同步进度 / 同步批注」。
3. 想读番茄：**设置 → 来源 → 番茄小说 → 用番茄 / 抖音扫码登录**，登录后同步账号书架并开启段落进度与段评同步；不登录也能看公开推荐与试读。
4. 想找免费书：**广场 → 微信读书**搜书名，或 **设置 → GitHub 书库 → 管理**里加一个仓库，回广场按页浏览、点「下载」。
5. 点开任意一本开始读。选中正文任一段，浮出工具条：解释 / 补充 / 记笔记 / 复制。

## 阅读操作

- 按 **T** 打开目录，输入章节名或章号，按回车跳转。按 **S** 调整纸张、字体、行距、每行字数和翻页方式。设置对所有文字书籍生效。
- 分页时可左右滑动、点击翻页箭头，或按 **PageUp / PageDown**。空格向后翻，**Shift + 空格** 向前翻。滚动模式下左右方向键切章。
- 点击底部进度条可跳到章内位置。进度按章节等权计算，切换排版后会按原比例定位，分页时取最接近的一页。
- 选中文字即可记笔记。按 **N** 查看笔记并跳回原文。按 **Esc** 关闭面板，再按一次退出阅读。
- 影印 PDF 使用浏览器自带的缩放和翻页控件。

### 灯下伴读

划词和伴读共用 DSH 的默认模型、服务商与推理强度，直接使用宿主已有的授权。切换 DSH 默认模型后，下一次请求立即生效，无需在灯下另配模型或密钥。

在文字阅读器右上角点星光按钮，或用以下快捷键。

| 按键 | 用法 |
| --- | --- |
| A | 向默认模型提问、回顾前情、查看人物关系。点回答里的编号或关系连线跳回原文。 |
| / | 搜索本书正文。结果显示实际检索的章节数，同一段的多次匹配分别列出。在线书只检索已有缓存。 |
| B | 标记当前段落、查看书签和跳转历史。阅读器上方的回退箭头可以回到跳转前的位置。 |
| S | 开关连续滚动与预加载。接近章末时准备下一章，在滚动模式下可以接着往下读。 |

- 选中文字后先选颜色，再点划线。书签保存在本机。跳转历史只保留本次阅读的最近 40 个位置。
- AI 伴读只在主动提问或生成时将问题和截至当前屏幕的缓存节选发送到 Harness 默认模型。只提供有限片段，跳章后可能包含前面尚未读过的内容。模型仍可能误判或凭已有知识透露情节，请通过引用核对。原有的划词解释、补充功能独立运行。
- 在 **设置 → 同步与备份** 查看各账号同步统计、打开有冲突的书、检查在线目录。新增章节会在书架上标记，可从阅读器跳到新增章节。检查依赖书源返回的章节数量，不提供后台系统推送。
- 导出文件含书目、阅读位置、设置及本机笔记，未加密，请妥善保管。备份不包含正文、登录信息、云端批注缓存和同步队列。恢复仅匹配同一书库及当前账号中的书，按笔记编号去重，只补缺失进度。设置可选恢复。旧版无账号标记的备份仅恢复匹配的本地书籍。恢复的笔记和回复仅保存在本机。

### 阅读记忆与用量

建议使用 Node.js 24。全文检索和伴读需要带有内置 SQLite 和 FTS5 的 Node.js 22.13+（23 系列从 23.4 起）。

- 按 **/** 搜索。首次检索或伴读会在本机建立索引，之后只重建有变化的章节。搜索、翻页和预加载都不会调用模型。
- 按 **A** 打开伴读，在「用量与阅读记忆」查看本书的调用和命中次数。相同位置、正文版本、模型配置、预算和问题可以复用本机结果。可点「重新生成」跳过缓存。每本书最多保留 200 条结果。
- 回顾会参考此前的摘要，人物关系会合并有原文依据的旧关系。两者优先处理新增片段，回退时不会引用后面位置的记忆。跨度过大时只选取预算内的部分内容，可能遗漏情节。
- 设置里的「伴读输入预算」默认约 3000 Token，可调整为 1000 到 16000。预算覆盖提示词、问题和资料，输出另计。用量优先采用 DSH 返回的数据，缺失时单列估算。节省量按复用结果的历史用量估算，实际计费以服务商为准。
- 默认关闭 Agent 访问。在「用量与阅读记忆」中可为当前 DSH 环境授权一本书 30 分钟，范围固定到授权时的屏幕位置，笔记需单独勾选。工具按需返回短摘录、搜索结果、授权位置或已有记忆。工具本身不调用模型，返回内容进入 Agent 对话后仍占上下文。可随时撤销，撤销不会清除已有对话。
- 索引和回答按书源、账号和书籍保存在数据目录的 `reading/` 下，未加密，不随备份导出。「清除本书缓存与统计」会清空回答、阅读记忆和用量，撤销本书授权，保留搜索索引。

## 番茄小说

在 **广场 → 番茄小说** 筛选当前推荐的书名或作者，也可输入数字书号、粘贴 `https://fanqienovel.com/page/书号` 加书。书号与章节号不同。加入后在 **书架 → 番茄小说** 查看。书卡菜单的「检查连载更新」可立即检查新增章节。目录缓存超过一小时后，再次打开本书也会尝试更新。更新失败或新目录缺少旧章节时，保留已有目录。

- 公开推荐、目录、正文试读不要求登录；部分章节依赖官网字体，字体服务不可用时可能出现缺字，引用复制或导出到其他软件时也可能无法正常显示。
- **番茄账号登录**：点击「用番茄 / 抖音扫码登录」。浏览器只跟随官方 HTTPS 跳转并保存会话 Cookie；网页登录同步书架不需要设备签名。凭据不回显给前端，也不进日志。
- **两套书架分开管理**：本地手动加入的书是 `local`，从账号拉回的是 `account`，两边都有是 `both`。云端移除 `account` 书只把它从可见书架隐藏，重新出现在云端可恢复；`both` 退为 `local`，本地书与笔记保留。换号时不同账号的账号书互不可见，本地书独立保留。`POST /lamplit/api/provider/fanqie/shelf-add` 与 `shelf-remove` 负责写入云端书架。
- **段落级进度**：本机保存先写 `book.progress` 和 `sync.json`；有明确 `anchor.block`（段落号）才上传到 `/reading/bookapi/read_progress/upload/v`，用 `progress_pos_info_v2.start_container_index` 而不是只写会失效的 `paragraph_id`。上传后回读 `read_progress/get/v` 的 `item_id + paragraph_id`，一致才标 `confirmed`。缺少段落锚点时状态为 `local_only`，不会把位置写成段首 0。
- **换号与缓存**　本地添加的书可共用正文。每个番茄账号和未登录状态分别保留进度、笔记和同步记录。旧版没有账号标记的纯本地笔记可在退出账号后查看。未读完的章节或分页保留原缓存。
- **段评与回复**：连接账号后，笔记抽屉的「同步批注」会拉回当前账号自己的段评，只发布当前账号明确选择「下次同步时公开发布」的段评和回复。每条回复单独授权。旧本地笔记及「保存到本机」的内容不会自动发布。回执丢失时暂停重发，未能确认的回复需人工核对。已有云端编号的本地与云端副本合并展示。其他读者的段评列表和回复列表由 `GET /lamplit/api/provider/fanqie/comments` 与评论回复接口按需读取；点赞只展示计数。
- 公开读取访问 `fanqienovel.com`；扫码登录后访问该站账号接口；签名进度和段评接口访问 `api5-normal-sinfonlinec.fqnovel.com`。首次需要签名时按公开流程注册一台本机伪设备，设备身份与会话一并保存在 `0600` 的本机状态中，不随响应返回。

## 微信读书同步

1. **读取**：在设置中扫码登录微信读书。打开书籍会读取云端进度、个人划线和想法，无需 API Key；已有独立授权时可读取热门划线、公开书评与想法回复。公开内容不写进个人笔记。
2. **进度回写**：阅读器落盘后，会把当前位置排入同步；笔记抽屉可点「同步进度」立即执行。上传走微信读书 Web 阅读器的 `/web/book/read` 签名协议，`rt` 固定为 0，不伪造阅读时长。HTTP 2xx 不算成功：只有回读 `chapterUid + chapterOffset`（容差 32；原生坐标）一致才标 `confirmed`。不同版本或延迟可能让状态停在「等待云端确认」，本机位置与待同步快照都会保留，下次先对账再决定是否重发。
3. **冲突不自动覆盖**：以最后一次云端确认为基线。只有本机变化时自动上传；只有云端变化（例如手机读到了后面）或双方都变化时进入 `conflict`，在笔记抽屉选择「使用云端位置」或「以本机为准」。选云端采用远端位置且不增加本机阅读时长；选本机才强制提交本地快照。
4. **划线/想法回写**：仅选择「同步划线」或「加入云端同步」的批注，若有可验证的云端章节 UID、`range` 和原文，会以 Base64 `markText` 和获取到的 `bookVersion` 上传；已存在的同项只对账不重复写。缺少可靠 `range` 的本地批注状态为 `local_only`（原因 `coordinate_unverified`），保留本机不猜测坐标。
5. **删除**：删除已同步的划线和想法先在本地隐藏并写入待确认墓碑，再调用云端删除、重新对账确认后才清掉墓碑。云端临时拉取失败不会把待删除项重新显示出来。
6. **读取仍用官方只读授权做补充**：[腾讯官方 Agent Gateway](https://github.com/Tencent/WeChatReading/tree/main/skills)继续提供个人想法与评论读取；Web 会话用于进度与批注写入。评论区发布/回复未验证，能力声明里 `commentWrite/replyWrite` 为 `false`。

授权到期后重新扫码即可继续使用已缓存的内容；主动退出会隐藏关联账号的微信读书书目，同一账号重新连接后可恢复。换号/重连会递增连接代际，旧请求的结果不会写进新账号。

### 同步状态

`pending`（本机已保存，等待上传）→ `submitting`（请求中）→ `confirming`（已提交，等待云端回读确认）→ `confirmed`（云端已确认）。另有 `failed`（明确失败，保留本机与待同步快照）、`conflict`（需要选择）、`local_only`（缺少安全坐标，仅本机）与 `local`（未连接账号）。这些状态保存在 `~/.dsh/lamplit/sync.json`（`0600`），书目摘要只带展示用投影。

## 数据与隐私

- 所有数据在 `~/.dsh/lamplit/`：`state.json`（设置 + 书目 + 凭据 + 番茄设备身份）、`sync.json`（按来源与账号隔离的待同步快照、已确认基线、批注映射与墓碑）、`books/<id>.json`（正文）、`notes.json`、`files/`（影印 PDF 原件）。
- 本地凭据与同步账本权限为 `0600`，内容未加密。已保存的 Cookie、API Key、GitHub token、番茄 `sessionid` / 伪设备身份不回显给前端，仅用于各自服务的请求。请勿分享 `state.json` 或 `sync.json`。
- 没有遥测。开启对应账号同步后，插件仅访问：`i.weread.qq.com` 与 `weread.qq.com`（微信读书阅读数据）；`fanqienovel.com`、`api5-normal-sinfonlinec.fqnovel.com` 与首次签名所需 `log.snssdk.com`（番茄书架、进度、段评）。公开阅读继续访问 `fanqienovel.com` 与 `github.com`。

## 结构

```mermaid
flowchart LR
  UI[client.js<br/>首页 · 书架 · 广场 · 设置] -- 同源 fetch --> API[lib/api.js<br/>/lamplit/api/*]
  API --> Engine[Sync Engine<br/>快照 · 冲突 · 回读 · 重试]
  Engine --> Ledger[(sync.json<br/>按来源 + 账号隔离)]
  Engine --> Store[(~/.dsh/lamplit<br/>state · books · notes)]
  Engine --> Weread[WeRead Provider<br/>扫码 / 书架 / 正文 / 进度与批注读写]
  Engine --> Fanqie[Fanqie Provider<br/>公开阅读 + 账号书架 / 段落进度 / 段评]
  API --> Github[GitHub 书库<br/>tree API · raw / LFS]
  API --> Parser[MD / TXT / EPUB / PDF]
  API --> LLM[Harness llm<br/>划词解释]
```

| 文件 | 作用 |
|---|---|
| `index.js` | Host 入口：把 `/lamplit/*` 挂到宿主 webServer（handler 路由，支持 POST/DELETE） |
| `lib/api.js` | 全部接口：state / import / book / chapter / progress / notes / ai / provider / github |
| `lib/store.js` | 原子写、`0600`、批量入库、按日统计、GitHub 配置 |
| `lib/markdown.js` `lib/txt.js` `lib/epub.js` `lib/pdf.js` `lib/pdf-text.js` | 四种格式解析；PDF 抽取零依赖 |
| `lib/providers/capabilities.js` | 四个来源的统一能力声明（12 个布尔能力 + 精度元数据） |
| `lib/sync/ledger.js` | 账号域同步账本：快照状态、批注映射、墓碑、书架同步记录 |
| `lib/sync/engine.js` | 本地优先同步引擎：单飞任务、账号代际、冲突、回读确认、批注与段评同步 |
| `lib/providers/weread.js` `lib/providers/weread-write.js` | 微信读书读取与 Web 签名写入（进度、划线、想法、删除、对账） |
| `lib/providers/fanqie.js` `lib/providers/fanqie-account.js` | 番茄公开阅读、扫码账号、云书架、签名段落进度、段评回复 |
| `lib/sources/github.js` | GitHub 仓库：目录树、子目录、LFS、下载 |
| `lib/ai.js` | 划词 AI，复用宿主 `llm` 服务 |
| `client.js` | 全部界面（React 无 JSX、样式 `<style>` 注入、只用宿主 token） |

## 开发

```bash
node --test test/*.test.mjs     # 解析器 / 路由 / 同步事务 / 签名向量 / 账号隔离 / client 契约

# 视觉层：把 client.js 真挂到 jsdom 上，点遍每个 tab，抓渲染期异常
npm i --no-save --no-package-lock react@18 react-dom@18 playwright-core
node tools/reader-check.mjs     # 浏览器点遍阅读器、设置、笔记与同步路径
```

- Host 侧不依赖任何第三方包；PDF / EPUB / ZIP 都是自己解的。
- Client 侧只 `require('react')`，没有构建步骤。
- 改动后 ⌘R 刷新即可看到新界面。

发版（Trusted Publishing，无需 token）：

```bash
# 改 package.json 版本 → 提交
git tag v0.2.0 && git push --tags
```

`.github/workflows/publish.yml` 会用 OIDC 发布并附 provenance。

## 已知边界

- 扫描版 PDF 可读但**不能划词**（浏览器内置 PDF 查看器里拿不到选区）。
- 微信读书 / 番茄登录有效期由平台决定，过期后需重新扫码；两家的网页/移动端接口都不是公开稳定协议，上游改版时需要更新适配器。
- 微信读书和番茄的真实账号流程目前以自动化 mock + 协议向量验证为主，没有在仓库测试里使用真实账号。番茄浏览器端段评/回复同步仅覆盖当前账号自己的条目；点赞计数可读，点赞写入未实现。
- 微信读书本地新增划线若没有可靠的云端 `range`，不会上传坐标猜测；正文重排、插图或原生 XHTML 与解码文本不一致时，字符偏移可能有误差，状态会停在待确认而不覆盖云端。
- 自动进度回写是阅读器发起的 best-effort 后台任务（关闭/失去焦点、最长约 30 秒节流及联网重试），不阻塞本机阅读；关闭插件进程时未发出的快照留在 `sync.json`，下次打开书可手动「同步进度」。
- GitHub 未登录 60 次/小时，填 token 提到 5000；GitHub 单文件上限 120MB。
- GitHub 仓库的内容与授权由填写者负责，插件只做通路。

## 致谢

微信读书网页版的读取签名与分片解码来自 [dsh-weread](https://github.com/wwjzzy/dsh-weread)（MIT）。同步状态机与写协议参考了 [adra2n/miuread](https://github.com/adra2n/miuread)（AGPL-3.0-only，无源码复制，独立 JavaScript 重写）和 [waylon1662/fanqie-reader](https://github.com/waylon1662/fanqie-reader)（MIT）的公开行为/接口流程。详见 [NOTICE.md](NOTICE.md)。

## License

MIT © lysforge

---

## English

**Lamplit** is a reading plugin for DeepSeek Harness: one shelf for WeChat Reading, GitHub book repos and your own Markdown / TXT / EPUB / PDF files, with an immersive reader and AI-on-selection notes.

- **Four pages** — Home (continue reading, weekly stats, recent), Shelf (cover grid), Plaza (WeRead store search + your GitHub repos), Settings.
- **WeChat Reading** — QR login, shelf, chapters, store search, personal highlights and thoughts. Progress and annotations are saved locally first, uploaded through the Web session, and marked confirmed only after cloud readback; divergent positions wait for an explicit local/cloud choice. Unverified local ranges stay on this device.
- **Fanqie** — public browse and previews work without login. QR login adds account shelf read/write, paragraph-level progress upload with `start_container_index`, and syncing your own paragraph comments and replies. Local and account shelves remain separate.
- **GitHub library** — point at `owner/repo` (optionally `#subfolder`) and browse/download its PDF, EPUB and TXT files, 10 per page, with Git LFS support.
- **Your files** — Markdown, TXT, EPUB, PDF. Text PDFs are reflowed; scanned PDFs are rendered as pages, not force-extracted.
- **Selection AI** — select a passage, ask for an explanation or background, save it as a note; export notes as Markdown.
- **Local first** — everything lives in `~/.dsh/lamplit` with `0600`, no telemetry. Reads never wait for network; writes are recoverable account-scoped transactions in the sync ledger.

```bash
dsh plugin --profile <profile> add dsh-lamplit
```

MIT licensed. Built in the open at [lysforge/dsh-lamplit](https://github.com/lysforge/dsh-lamplit).

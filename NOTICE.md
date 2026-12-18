# NOTICE

## Vendored code

`lib/vendor/weread/` 里的 `crypto.js`、`reader.js`、`web.js`、`qr-login.js`（以及它依赖的
`qrcode-generator.cjs`）来自 **dsh-weread 1.9.1**
（MIT License，作者见其仓库 `wwjzzy/dsh-weread`）。副本未改动逻辑，仅在文件头加了
来源说明。许可证全文见 `lib/vendor/weread/LICENSE`。

用途：读取**用户自己账号**的微信读书书架、目录与章节正文（网页版接口的签名与
分片解码）。这部分是协议实现，不是 UI 代码；灯下的界面与数据模型是独立实现。

## Protocol and architecture references

- **[adra2n/miuread](https://github.com/adra2n/miuread)**（AGPL-3.0-only）：参考其同步事务模型——不可变待确认快照、上传后回读 chapter/co 确认、旧任务代际失效、批注墓碑与先对账再重试；以及微信读书 Web 阅读器的 `/web/book/read`、`addBookmark`、`review/add`、删除协议字段。没有拷贝或移植其 Lua 源码；`lib/providers/weread-write.js` 与 `lib/sync/engine.js` 是用 JavaScript 独立编写的协议与状态机实现。
- **[waylon1662/fanqie-reader](https://github.com/waylon1662/fanqie-reader)**（MIT）：参考其番茄账号书架与本地书架分开、saas `read_progress/upload/v` / `get/v` 的段落坐标修复、二维码登录跳转、本地与云端位置冲突提示，以及段评/楼中楼/签名请求顺序。`lib/providers/fanqie-account.js` 为 JavaScript 独立实现；番茄公开读取仍沿用本项目的轻量页面解析。

参考仓库的作者与维护者不对灯下提供背书；它们各自的许可证与商标归各自权利人。

## Original work

其余项目代码（Host 路由、存储、同步引擎、Markdown/TXT/PDF 解析、番茄适配、`client.js` 阅读器界面、图标、locale）为本项目原创；上述协议参考部分按功能事实与公开接口流程独立实现。

## Trademarks

「微信读书」「番茄小说」是各自权利人的商标；本插件只是用户自己账号的本地阅读客户端，
与两家公司无关联，也未获得其背书。

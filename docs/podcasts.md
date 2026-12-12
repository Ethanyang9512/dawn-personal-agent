# 接入自己的播客制作端

Dawn 负责接收点播、固定节目版本、投递导读和文件、记录微信回执。选题、转写、翻译、审核和生成 PDF 由操作者自己的本地程序完成。新安装默认关闭此接口。

## 连接本机程序

1. 在 Dawn 数据目录、工作区和笔记库之外，准备一个由操作者维护的制作端目录。把 Python 解释器放在 `.venv/bin/python`，把入口脚本放在 `bin/shortread.py`。脚本使用制作端目录作为当前工作目录。
2. 在 `bin/dawn init` 打印的 `config.json` 中添加 `podcastProjectRoot`，值为制作端目录的绝对路径。重启桥。
3. 向已配对的微信发送“播客目录”，确认能看到自己的节目。发送“播客短读 折页的方向”可按名称点播。收到后，可引用导读问“把纸纹那段展开”，或发送“播客全文”“收藏这期播客”。这里的节目名和对话是虚构示例。

## 制作端调用约定

桥直接启动上述 Python 解释器和脚本，每个参数独立传递。制作端成功时以退出码 0 结束，并在标准输出写一个 UTF-8 JSON 对象。标准错误可写诊断信息。文件放在制作端自己的 `out/shortreads/` 内，在 JSON 中给出绝对路径。

| 调用 | 制作端返回的字段 |
| --- | --- |
| `list` | `episodes` 数组，每项含 `episode`、`show`、`title` |
| `produce --selector NAME --request-id ID` | `episode`、`version`、`show`、`title`、`guide`、`pdf`。可提供 `audio_sha256`、`pdf_sha256` 和 ISO 时间 `issued_at` |
| `lookup --selector EP --version VERSION --query TEXT` | 同一期号和版本，以及 `sections` 数组。每段含 `title`、秒数 `start` 和 `end`、`english` 原句、`chinese` 回答。可加 `speaker`、`translation` 和顶层 `audio_sha256` |
| `full --selector EP --version VERSION` | 同一期号和版本，以及 `file` 指向的 UTF-8 Markdown 全文 |
| `published --selector EP --version VERSION` | 与 `produce` 相同的导读和已审核 PDF，必须提供 `audio_sha256` 和 `pdf_sha256` |

`produce` 遇到相同请求 ID 时应返回相同版本，以便中断后继续。Dawn 会检查文件类型、大小和返回的哈希，并按已交付版本办理追问。收藏由 Dawn 根据本轮微信的明确请求写入已配置的 Obsidian 笔记库。最小制作端示例和完整的回环测试使用虚构的装订节目。[示例程序](../tests/fixtures/shortread.py) · [从点播到回执的测试](../tests/podcast.test.mjs)

## 给已审版本登记投递时段

制作端在 `design/selection_rules.json` 中定义每个开放日的窗口。以下示例使用北京时间和 ISO 星期编号，周一为 1。

```json
{"scheduled":{"timezone":"Asia/Shanghai","iso_weekdays":[1,4],"send_at":"12:00","send_until":"12:30","max_per_slot":1}}
```

在 `out/shortreads/.schedule/YYYY-MM-DD.json` 写入 `status` 为 `ready` 的审核记录。字段 `slot` 是该日期，`episode` 是 3 至 8 位数字字符串，`version` 是 20 位小写十六进制版本号，`pdf_sha256` 是已审核 PDF 的 64 位小写 SHA-256。

在发送窗口内，由本机操作者或自己的调度器执行。下面的日期、期号和版本均为示例。

```sh
bin/dawn podcast-slot submit 2030-04-08 202 0123456789abcdef0123
bin/dawn podcast-slot status 2030-04-08 202 0123456789abcdef0123
```

登记绑定当时配对的微信账号和这版 PDF。重复执行同一登记可回读原记录。切换账号、撤回审核、超出窗口都会阻止后续发送。状态中的 `parts` 分别列出导读和 PDF 的平台回执。两份均为 `wechat_accepted` 表示微信已受理两条投递。

## 在微信核对与领取

发“播客进度”查看最近十期已制作完成的定期短读。每期 2/2 表示导读和 PDF 各有一条微信受理回执，1/2 表示只确认了一件。回执未确认时，先核查记录。查询本身不会请求制作或补发。

要取回示例中的原版，单独发送纯文字“取播客 202”。不附文件、不引用消息。Dawn 在本机核对配对账号、期号、版本、排期审核和存档指纹。原排期窗口结束后仍可领取，制作程序无需重新运行。请保留制作端的审核记录和 Dawn 的任务成果。审核撤回、期号对应多个排期、仍在投递、回执不明或原件已变更时，桥会停止本次领取。

领取沿用静默时段、微信窗口与额度限制。重复收到同一消息 ID 只处理一次。另发一条新的明确请求可以再次领取。每次领取单独记账，原排期的状态不变。周复盘会列出期间制作且仍缺完整回执的期次，另行领取成功后不再列为缺件。

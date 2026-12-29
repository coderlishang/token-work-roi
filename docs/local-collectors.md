# 本地采集说明 / Local Collectors

元衡的采集逻辑只提取结构化用量字段，不保存或输出对话正文，也不会从文本长度估算词元。

Yuanheng collectors extract structured usage metadata only. They do not store or output conversation text, and they do not estimate tokens from text length.

## 稳定采集器 / Stable Collectors

当前已实现稳定采集的来源：

- Claude Code
- Codex（CLI、Desktop 或未识别客户端）
- Gemini CLI
- OpenCode
- OpenClaw
- Hermes Agent
- WorkBuddy
- CodeBuddy

这些来源在本机存在可靠元数据时，可以生成 `daily_usage`、`session_usage` 和 `token_events`。稳定采集不等于快速启动时全部自动写入。

快速启动的定时采集处理 Claude Code、Codex、WorkBuddy 和 CodeBuddy；Codex 记录会根据客户端元数据标为 Codex CLI、Codex Desktop 或 Codex。其他稳定采集器和实验来源需要通过 `coverage --sources` 或 `collect --sources` 明确选择。

These collectors can produce structured usage when reliable local metadata exists. Quick-start scheduled collection handles Claude Code, Codex, WorkBuddy, and CodeBuddy. Codex records are labeled as Codex CLI, Codex Desktop, or Codex according to available client metadata. Select other stable or experimental collectors explicitly with `coverage --sources` or `collect --sources`.

## 实验来源 / Experimental Sources

实验来源需要明确词元字段才会导入：

- Cursor
- GitHub Copilot CLI
- Qwen Code
- Kimi / Moonshot Coding CLI
- Goose
- DeepSeek Harness

如果没有明确词元字段，元衡只报告检测状态，不写入用量。

If explicit token fields are missing, Yuanheng reports detection status only and writes no usage.

DeepSeek Harness reads only the harness-maintained cumulative `tokenUsage.totals` from `~/.dsh/storages/session_projcache/sessions/session-*.json`. The per-session event log (`session.v3.jsonl.zstd`) is only flushed when a session closes, so the projcache snapshot is the authoritative real-time source. Each collect emits only the usage accrued since the stored rows for a session (delta), attributed to the day the file was last written and the session's last-used model, so mid-session model switches and multi-day sessions stay additive without double counting. Sessions already fully imported produce no events. Messages, tool calls, working directories, and per-event logs are ignored. Enable it explicitly:

```bash
node src/cli.ts collect --dry-run --sources=deepseek-harness
node src/cli.ts collect --apply --yes --sources=deepseek-harness
```

## 火山方舟 Coding Plan Auto 说明 / Volcengine Ark Coding Plan Auto Note

火山方舟 Coding Plan 控制台切换为 Auto 智能调度后，Claude Code 日志中的模型字段会记为 `auto`。实测（2026-09 直接请求 coding-plan 端点验证）响应体与响应头都不携带实际路由的后端模型，本机任何位置都无法恢复真实后端模型。

因此采集器把带方舟网关特征（usage 中的 `inference_geo` / `speed` / `iterations` 字段）的 `auto` 归因到 Claude Code settings 中配置的请求模型（例如 `ANTHROPIC_MODEL=ark-code-latest`），UI 与统计显示的就是这个具体模型名。未配置具体模型时回退为 `ark-auto`；不带方舟特征的裸 `auto` 保持未解析，不计价。历史数据中的 `auto` / `ark-auto` 行会在数据库打开时一次性修复到配置的具体模型：同一响应被旧版本重复采集到多个会话后缀（`:auto` / `:ark-auto` / 具体模型）下的重复事件按“相同时间戳+相同 token 计数”去重，孤儿行重命名；受影响日期的 daily 行从 token_events 按中国时区日期重建（修复前自动备份）。成本按套餐内 doubao-seed-2.1-turbo 参考价换算，仅作参考，不代表订阅计费。

When the Ark Coding Plan console is switched to Auto smart scheduling, Claude Code logs model `auto`. Verified against the coding-plan endpoint (2026-09), neither the response body nor headers expose the routed backend model, so it cannot be recovered locally. The collector attributes such `auto` responses — recognized by the Ark gateway signature fields (`inference_geo` / `speed` / `iterations` in usage) — to the request model configured in Claude Code settings (e.g. `ANTHROPIC_MODEL=ark-code-latest`), which is what the UI displays. Without a configured model it falls back to `ark-auto`; a bare `auto` without Ark fields stays unpriced. Historical `auto` / `ark-auto` rows are repaired once when the database opens: duplicate events captured under multiple session suffixes (`:auto` / `:ark-auto` / the concrete model) are deduplicated by identical timestamp + token counters, orphan rows are renamed, and daily rows for affected dates are rebuilt from token_events on China-local dates (with an automatic backup). Cost uses the plan's doubao-seed-2.1-turbo reference rate — a reference conversion, not subscription billing.

## WorkBuddy 说明 / WorkBuddy Note

WorkBuddy 采集器读取 `~/.workbuddy/projects/**/*.jsonl` 中实时写入的 `providerData.rawUsage`，并兼容 `~/.workbuddy/traces/<pid>/trace_*.json`。任务尚未结束、trace 尚未落盘时也能采集。两种格式按响应 ID 去重。连续快照可以复用同一响应的标识，但每行仍要校验用量。读取 trace 时仅保留生成响应中的标识、模型和用量，保留原有位置以兼容旧事件标识。清理旧副本时先按时间定位，删除前仍需匹配五类用量并排除当前响应标识。同一时刻可以有多个真实响应。

模型优先取每次响应的实际模型字段，支持 `auto` 路由和同会话切换模型，不依赖模型白名单。旧 trace 缺少实际模型时，依次尝试 trace 的唯一模型、同一 worker 重叠 trace 的唯一模型和 session 元数据。证据不足的记录不会猜测归属。只保存结构化用量和必要标识，不保存 prompt、response 或对话正文。

输入总量已包含缓存，输出总量已包含 reasoning，拆分后不会重复计数。定时采集按文件修改时间筛选；JSONL 变化时会同时核对已有 trace，避免重复统计。JSONL 逐行读取；超过 32 MiB 的 trace 会跳过并在采集结果中计数。

JSONL 在拼齐整行后解码，坏行仍计入审计。相同响应 ID 保留较大的用量，用量相同时采用最后一份快照。不同 ID 的当前响应即便时间与用量相同也分别保留。历史重建按原会话排除本次替换的事件，再合并新记录。小批更新可分会话汇总，大批重扫沿用按来源汇总。模型修订时若最新时间相同，仍按事件 ID 降序确定会话模型。

启用方式：

```bash
node src/cli.ts collect --dry-run --sources=workbuddy
node src/cli.ts collect --apply --yes --sources=workbuddy
```

The WorkBuddy collector reads live `providerData.rawUsage` records from `~/.workbuddy/projects/**/*.jsonl` and completed `~/.workbuddy/traces/<pid>/trace_*.json` files. Collection does not have to wait for the task to finish. Response IDs deduplicate records across both formats. Adjacent snapshots can reuse the same ID while every row still goes through usage validation. Only response IDs, models and usage are kept from generation outputs. Original positions are preserved for legacy event IDs. Legacy cleanup locates candidates by timestamp, matches all five token categories and excludes current response IDs before deleting a copy. Multiple responses may share the same timestamp.

The actual model in each response takes precedence, including auto routing and model changes within a session. No model allowlist is required. Older traces fall back to a unique trace model, an overlapping trace from the same worker, then session metadata. Unresolved models are not guessed. Only usage fields and necessary identifiers are stored, never prompts, responses, or conversation text.

Input totals include cache tokens; output totals include reasoning tokens. Splitting these counters does not increase the total. Scheduled collection selects changed files by modification time and checks existing traces when JSONL changes. JSONL is streamed line by line; traces larger than 32 MiB are skipped and reported.

The reader decodes complete JSONL lines and counts malformed records. For the same response ID, the highest token total wins, with the last snapshot breaking ties. Distinct current IDs remain separate even when timestamps and usage match. Rebuilds exclude replaced events under their original sessions before merging updates. Small batches can aggregate per session. Large batches aggregate by source. On model corrections, ties at the latest timestamp still use descending event ID.

## CodeBuddy 说明 / CodeBuddy Note

CodeBuddy 采集器扫描 CodeBuddy（含 CodeBuddy CN）日志目录中腾讯云代码助手扩展的 `.log` 文件，提取 `notifyStepEnd` 行的 `usage` JSON，并匹配 `ModelProvider initialized` 行确定模型。它只保存 token 字段和哈希后的事件、会话标识，不保存 prompt、response、请求对象、工作区路径或会话数据库。

日志中的 `inputTokens` 包含 cache token，`thinkingTokens` 包含在输出 token 中，因此采集器会分别保存净输入、缓存读写、普通输出和推理 token。`requestId` 只用于本地哈希去重。采集器只接受同一 `BaseAgent` 的 `ModelProvider initialized` 具体模型，并且只关联到随后的一个完成记录；没有对应初始化记录时才记为 `unknown`，不会从可选模型列表、全局配置或错误日志推测模型和成本。定时采集只重读有变化的日志；单个超过 32 MiB 的日志会跳过。

```bash
node src/cli.ts collect --dry-run --sources=codebuddy
node src/cli.ts collect --apply --yes --sources=codebuddy
```

## 常用命令 / Commands

从源码运行时使用：

```bash
node src/cli.ts
node src/cli.ts --no-collect
node src/cli.ts --dry-run-only
node src/cli.ts coverage --sources=claude,codex,workbuddy,codebuddy,cursor --json
node src/cli.ts collect --dry-run --sources=claude,codex,workbuddy,codebuddy,cursor
node src/cli.ts collect --apply --yes --sources=claude,codex,workbuddy,codebuddy
node src/cli.ts compare-ccusage --report=session --json --yes
```

发布包用户可以把 `node src/cli.ts` 换成 `npx token-work`。在源码目录里不要用 `npx token-work` 作为本地入口；`npx` 会按 npm 包解析。

Use `npx token-work` instead of `node src/cli.ts` when using the published package.

v2 源码入口使用 TypeScript 文件。旧的 `.mjs` 源码直跑路径不再作为 v2 入口；npm 用户命令保持不变。

## 命令怎么选 / Which Command To Use

| 命令 | 作用 |
|---|---|
| `node src/cli.ts` | 默认入口，先打开浏览器，再在后台采集可信 Claude Code、Codex、WorkBuddy 和 CodeBuddy 事件级记录 |
| `--no-collect` | 不扫描本机日志，也不写入采集结果 |
| `--dry-run-only` | 禁用定时采集并打开界面，不写入采集结果 |
| `coverage` | 查看每个来源是否有可靠词元字段，以及 daily/session/event 是否能对上 |
| `collect --dry-run` | 输出将要读取和写入的摘要，不修改 SQLite |
| `collect --apply` | 明确确认后写入，写入前创建 SQLite 备份 |
| 定时采集 | 默认每 5 分钟运行；普通写入最多每 24 小时备份一次，数据修复前单独备份，受管备份只保留最新一份 |
| `compare-ccusage` | 调用 ccusage JSON 模式进行对比，但不采用 ccusage 的成本字段 |

## 写入前的保护 / Write Safety

`collect` 必须显式选择 `--dry-run` 或 `--apply`。直接运行 `node src/collect.ts` 或 `npm run collect` 不会绕过确认流程。

`collect` requires either `--dry-run` or `--apply`. Running the lower-level script directly will not bypass the confirmation boundary.

写入会被阻止的情况：

- Claude/Codex 有候选记录，但最后会写入 0 条 `token_events`。
- daily、session、event 统计差异超过 1%。
- 记录里没有可靠词元字段。
- 记录看起来像 prompt、response 或完整对话。

手动采集发现用量变更就立即备份。定时采集先检查删除、修复和迁移，命中时仍强制备份，普通变更沿用原备份间隔。同一轮备份判断在读事务里检查旧事件，备份前结束读事务，写入时重新核对实际删除范围。

若定时增量只有 ZCode 目录占位行，且本轮没有事件、日用量、其他来源的会话、异常或待修复项，先在读事务中按存量事件重建预期日表和会话表。确认键、工作区、五类用量和成本等均相符，并在写事务中复核连接版本后，仅更新采集记录。此时不创建或轮转用量备份，也不改零用量行的更新时间。遇到触发器、过期行、外部提交或内容差异时，沿用原备份与写入流程。

For a scheduled incremental run with only ZCode directory placeholders, the collector compares the projected usage against the stored daily and session rows in one read snapshot. A matching result must pass another revision check under the write lock. Only the collection record needs updating for that source. This leaves usage timestamps and backups intact. Changes, pending repairs, triggers and concurrent commits retain the normal backup and write paths.

手动增量刷新仍强制重读 WorkBuddy，备份规则不变。仅 WorkBuddy 带回事件、ZCode 目录预演完全相符且其他来源没有用量行时，取得写锁后再核实连接版本。版本稳定才在同一事务内按原顺序发布。每个来源单独使用保存点，后续来源写入遇到可回滚的错误时，撤销该来源并保留此前的成功结果。其他连接在整批提交后看到新记录。外部提交、多个来源同时带回数据或需要修复时仍逐来源提交。文件解析、目录预演和备份均在批量写锁之外。

Manual incremental refreshes still reread WorkBuddy and keep the original backup policy. When only WorkBuddy produces events and the ZCode directory matches the projected usage, a final revision check under the write lock allows one commit in source order. Each source has its own savepoint. A recoverable write error rolls back that source and keeps earlier successes. Concurrent changes, multiple active sources or pending repairs retain separate commits. Parsing, directory verification and backups happen before acquiring the batch write lock.

## Cursor 说明 / Cursor Note

Cursor 只有在本机 `state.vscdb` 或结构化文件里存在明确词元字段时才会写入用量。否则只显示 `detected-no-token-fields`。

Cursor writes usage only when explicit token fields exist. Otherwise it remains `detected-no-token-fields`.

## 历史数据限制 / History Limits

元衡只能读取本机仍然存在、且含有可靠词元字段的历史记录。已经被上游工具删除、或者从未记录词元字段的数据，无法准确恢复。

首次读取较大的 Codex 历史日志时会逐行处理，不会将单个 JSONL 文件一次载入内存；首次全量扫描所需时间仍取决于本机历史日志大小。后续定时采集对变更文件最多读取末尾 4 MiB，按 LF 丢弃截断的首行，先拼齐整行再筛选和解码。

Large Codex histories are read line by line on the first scan rather than loading an entire JSONL file into memory. The first full scan still depends on local history size; scheduled reads of changed files use the last 4 MiB. A truncated prefix is discarded through the first LF. Complete lines are filtered before UTF-8 decoding.

Yuanheng can only read local history that still exists and contains reliable token fields. Deleted logs or logs without token fields cannot be reconstructed accurately.

Codex 全量采集会先核对分支。父日志补齐且确认是回放时，在同一事务内移除旧事件，再合并仍有效的历史并写入日表与会话表。父基线缺失或分支日志损坏时保留历史。增量采集不会因本次未读到旧行而删除它们。

Full Codex collection reconciles forks before merging history. Once a complete log and its parent confirm a replay, the collector removes stale events and updates both summaries in one transaction. Incomplete forks retain their history. Missing rows in an incremental scan do not trigger deletion.

旧版 Codex CLI 用量全部随事件迁移时，日成本只计算一次。若旧版已删除事件，先保留原库与采集前备份，在独立副本中核对缺失的事件和后续写入。重扫无法凭空恢复缺失日志，不能通过清零无事件会话来消除差额。

Daily cost is counted once when all legacy Codex CLI usage moves with its events. If an older version deleted events, preserve both the database and the pre-collection backup. Check missing events and subsequent changes on a separate copy. Rescanning cannot reconstruct missing logs. Retain sessions that lack event evidence.

打开数据库时统一检查日表、会话表和事件表中的 GLM、Claude Code 方舟和 DoubaoWork 旧模型。方舟旧会话后缀另按会话索引检查，包括模型名已经修正、后来才出现对应新事件的情况。需要修复时仍按原顺序备份、合并和去重。

On open, a single pass over the three usage tables finds legacy GLM, Claude Code Ark and DoubaoWork model names. A separate session index lookup checks for late Ark duplicates even after a rename. Repairs retain their existing backup and merge order.

核验已存会话成本时，在会话游标的读快照中按设备、来源、会话 ID 读取事件。只保留当前会话的日期和模型分组，按行号顺序累计。2000 至 2099 年的标准 UTC 毫秒时间在同一 UTC 日期内，按 16:00 前后分段复用北京时间日期。切换区间、日期或格式时重新解析。含独立缓存输入或计数不匹配时仍按会话字段核算，缺失定价的事件不会被当成零价覆盖会话成本。只有显式指定 `--push` 才另外收集推送行。

The cost audit reads events in rowid order for each device, source and session within one session cursor snapshot. It holds only the current session's date and model groups. For standard UTC timestamps with milliseconds in 2000–2099, adjacent rows on the same UTC date and same side of 16:00 reuse the Beijing date. Other formats retain the original parser. Separate cached inputs and mismatched counts retain the session fallback. Missing prices cannot overwrite a session with a partial cost. Only an explicit `--push` assembles an additional export payload.

小批增量重建逐个会话查历史。查询已限定设备、来源和会话时，只按北京时间日期和模型分组，返回绑定的会话 ID。整来源重建仍按会话、日期和模型分组。两条路径都排除本次替换的事件。

Small incremental rebuilds read one session at a time. With device, source and session fixed, SQLite groups by Beijing date and model and returns the bound session ID. Source-wide rebuilds still group by session, date and model. Both exclude replaced events.

## 看板刷新 / Dashboard refresh

切换页面时由目标页刷新一次。持有完整数据的客户端可在 `GET /api/data` 发送 `If-None-Match`。校验成功时返回 304，页面保留原快照及生成时间。库写入、价格重载、覆盖度检查结果变化或日期边界会触发完整读取。实时窗口独立刷新。

Each page requests its data once on navigation. Clients holding a dashboard snapshot can send its ETag in `If-None-Match` on `GET /api/data`. A 304 preserves the snapshot and its generation time. Database writes, pricing reloads, coverage updates and date boundaries invalidate the snapshot. Live windows refresh independently.

普通 200 响应也会检查版本。看板按每组 512 条会话编码为 UTF-8，保留行序，所有分段编码成功后才开始写出。行数据与可信度共用 4 MiB 字节预算，符合限制的看板保留弱引用。生成明细的 HTTP 连接通过弱键关联同一份响应。只保存当前版本的一条映射，输入不匹配时清除，连接被回收后响应也可回收。每次返回更新生成时间，内存回收后按原查询重建。可信度摘要只取前 8 条样本，样本明细仍从最近 1000 条中按来源过滤，缺字段时从会话回填。

The dashboard encodes sessions in ordered UTF-8 chunks of 512 and starts writing only after all chunks succeed. Dashboard rows share a 4 MiB budget with the trust JSON. The socket that first sends the bounded response is a weak key for the same body. Only one mapping is kept and input changes drop it. Once the socket is reclaimed, the response is eligible for collection. Generation times are refreshed and reclaimed data is rebuilt. The preview uses eight events. The samples endpoint filters the latest 1,000 events by source and uses session metadata for missing fields.

来源健康在访问检查和目录探测后核对当前数据库版本。已有小型事件汇总时直接读当前快照。冷读共用事件小计，健康请求在独立读事务内复核版本并返回。可信度和看板下一轮再读明细。若中间发生提交或结果超限，明细事务仍须重新统计。事件汇总按设备和来源计算五类用量之和、条数及最近时间，再按来源合并。可信度按这些合计对账，事件样本仍按五类明细计算。

看板与本地可信度分别检查本机访问。首次看板生成可信度时，若每条会话都有模型，且按各自用量日期计算的定价状态与内置价目完全相同，可填入原有 32 KiB 可信度缓存。独立请求仍需核对数据库版本、日期、来源和覆盖状态。冷读配对时，可信度先读取并按内置价目计价，看板随后在自己的读事务内复核版本。版本一致时才复用会话列、别名规则与来源汇总。各自读取运行信息，等待期间不持有读事务。可信度沿用完整归因建议的判定规则，仅统计自动写入、草稿和阻止写入的数量。看板仍按加载的价目生成完整队列。采集仍按来源提交。

Source health checks the current database revision after access checks and directory detection. When a small event summary is available, it reads the current snapshot directly. Health rechecks the event summary in its own transaction before the trust and dashboard detail batch. A new commit or oversized summary can require another scan. Event counts, latest timestamps and the sum of five token categories are grouped by device and source, then merged by source. Trust checks use the full sums. Individual samples still use the five event fields.

Dashboard and local trust requests check local access independently. The initial dashboard can populate the existing 32 KiB trust cache only if each session has a model and its pricing status for the usage date matches the built-in table. The trust route still validates the revision, date, sources and coverage. When paired on a cold read, trust reads and prices first with the built-in table. The dashboard rechecks the revision in its own transaction before reusing session columns, alias rules and source aggregates. Each reads runtime metadata separately. Neither holds a transaction while waiting. Trust applies the same annotation rules to count eligible writes, drafts and blocked suggestions. The dashboard still builds complete queues with the loaded prices. Collection commits separately for each source.

当事件汇总可用但可信度明细待刷新时，先让同批请求进入事件循环，再复核版本并读取明细。实时分页期间，看板在首次让出后最多再让出两轮。紧凑窗口只额外记住当前版本最近一次采集的 id，跨提交重查最大时间和该时间下最大的 id。实时建议在单次请求内最多复用 100 个会话查找结果，每个标识最多保留两组设备和来源。未命中时仍按完整键查找。

When event totals are ready but trust details need refreshing, the server yields before checking the revision and reading details. A dashboard request yields at most two additional turns during live pagination. The compact window remembers the latest run ID for that revision. After a commit it resolves the latest timestamp and breaks ties by ID again. Live advice keeps up to 100 lookups per request, with at most two device and source pairs per session ID. Misses use the full key.

实时接口按最后活动时间倒序选取前 100 个会话行号，时间并列时按行号升序，再读取入选会话的完整字段。标准化会话随实时数据弱引用复用，窗口边界和预算逐次计算。最近采集按时间和数值 ID 倒序选取。只要数据库版本相同，即使弱引用已释放，仍可用行号重新读取采集记录。

实时读取按现有时间索引倒序分页。新查询的首页已包含至少一万条有效记录且前 25 条均在请求窗口内时，后续页省去事件 ID、工具和扩展名。发送前复核这 25 条的时间边界，遇到时钟回拨或窗口滑移导致明细不足时重新读取完整字段。每页以第 16384 行的时间为切点，同一时间戳整组读完，下一页排除这个时间。页间已经关闭游标和读事务，可执行等待中的健康请求。每次续读在事务内校验数据库版本。遇到并发提交，丢弃前页，在一次读事务中重新读取预算、会话、事件与最近采集。密集的相同时间戳和版本冲突仍可能产生长读。看板热读遇到正在进行的实时分页时，先让当前任务推进，随后复核版本。看板明细事务结束后，在计价、归因和行数据序列化前分别让出事件循环。实时末页读完且本次读取超过 10,000 行时，在计价前也让出一次。

扩大实时窗口时，若数据库版本和价目未变、当前时间覆盖最新事件，则沿用紧凑缓存，只补读从新下界到原有效下界之前的事件。缩窗复核后，数组里可能仍有已排除的尾部，扩大范围时按有效下界切分，避免重复计入。来源、模型、总量、时间桶和建议按事件原序单遍累加。无预算时，前 25 条明细之后用一个临时行对象遍历紧凑数据。启用预算时仍还原各预算需要的行。

实时接口只保留一份事件缓存。无预算且可分页的窗口直接按游标顺序解码，保留前 25 条完整明细。其余事件每 2,048 行一段，常规尾行占 36 字节，数值数组合计不超过 2 MiB。窗口有 58,280 至 65,561 条事件时，尾行用 32 字节，输出和推理用量各占 16 位。任一值不能无损表示时，放弃紧凑结果并使用完整行。相对最新事件的毫秒差及各项用量必须能无损写入无符号 32 位整数，成本保留双精度。设备、来源和模型共用最多 128 项，会话最多 2,048 项。明细字符串最多 32,768 个 UTF-16 码元，连同字典最多 65,536 个。时间须为规范 UTC 毫秒格式。时钟回拨使最新事件落入未来、容量或格式校验失败时，按原行模式重读。行模式仍可压缩超过 10,000 条的结果或使用最多 10,000 行的弱缓存，不截断同时间戳的事件组。

只有数据库版本、价目对象未变，时间范围已覆盖且没有未来事件时才跳过事件查询。同版本可弱引用最近 100 条标准化会话和采集信息。窗口、时间桶、预算、建议与新鲜度逐次计算。仅采集记录变化时重读采集信息。已验证的单页更正早于窗口时，沿用已有分段列。窗口内首次修正只回读覆盖变更时间的连续区间，包含边界时间相同的全部记录。最多 128 行，校验原序、时间、设备、来源、会话和模型后最多复制两个分段。前 25 条明细、二次修正或无法核实时重新读取。

Live reads select the latest 100 session row IDs before fetching details. Equal activity times retain ascending row ID order. Normalized sessions share the live weak reference. Window boundaries and budgets are recalculated on each request. The latest run is selected by time and numeric ID descending. Its ID remains usable after the weak reference is collected only while the database revision matches.

Live reads page through the existing time index in descending order. For a fresh first page with at least 10,000 retained events and all first 25 events in the requested window, later pages omit event IDs, tool categories and extensions. A final time check triggers a full read if the visible head changed. Each page includes all ties at its 16,384th timestamp. Between pages the cursor and transaction are closed. The next transaction rechecks the database revision. A concurrent commit discards partial results and retries the whole snapshot once, including budgets, sessions, events and the latest run. Ties and a revision conflict may still cause long reads. A warm dashboard read gives an active live scan a chance to progress before checking the revision again. After the detail transaction closes, the dashboard yields before pricing, attribution and serialization. Live reads of more than 10,000 new rows also yield before pricing.

When expanding a compact window under the same revision and prices with no future events, only read older rows up to but excluding the previous effective lower bound. The bound excludes any expired suffix left in storage after revalidation. Sources, models, totals, timeline and advice accumulate in one pass in event order. Without budgets the compact tail reuses one temporary row. Enabled budgets retain materialized rows for independent filters.

For paged live windows without budgets, decode in cursor order. Keep 25 complete details and store the remaining metrics in blocks of 2,048 rows at 36 bytes per row, up to 2 MiB. For 58,280 to 65,561 events, use 32 bytes per tail row with separate 16-bit output and reasoning counts. If either count cannot be represented exactly, fall back to full rows. Timestamps must be canonical UTC milliseconds. Time differences and counts must round-trip through unsigned 32-bit integers. Costs retain double precision. Devices, sources and models share 128 entries, with 2,048 separate session entries. Detail strings are capped at 32,768 UTF-16 code units and the combined limit with dictionaries is 65,536. Invalid input, overflow or future events fall back to the row path. It retains the original compact representation or a weak reference to at most 10,000 rows without splitting ties.

Skipping a read requires the same revision and pricing object, a covered lower bound and no future events. Up to 100 normalized sessions and collection metadata can be weakly referenced. Time boundaries, buckets, budgets, advice and freshness are evaluated on every request. A verified change to collection records refreshes the latest run. Changes older than the window leave its columns intact. For a verified event leaf, the first correction outside the 25 details may replace up to two blocks after validating at most 128 rows including timestamp ties. Other changes trigger a fresh read.

看板与可信度接口按设备、来源和会话 ID 查找可应用的归因建议。估算剩余未归因数量时，同一会话命中多条建议仍取排序后的第一条，建议总数按原条数统计。

The dashboard and trust endpoints match suggestions by device, source and session ID. The estimate uses the first ranked applicable suggestion per session and counts all suggestions, including repeated matches.

来源健康、看板和本地可信度共用同一数据库版本的小型分来源汇总。四组结果各不超过 64 行、每个文本字段不超过 1024 个字符时才整组复用。其他组超限时仍可单独复用符合限制的事件汇总。其他连接提交或本连接写入后，下次读取重新从三张表独立统计。目录探测仍在每次请求时执行。看板按采集时间、记录 ID 倒序取全库前 1000 条，来源健康按各来源最大记录 ID 查最近写入，乱序回填时两者可能不同。实时监控先读取价目，再在单个读事务中取得窗口数据。

Source health, dashboard and trust requests reuse small per-source aggregates for one SQLite revision. Each of the four result sets must have at most 64 rows and each text field at most 1024 code units. A bounded event aggregate can still be reused if the other groups exceed these limits. Local writes and external commits invalidate the aggregates. Collector directories are checked on every request. The dashboard takes the latest 1000 runs by time and ID across all history. Health uses the last inserted ID per source, so backfills may differ. Live pricing loads before a single read transaction for the window.

### 历史读取和采集写入 / Historical reads and collection writes

实时字符串时间戳直接解析为毫秒，数值和日期对象沿用原转换。仅取总价时不构造分项对象，明细报价沿用相同的费率和加法顺序。实时分页与历史成本复核使用连接私有的 SQLite 函数。按时间倒序或会话内行号顺序传列，避免逐事件创建迭代结果与列数组。回调只在当前同步查询内持有目标，退出或异常时释放。模型和供应商决定匹配条目，日期决定价格档。实时请求内最多复用最近两种同源、同模型、同日期的报价。保留每个事件的计价顺序、浮点精度、缺价回退和保护性备份。

Live timestamp strings are parsed directly into milliseconds. Numbers and Date objects retain their existing conversion. Total-only calls skip the allocation of itemized costs and retain the same rates and addition order. Live pages and cost audits use connection-local SQLite functions. An ordered query passes columns directly in descending time order or in rowid order within each session. The target is released when the query returns or throws. Model and provider select the rate entry. Each usage date selects the effective tier. Live pricing keeps at most two recent quotes keyed by source, model and date. Cost order, precision, missing-rate handling and backups remain unchanged.

冷读期间，看板、来源健康、可信度和覆盖相关接口共用一次事件汇总。按设备和来源沿已有索引读取，每 32 个会话键提供一个切点。会话只用于划分范围，计数、最近时间和五类令牌合计都取自事件表。没有会话行的事件以及最后一个切点之后的事件仍计入。每段结束时检查耗时，采集进程运行时约 2 毫秒、其他时间约 5 毫秒后让出事件循环，不跨等待持有游标或事务。单个大范围仍可能超过这个时间。

每次让出后和最终读事务内都核对数据库版本。排队期间和扫描中的版本变化共同计入重试次数。首次变化可立即从头分段重读。第二次变化后，等待 32 ms 合并写入。仅当等待期间又有提交时再等一次 32 ms，然后按最新版本做最后一轮分段读取。看板命中缓存并让出主线程后，重新检查版本，有变化时加入分段读取。每个共享任务最多三轮，等待期间没有读锁，实际等候时间可能受系统调度影响。若最后一轮仍遇到提交、设备和来源组合超过 64 个或键异常，保留在请求读事务内完整统计的路径。同一轮扫描最多配对一份可信度和一份看板请求。各读事务独立复核版本。健康无需等待看板明细，仍可能等待完整统计。下一次提交仍会使小计失效。可信度按完整归因规则统计建议数，跳过写入字段映射和证据文案的拼装。可信度只需模型的定价状态，缺失模型时保留原有回填逻辑。日表和会话表的写入语句在各自连接内复用。WorkBuddy 全量应用先核验存量成本，解析后若其他连接已提交则重新核验。需要迁移旧副本或修正模型、会话时，保留项目元数据，写完事件后在同一事务内重建该来源，省去覆盖前的中间汇总。

On a cold read, dashboard, health, trust and coverage requests share one event scan. Every 32nd session key provides a range boundary within a device and source. Only events supply counts, timestamps and token totals, including events without matching sessions and all rows after the last boundary. The server checks elapsed time between ranges and yields after about 2 ms during collection or 5 ms otherwise, with no transaction or cursor open. One large range can take longer.

The server checks the database revision after yielding and inside the final read transaction. A change while queued counts toward the retry limit. The first observed change allows an immediate restart. A second change starts a 32 ms wait outside any transaction. Only a further change during that wait adds one more 32 ms wait before the last sliced attempt. After yielding on a cache hit the dashboard checks the revision again and joins a sliced read if necessary. Scheduling can delay the timer. Each shared task performs at most three passes. A further change, more than 64 device and source pairs or invalid keys can require the full query in the request transaction. At most one trust request pairs with one dashboard request per scan. Each read transaction rechecks the revision. Health can still wait for exact totals, but does not need the dashboard detail query. A later commit still invalidates the totals. Trust counts attribution decisions using the same rules as the dashboard without assembling write payloads or evidence text. Trust reads only pricing status unless the model is missing. Each connection reuses its daily and session upserts. A full WorkBuddy apply checks stored costs before parsing and repeats the check if another connection commits. For WorkBuddy identity or model repairs, collection preserves project metadata and rebuilds totals once from the final events in the same transaction.

### 启动与父会话读取 / Startup and parent sessions

CLI 按命令加载数据库、报表、导入、策略和演示模块。服务的隐私检查、模型策略、ccusage 导入和实验性来源的通用审计也在首次使用时加载。首次使用可能承担加载开销。

The CLI loads database, reporting, import, policy and demo modules on demand. Server privacy checks, model policy, ccusage import and the generic experimental audit also load on first use. The first call may pay the module loading cost.

CLI 的 `live` 命令默认用 `/api/live` 检查实时首屏。若启用启动采集，改用 `/api/source-health` 预热事件小计。看板入口保留 `/api/data` 的完整读取与预热。UI 仍独立检查。自动采集的开关、启动延时和周期不变。打开数据库时分别过滤日表、会话和事件的旧模型，表内去重再合并，之后仍按原规则修复。Codex 父会话用量时间线仅解码同时包含事件与计数标记的完整行，仍解析 JSON 并核对事件类型。常规会话仍读取模型、上下文和来源。

The live command probes the live API by default. With collection on startup, it probes source health to warm the event totals. Dashboard startup keeps the full data probe and warmup. The CLI checks the UI independently. Collection timing is unchanged. On open, legacy model candidates are filtered and deduplicated per table before merging and repair. Codex parent timelines decode only complete lines containing both usage markers, then validate the parsed event type. Normal session parsing still reads context and source metadata.

同一份 Codex 日志在多设备上出现时，同一个原始事件 ID 可能已由其他设备占用。增量采集在写事务内按设备与来源查找已存的带后缀 ID，重建历史、清理旧模型事件、写入本批事件时使用同一个本地 ID。导出沿用原始 ID。此路径只处理本次读取的事件及相关来源，独立设备的历史不自动合并。

When several devices share Codex logs, an original event ID may already belong to another device. Incremental collection resolves existing scoped IDs by device and source within the write transaction. History exclusion, legacy cleanup and event writes use the same local identity. Exports retain original IDs. This only processes events and sources in the current batch. Separate device histories remain separate.

### 子进程内存与调度 / Child process memory and scheduling

通过 CLI 启动的本地服务使用 `--v8-pool-size=1` 和 `--max-semi-space-size=16`。后者指定新生代半空间大小，单位为 MiB，进程总内存仍可超过该值。含 WorkBuddy 的手动应用、页面手动刷新和实时刷新使用相同的后台池设置，半空间为 4 MiB。服务定时采集的半空间为 4 MiB。默认传入 `--v8-pool-size=1` 和 `--single-threaded`，让该子进程在前台执行 V8 编译和垃圾回收，减少与服务争用 CPU。若已指定 V8 池大小，保留用户配置并跳过单线程选项。预检和直接运行脚本沿用启动环境。可在 `NODE_OPTIONS` 中分别指定自己的值。参数只在新进程启动时生效。

The CLI starts its server with one V8 pool worker and a 16 MiB semi-space limit. Manual WorkBuddy applies and UI refreshes use one pool worker and 4 MiB semi-spaces. Scheduled collection uses 4 MiB semi-spaces. By default it uses `--v8-pool-size=1` and `--single-threaded` to run V8 compilation and GC in the foreground of the scheduled child. An explicit V8 pool size overrides both flags. Dry runs and directly invoked scripts retain their launch settings. Explicit `NODE_OPTIONS` values take precedence for each flag. These settings affect new processes only.

JSONL 读取在每个打开的文件内复用一个缓冲区，默认 1 MiB，WorkBuddy 使用 64 KiB。独立采集进程全量读取 WorkBuddy 项目文件时，按位置直接读取，每 16 个块用一次异步读取让出事件循环。增量读取和直接调用采集器仍默认异步。只复制需要跨块保留的残行，拼齐后才解码。过滤回调同步检查字节，不能保留缓冲区视图。完整读取支持 CR、LF 和 CRLF，尾读仍按 LF 跳过开头残行。正常结束、提前退出或异常时都关闭文件。

JSONL reads reuse one buffer per open file, normally 1 MiB or 64 KiB for WorkBuddy. For a full WorkBuddy project scan the standalone collector reads by offset and uses an asynchronous read every 16th block to yield the event loop. Incremental reads and direct library calls remain asynchronous by default. Only incomplete fragments need copying between reads. Decoding follows line assembly. The synchronous filter must not retain buffer views. Full reads support CR, LF and CRLF. A bounded tail skips the leading fragment through LF. The file closes on completion, early return or error.

## 环境变量 / Environment

- `TOKEN_WORK_COLLECTORS=claude,codex,gemini`
- `TOKEN_WORK_CONFIG=config/collectors.json`
- `TOKEN_WORK_HEADLESS_DIR=/path/to/headless/events`
- `TOKEN_WORK_COLLECT_CONFIRMED=1`：用于已经审计过来源的非交互式 `collect --apply`。

## 隐私 / Privacy

采集器只保存结构化词元元数据，不保存 prompt、response、完整 transcript、命令正文或 diff 内容。部分来源会把 workspace/project path 保存到本机 SQLite，用于项目归因；分享数据库、截图、导出文件或启用远程推送前应检查并脱敏。

Collectors may store structured token metadata only. They must not store prompts, responses, full transcripts, command bodies, or diff content. Some sources keep a workspace or project path in local SQLite for attribution; review and sanitize it before sharing a database, screenshot, or export.

看板沿用可信度的归因计数，只为无法直接应用的建议生成明细，按原规则排列确认队列。完整建议接口保留全部建议和排名。WorkBuddy 每读完一个项目文件，在同一个短读事务里查询该文件内的存量事件并保留较大用量。文件读取和解析不占用这个事务。

The dashboard uses the trust counters and materializes only suggestions that require review, preserving queue order. The full plan retains every suggestion and rank. WorkBuddy looks up existing events and keeps the larger usage in one short read transaction per project file, after reading and parsing the file.

看板与可信度共用 4 MiB 响应行字节预算，其中最多 32 KiB 用于保存最近一次脱敏可信度 JSON。每次命中仍校验输入版本并更新时间，超限重新计算。采集过程中若有历史汇总请求，子进程成功退出后检查版本，已失效时复用现有分段任务更新小计。若读者随后离开，可能多做一次更新。没有读者的采集不触发这一步。

The dashboard row buffer and the latest sanitized trust JSON share a 4 MiB byte budget. Trust gets up to 32 KiB. Hits still validate inputs and refresh the timestamp. Oversized reports are recomputed. If a summary was requested during collection, successful completion checks the revision and uses the shared sliced scan to refresh stale totals. This can do an unused refresh if the reader leaves. Collections without summary requests skip this step.

**跨连接提交与历史时间**。数据库版本变化后仍独立统计全部事件的条数和五项用量。每次分段重试都从现有时间索引读出最新事件。该行同时给出它所属来源在所有设备上的最大时间，只有这一来源可以省去分段内的最大值比较。其他来源照常求最大值。写入、删除、回滚和并列时间不依赖行号或应用写入顺序。

**WorkBuddy 大行**。项目 JSONL 行在 2 至 8 KiB 时，先直接在字节中查找 rawUsage。未命中的行和超过 8 KiB 的行都用单字节视图预检 JSON 结构。UTF-8 多字节序列不产生 ASCII 引号、反斜杠或控制符。预检只用于排除语法正确又没有用量的行。命中标记、可能有用量、空值或解析异常的行仍按原始 UTF-8 解码、校验和计错。跨块行在检查前拼齐。预检结果不用于生成事件字段。

**Cross-connection commits and event time.** A revision change still requires an independent count and five-bucket sum over all events. Each sliced attempt reads the newest event from the time index. Its timestamp is the maximum across all devices for that source. Other sources still compute their own maxima. Corrections, deletion, rollback and ties do not depend on insertion order.

**Large WorkBuddy rows.** Project JSONL rows between 2 and 8 KiB inclusive use a byte search for rawUsage. Longer rows and search misses go directly through the single-byte JSON check. Multibyte UTF-8 sequences cannot introduce ASCII quotes, backslashes or control characters. Marker hits, potential usage, null and invalid rows retain the original UTF-8 handling and error accounting. Fragments are joined before inspection. Event values always come from the UTF-8 path.

### 跨连接历史复核

服务在同一代非空 WAL 内核对已提交帧、连接变更计数和读前读后版本。仅采集记录表叶页改变时保留事件小计。单个事件叶页更正且时间与会话索引未变时，按页内行号向 SQLite 复查会话，只重算命中的历史分片，并复用同版未变的日表、会话和采集汇总。只缓存最近一版少于 256 个分片，边界字符串合计最多 65536 个字符。

未识别写入、日志重置、多页事件修改、非 4096 字节页或缺少 dbstat、NOOP 支持时仍完整复核。无需额外写入或进程通信。

看板、可信度和来源健康接口通过弱引用共享同一份数据库汇总的健康结果。每次请求仍探测采集目录。目录数量、来源顺序或汇总版本变化时重新计算。

大窗口分页时，首段保留最近 25 条明细及同时间戳的事件。明细齐备后，后续页仅解码用量聚合所需的字段。

每次看板重算后，只有全部会话的定价状态与内置价目一致，才用本次结果更新单份可信度缓存。独立请求仍在读事务内核对数据库版本、日期、目录检测结果和覆盖状态。

启动时仍逐表检查旧模型名。GLM、Claude Code 和 DoubaoWork 的候选名互斥，先按来源条件筛选并按模型名去重，再分类修复，后续导入的旧行也会重新检查。

启动时从会话索引中只检查当前需要迁移的旧后缀，区分大小写。未指定请求模型时保留规范的 ark-auto，会话去重仍需核实对应孪生行。

无独立预算且超过 65,561 条的实时查询，在前缀达到 32,768 条后的完整时间组处划分。前缀仍受原 2 MiB 数值预算限制。以开始聚合的时间为准，旧页按查询顺序直接计入各指标，不保留整批旧事件。相同版本只补读缓存下界之前的区间。分页期间发现提交或聚合期间时钟回拨时重新读取，无法安全编码前缀时仍使用完整行。

同一数据库版本内，实时接口可以复用看板按采集时间和数值主键倒序选出的最新行号。仍按主键读取原始消息，版本变化后重新选取。

北京时间日期和实时图表时间标签自 1992 年起按 UTC+8 计算。更早的数据按 Asia/Shanghai 时区规则处理，保留历史夏令时。

实时紧凑列在扫描时直接解码并检查时间顺序。若索引不可用且扫描顺序不符，丢弃未发布的列，按时间排序后重读。未校验顺序的读取路径始终先排序再解码。

来源健康请求每次检查采集目录和数据库版本。同步命中完整的三表汇总时直接使用该快照；汇总不完整或需要等待时，仍在读事务内重新核对。

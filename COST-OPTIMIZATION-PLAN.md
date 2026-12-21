# 成本优化方案（2026-12-17）

> 目标读者：负责实施的同学 / 外部开发者。
> 范围：客户端（本仓库）+ EchoQ 云端服务（生产 `/opt/echoq-cloud`，本仓库 `server/` 为较旧快照）。
> 结论先行：**先做用量计量和上下文瘦身，再评估换便宜模型/套餐**；否则换了便宜渠道，token 量还是会被简历原文和长提示词吃掉。

---

## 1. 线上实测现状（2026-12-17）

线上数据库 `/srv/interview-copilot/data/app.db`、Nginx `ysc.access.log`、`journalctl -u echoq-cloud` 查到的数据：

| 项目 | 今日数据（截至 17:27） |
| --- | --- |
| 活跃用户 | 仅 1 人：user_id=20，`1170833484@qq.com`，12-16 13:03 注册，IP `183.15.13.22` |
| 计时会话 | 09:59–11:44（6148 秒）、14:31–15:20（2885 秒），合计约 2.5 小时 |
| 大模型中转 `/v1/chat/completions` | **195 次**（10 点 77、11 点 68、14 点 23、15 点 26），响应合计 10.86MB，平均约 55KB/次 |
| 云端 ASR `/api/asr/transcribe` | **529 次**，全部走 `qwen-audio-3.0-asr-flash`（没有任何本机识别请求） |
| `asr_usage` 成本流水 | 23.2 分钟 / 0.577 元（**被低估**，见下） |
| DeepSeek 平台账单 | 约 0.7 元（用户反馈） |
| 昨日（12-16）对比 | 大模型中转 178 次、云端 ASR 612 次、ASR 估算成本 0.706 元 |

结论：**不是被刷，也不是重复扣费**，就是一个重度用户在真实/连续使用：2.5 小时里问了 195 道题，且语音识别全程走云端。

### 1.1 成本测算存在的 5 个问题

1. **中转没有成本流水**：`/v1/chat/completions` 只转发不记 token/费用，也没有单用户每日成本上限（`server/server.js` relay 分支 2468–2588 行）。后台完全看不到 DeepSeek 花了多少。
2. **简历、岗位原样发送、没有长度上限**：上传识别后直接写入 textarea（`src/renderer/app.js:2685-2733`），输入框最多 20000 字（`app.js:6508-6509`）；组 prompt 时简历完全没截断（`src/main/llm.js:50-62`），只有大纲在发送时截到 4000 字。服务端只有 24000 字符硬上限。
3. **系统提示词、历史、最近问答偏长**：结构化/口语 system 提示约 1000+ 字（`llm.js:8-35`），历史带最近 8 句、最近问答带 2 轮（`llm.js:64-88`，`app.js:1355-1363` 里答案还会截到 400 字），每道题都重复发送。
4. **ASR 用量与费用被低估**：客户端上传 24kbps Opus（约 3000 B/s，`src/renderer/opus.js:9`），服务端按 4000 B/s 估算时长（`server/server.js:1936-1940`、2015-2020），实际音频约 31 分钟，按 2.5 分/分钟实际约 **0.77 元**；且客户端没有传 `duration_ms`。另外上游返回「整段无语音」（`ASR_RESPONSE_HAVE_NO_WORDS`）时服务端仍计成本（`server.js:2084-2099`）。
5. **云端 ASR 的选择与兜底没有成本感知**：全免期用户不付费，客户端云端识别只有一句一次性 toast；本机识别单次失败就会立刻转云端，连续 3 次失败后 5 分钟全部走云端（`src/main/asr.js:503-536`）。用户很可能手动选了云端，或本机一直失败被静默兜底。

---

## 2. 目标与验收指标

| 维度 | 目标 |
| --- | --- |
| 可见性 | 后台能看到今日/近 7 日 LLM、ASR、视觉成本，能按用户/模型下钻 |
| 可控性 | 统一单用户每日成本上限（全免期建议 100 分 = 1 元/人/天，可配置；`0` 表示不限），超限返回 `429 daily_cost_limit` |
| 输入 token | 单次问答上下文 ≤ 4000 字符（现在是最高 24000 字符），同场景输入 token 降 60%~80% |
| 输出 token | 默认单题输出 ≤ 250 tokens（分档上限下调） |
| DeepSeek 成本 | 同样 200 题/天：0.7 元 → ≤ 0.25 元（同模型）；换便宜模型后 ≤ 0.1 元 |
| ASR 成本 | 默认本机识别时云端 ASR 成本 = 0；显式使用云端时单日可控在 0.15 元内 |
| 质量 | 固定题集格式合规（【结论】、分点、语言跟随）≥ 98%，事实不编造，p95 延迟不劣化 |

---

## 3. 优先级总览

| 优先级 | 任务 | 主要收益 | 是否要发客户端 |
| --- | --- | --- | --- |
| **P0-1** | 服务端 LLM token/成本流水 + 统一每日上限 + 后台成本看板 | 能看、能管、能止损 | 否 |
| **P0-2** | 客户端上下文预算：简历/大纲/岗位截断、历史/最近问答收紧、system 提示精简、max_tokens 下调 | 输入+输出 token 立降 50%+ | 是（0.3.8） |
| **P0-3** | ASR：本机默认真实可用 + 云端需明确选择/确认 + 去掉静默兜底；补 `duration_ms`、修 `bytesPerSec`、免费期临时调低上限 | 砍掉每天约 0.8 元 ASR | 部分需要 |
| **P0-4** | 启动引导：去掉低配自动切云端、明示云端/平台额度、跳过不丢配置、组合校验（详设见 4.6） | 从源头避免用户无感走云端 | 是（0.3.8） |
| **P1-1** | 简历/大纲导入清洗 + 结构化摘要（`*_brief`，按 hash 缓存）+ 按题检索片段 | 从根本上解决长简历成本和质量 | 是 |
| **P1-2** | 模型/渠道横评与配置化切换（默认便宜模型 + 复杂题/重答走强模型 + 失败回退） | 再降 30%~70% | 否（配置即可） |
| **P1-3** | 重复题/连问合并、自动作答节流；后台告警与导出 | 避免浪费请求 | 部分 |
| **P2** | 本地/云端混合 ASR（本地置信度低才上云）、流式 ASR 评估、模型细粒度路由 | 进一步降本 | 是 |

---

## 4. 详细方案

### 4.1 P0-1：LLM 成本计量与限额（服务端）

**数据表**（`server/store.js` 建表；生产库升级前先备份 `app.db`）：

```sql
CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  product_slug TEXT NOT NULL DEFAULT 'interview',
  request_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'chat', -- chat | profile_brief
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  input_chars INTEGER NOT NULL DEFAULT 0,
  output_chars INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  stream INTEGER NOT NULL DEFAULT 1,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_user_created ON llm_usage(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_llm_created ON llm_usage(created_at);
```

**中转改造**（生产 `/opt/echoq-cloud/server.js` relay 分支，对应本仓库 `server/server.js:2468-2588`）：

1. 请求体为 `stream:true` 时，向上游注入 `stream_options: { include_usage: true }`（OpenAI 兼容协议；DeepSeek 支持）。如果上游返回 400/不支持该参数，自动去掉重试一次，并把该能力标记为不可用（或按环境变量关闭）。
2. 解析 SSE 最后一帧的 `usage`（`prompt_tokens` / `completion_tokens` / `prompt_tokens_details.cached_tokens`）。只记录、不向前端转发该 usage 帧最稳妥（避免旧客户端解析异常；当前客户端对空 `choices` 也能安全跳过，见 `src/main/llm.js:308`）。
3. 上游没返回 usage（非流式、上游不兼容、中断）时用字符估算兜底：
   - `prompt_tokens ≈ input_chars / 1.6`，`completion_tokens ≈ output_chars / 1.4`（中文按每字约 0.6~0.7 token；后续用真实 usage 校准系数）。
   - 中断原来也要记一条 `ok=0` 游水，已产生的输出估算计费或按 0 记，至少能看出异常频率。
4. 成本计算：按模型价目表（分/百万 token）：

   ```json
   // 环境变量 LLM_PRICE_TABLE，实际数值以采购合同为准
   {
     "deepseek-chat": { "input": 200, "cached_input": 20, "output": 300 },
     "qwen-flash":   { "input": 20,  "cached_input": 5,  "output": 80 }
   }
   ```
   `cost_micros = round((miss_input_tokens*input + cached_tokens*cached_input + completion_tokens*output) * 10000 / 1_000_000)`。
   注意：`cached_input` 是缓存命中部分的单价，不是额外折扣；没有缓存字段时全部按 input 算。
5. 写库字段：`user_id/product_slug/model/request_id/prompt_tokens/completion_tokens/cached_tokens/input_chars/output_chars/cost_micros/ok/error/ip`。

**统一每日成本上限**（建议新增，兼容旧变量）：

- 新增 `DAILY_COST_CAP_CENTS`（默认 100，即 1 元/人/天；`0` = 不限；全免期用它，付费后可按产品调）。
- 在 `/v1/chat/completions`、`/api/asr/transcribe`、`/api/vision/solve` 入口统一校验：
  ```
  今日成本 = SUM(asr_usage.cost_micros) + SUM(llm_usage.cost_micros) WHERE user_id=? AND created_at >= 当日 00:00 (UTC+8)
  ```
  超限返回 `429 { error: { type: "daily_cost_limit", message: "今日 AI 额度已用完，请明天再试或改用本机识别" } }`。
- 保留 `ASR_DAILY_COST_CAP_CENTS` 作为旧兼容（未配置 `DAILY_COST_CAP_CENTS` 时的兜底）；别把 `0` 当成「禁止」（现有实现里 `0` 是「不限」，`server.js:1968-1971`）。

**其他服务端配置建议**：

| 变量 | 当前 | 建议 | 说明 |
| --- | --- | --- | --- |
| `RELAY_MAX_TOKENS` | 2048 | 600~768 | 面试单题用不到 2048；客户端自己也会下调 |
| `RELAY_RPM` | 30 | 15 | 重度用户单日也就 1~2 次/分钟；先挡异常循环 |
| `RELAY_MAX_CONCURRENT` | 2 | 保持 2 | 不要影响正常体验 |
| `RELAY_MAX_MESSAGE_CHARS` | 24000 | 先保持 24000，客户端瘦身后可在下个版本收紧到 8000 | 兼容旧客户端 |

**后台（admin-ui.js / server.js admin API）**：

- 总览新增：今日成本（元）、LLM/ASR/视觉拆分、近 7 日趋势、今日成本 Top 用户。
- 用户详情新增：今日成本、近 N 天 `llm_usage` / `asr_usage` 明细（模型、tokens、耗时、估算成本）。
- 支持 CSV 导出；阈值告警（如单日总成本 > 20 元时后台红条提示，P1 可加邮件）。

**验收**：
- mock 上游返回带 usage 的 SSE：库中新增一条 `llm_usage`，token 与成本计算正确。
- 连续请求直到超过 `DAILY_COST_CAP_CENTS`：后续 LLM / ASR / 视觉都返回 `429 daily_cost_limit`。
- 上游不返回 usage 或流中断：仍有一条 `llm_usage`，`ok=0` 或 `ok=1` 且估算 token 非零。
- 后台数字与 SQL 聚合一致。

---

### 4.2 P0-2 + P1-1：上下文预算与简历/大纲优化（客户端为主）

> 下方 A~E 是速览；可直接照做的实施细节（代码链路、算法伪代码、IPC/字段、UI 文案、测试用例）见 **4.2.1 ~ 4.2.12**。

#### 现状

- `uploadResume()` 把识别出的文字原样塞进输入框（`src/renderer/app.js:2685-2733`），textarea 上限 20000 字（`app.js:6508-6509`）。
- 发 prompt 时 `profileBlock()` 直接用 `profile.resume` 原文，只把 `syllabus` 截到 4000 字（`src/main/llm.js:50-62`）。
- `buildMessages()` 带 `history.slice(-8)`、`recentQA.slice(-2)`（`llm.js:64-88`）；`recentQA` 的答案在 `app.js:1355-1363` 截到 400 字。
- 结构化/口语 system 提示各 1000+ 字（`llm.js:8-35`）；单题 `max_tokens` 按详略为 140/220/320/420/500，STAR 520（`llm.js:264`）。

#### A. 导入清洗（确定性、本地、零成本）

上传识别后、写入配置前执行 `normalizeImportText(raw)`：

- Unicode NFKC；统一换行；
- 去掉 PDF 页眉/页脚/页码/重复空行（按重复出现 ≥3 次的行过滤）；
- 合并被 PDF 切开的断行（行尾非标点且下一行非列表符号时拼接）；
- 压缩连续空白；去掉零宽字符/控制字符；
- 保留原始文本（供编辑/查看），同时生成干净文本。

#### B. 生成「面试提词用」摘要（一次性，按内容 hash 缓存）

在 `config.profile` 下新增字段（不改动已有 `job/resume/syllabus`，保证旧配置兼容）：

```json
{
  "profile": {
    "job": "...",
    "resume": "清洗后的简历原文（最多 20000 字，仅本地编辑/检索/查看用）",
    "syllabus": "清洗后的大纲原文",
    "resume_brief": "面试提词用精简历（≤1100 字）",
    "syllabus_brief": "考纲骨架（≤700 字）",
    "meta": {
      "resume_raw_hash": "sha256(resume)",
      "syllabus_raw_hash": "sha256(syllabus)",
      "resume_brief_hash": "sha256(resume_brief)",
      "syllabus_brief_hash": "sha256(syllabus_brief)",
      "brief_method": "rules | llm:<model>",
      "brief_at": 1797500000,
      "raw_chars": { "resume": 12000, "syllabus": 3000 },
      "brief_chars": { "resume": 1080, "syllabus": 680 }
    }
  }
}
```

**摘要策略（二选一，建议都做，先规则后可选 LLM）**：

1. **规则版兜底（无网络/不想花钱时）**：
   - 简历：按标题切成「基本信息 / 求职意向 / 教育 / 工作经历 / 项目经历 / 技能 / 证书」，丢弃「自我评价」等泛泛段落；每段保留要点前 2~3 条；去重；总长截到 1100 字。保留数字、技术栈、职位、公司、时间。
   - 大纲：只保留章节标题、子标题、关键术语；去掉例题、解释性长段；截到 700 字。
2. **一次性 LLM 压缩（可选，P1）**：
   - 不能复用 `/v1/chat/completions`（该接口要求有未结束的计时会话，设置页/导入时会 402），需新增 `POST /api/profile/compress`，详见 **4.2.6**；规则版必须先落地，LLM 只在用户点击「AI 精炼」时调用一次，失败自动回退。

**UI**：
- 设置页输入框下方显示「原始 12,000 字 → 已整理 1,150 字」，提供「查看原文 / 编辑原文 / 重新整理」。
- 原文仍可编辑；编辑后标记 dirty，保存时重新整理。
- 提示文案：说明「原文会完整保留在本地，面试提词优先用精简版，避免每题重复发送长文本」。

#### C. 组装 prompt 的硬预算

建议常量（`src/main/llm.js`）：

| 块 | 预算 | 说明 |
| --- | --- | --- |
| system 提示 | ≤ 500 字 | 见 4.2.8 |
| 岗位/背景 `job` | ≤ 300 字 | 超出截断 |
| 简历 `resume_brief` | ≤ 1100 字 | 没有 brief 时对 `resume` 硬截 1100 字并附「（已截断）」 |
| 大纲 | ≤ 1200 字 | `syllabus_brief` 700 + 按题检索片段 ≤ 500 |
| 历史 `history` | ≤ 280 字 | 最近 4 句，每句 ≤ 70 字，从 8 句降下来 |
| 最近问答 `recentQA` | ≤ 300 字 | 最近 1 轮（问 ≤100 字、答 ≤200 字）；从 2 轮降下来 |
| 当前问题 | ≤ 320 字 | 超长截断 |
| **合计** | **≤ 4000 字（硬截断兜底）** | 超预算时按「检索片段 → 历史 → recentQA → 大纲」顺序丢 |

#### D. 按题检索片段（不需要向量库）

当大纲/简历原文远大于预算时，每次提问前做一个本地轻量检索：

1. 把 `resume` / `syllabus` 原文按标题和换行切成 20~200 字的片段（缓存索引，按 `raw_hash` 复用）。
2. 问句与片段做字符 bigram + 英文技术词重叠打分；对上一题命中过的片段加一点加分（同一章节连续追问）。
3. 取 top 3~4 个片段，总长 ≤ 500 字，拼在 `syllabus_brief` 后，格式：
   `【与本题相关的考纲/简历片段】...`
4. 无命中则不加；不要每道题都塞原文。

**验收**：给一份 15000 字简历 + 3000 字大纲，问 20 道题：
- 每次请求 `messages` 序列化后 ≤ 4000 字（服务端日志可打点验证）；
- 命中问题（如「讲一下你的订单系统项目」）的请求里能带上对应项目片段；
- 无相关问题时不会带无关原文。

#### E. 系统提示词精简与输出上限

- 把 `STRUCTURED_SYSTEM` / `ORAL_SYSTEM`（`llm.js:8-35`）压缩到约 500~600 字，保留硬约束：
  - 先还原 ASR 错字再回答；
  - 先给结论，再要点；口语直读模式不要 Markdown；
  - 不编造背景里没有的事实/数字，缺失用占位符或定性说法；
  - 回答语言跟随提问语言；
  - 只输出正文，不写前言/后记/格式说明。
  把重复、举例、行业枚举等删掉。
- `DETAIL_RULES` 同步缩短；`answer_style` 规则保持短句。
- `max_tokens` 分档下调：`[100, 160, 240, 320, 400]`；STAR 上限 420。默认详略保持 3（或根据 A/B 结果改 2）。
- **保持稳定前缀以命中上游 prompt 缓存**：顺序固定为 `system → 岗位/简历/大纲 → history → recentQA → 当前问题`；别在稳定块里放时间戳、随机 id、每题变化的内容。
- 选做：把「已携带的原文长度/是否截断」写进日志（不发给模型），便于回归成本。

#### 4.2.1 现状代码链路（改之前先对照）

| 环节 | 现状代码 | 现状行为 |
| --- | --- | --- |
| 文件解析 | `src/main/resume.js` 的 `parseFile()` / `finalizeText()` | 只做 BOM/空行/连续空白清洗，然后 `slice(0, 20000)`；不处理页眉页脚、断行、重复段落 |
| 扫描版 PDF | `main.js:1412-1427` → `pdfOcr.recognize` → `resume.finalizeText()` | 同一条路，OCR 文字原样返回 |
| IPC 返回 | `main.js:1392-1429` `resume:pick`；`preload.js:118` | 返回 `{ok, name, text, ocr?}`，没有精简结果 |
| 上传落框 | `src/renderer/app.js:2685-2733` `uploadResume()` | 直接把 `result.text` 写进 textarea，hint 只显示「已识别 N 字」；设置在 `profileResume/profileSyllabus`，首次引导在 `obProfileResume/obProfileSyllabus`，只做文本框镜像 |
| 字数提示 | `app.js:4964-4976` `bindCharCount` | 只提示 `n / 20000 字`，没有精简版/成本信息 |
| 保存设置 | `app.js:5473-5477`（设置页）、`app.js:6027-6029`（首次引导） | `profile` 只保存 `job/resume/syllabus` 三个原始字段 |
| 配置合并 | `src/main/config.js:207-217` `merge()` | **只保留 `DEFAULTS` 里已声明的键**；新增 `resume_brief` 等字段必须同时加进 `DEFAULTS.profile`（`config.js:40-44`），否则保存了也会丢 |
| 发送模型 | `src/main/llm.js:50-62` `profileBlock()`；`64-88` `buildMessages()` | 简历、岗位原文直接进 prompt，只有大纲截到 4000 字；历史 8 句、最近问答 2 轮；当原文合计超过服务端 `RELAY_MAX_MESSAGE_CHARS=24000` 时会直接 `413 context_too_large` 答不出来 |

> 结论：导入侧目前只有「解析成纯文本」这一步，没有任何清洗、结构化、摘要和检索，属于完全没做。用户导入 2 万字简历时，每题都要重发原文，既贵又可能触发 413。

#### 4.2.2 数据模型与配置兼容

`config.json` 的 `profile` 目标结构（原有字段保留，向后兼容）：

```json
{
  "profile": {
    "job": "岗位/面试背景原文（建议 ≤400 字）",
    "resume": "清洗后的简历原文（≤20000 字，仅本地编辑/检索/查看用）",
    "syllabus": "清洗后的大纲原文（≤20000 字）",
    "resume_brief": "面试提词用精简历（≤1100 字），每次问答发给模型的版本",
    "syllabus_brief": "考纲骨架（≤700 字）",
    "meta": {
      "resume_raw_hash": "sha256(清洗后的 resume)",
      "syllabus_raw_hash": "sha256(清洗后的 syllabus)",
      "resume_brief_hash": "sha256(resume_brief)",
      "syllabus_brief_hash": "sha256(syllabus_brief)",
      "brief_method": "rules | llm:<model>",
      "brief_at": 1797500000,
      "raw_chars": { "resume": 12000, "syllabus": 3000 },
      "brief_chars": { "resume": 1080, "syllabus": 680 }
    }
  }
}
```

实现要求：

1. **`src/main/config.js:40-44` DEFAULTS.profile 增加** `resume_brief: ''`、`syllabus_brief: ''`、`meta: {}`。否则 `merge()` 不会保存这些新字段。
2. 旧配置无新字段：`load()` 自动补默认值；`profileBlock()` 在没有 brief 时回退为「截断后的原文」（见 4.2.8），不会报错。
3. 用户在设置页/首次引导里保存时，`patch.profile` 必须带齐 6 个字段（原文 3 个 + brief 2 个 + meta），两处保存点（`app.js:5473-5477`、`app.js:6027-6029`）都要改。不要只改设置页，否则首次引导保存会把 brief 丢掉。
4. 导入/导出配置：brief 是派生字段，导出时可保留；导入后若 `meta.resume_raw_hash` 与当前原文 hash 不一致，首次加载时用规则版自动重建。
5. `job` 不单独生成 brief，保存时按 300 字硬截断用于 prompt（原文仍完整保留在 `profile.job`）。

#### 4.2.3 导入清洗算法 `normalizeImportText(raw)`

位置建议：新建 `src/main/profile-opt.js`，由 `src/main/resume.js` 的 `finalizeText()` 或 `main.js` 的 `resume:pick` 调用。纯同步函数、零网络、可单测。

```js
function normalizeImportText(raw) {
  let t = String(raw || '');
  // 1) 归一化字符
  t = t.normalize('NFKC')
       .replace(/\r\n?/g, '\n')
       .replace(/\uFEFF|\u200B|\u200C|\u200D/g, '')
       .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
       .replace(/\u00A0/g, ' ');
  // 2) 按行清理
  let lines = t.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim());
  // 3) 去掉重复页眉/页脚/页码：同一条短行出现 >=3 次，或匹配页码
  const freq = new Map();
  for (const l of lines) {
    if (l && l.length <= 40) freq.set(l, (freq.get(l) || 0) + 1);
  }
  lines = lines.filter((l) => {
    if (!l) return true;
    if (/^第?\s*\d+\s*页(\s*\/\s*共?\s*\d+\s*页)?$/.test(l)) return false;
    if (/^[-—–]?\s*\d+\s*[-—–]?$/.test(l)) return false;
    if (l.length <= 40 && (freq.get(l) || 0) >= 3) return false;
    return true;
  });
  // 4) 合并 PDF 断行（保守策略）
  const isHeading = (l) => /^#{1,4}\s/.test(l)
    || /^(第[一二三四五六七八九十\d]+[章节讲部分]|[一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+[、.．]\s*[^\d])/.test(l)
    || (/^[^\s，。！？；：]{2,12}$/.test(l) && !/[，。；：,.!?]/.test(l));
  const isBullet = (l) => /^([•·●▪◦*\-–—]|\d+[.、)）]|[（(]\d+[)）])\s*/.test(l);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let cur = lines[i];
    if (!cur) { out.push(''); continue; }
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (!next) break;
      const endsOpen = !isBullet(next) && !isHeading(next) && (
        /[，、,;；/]$/.test(cur) || (!/[。！？!?.：:]$/.test(cur) && cur.length >= 18 && !isHeading(cur))
      );
      if (!endsOpen) break;
      const asciiJoin = /[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(next);
      cur = cur + (asciiJoin ? ' ' : '') + next;
      i += 1;
    }
    out.push(cur);
  }
  // 5) 压缩空行：最多保留一个空行
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
```

注意：
- 保留原文语义，不做删减；清洗后的文本仍写入 `profile.resume/syllabus`（≤20000 字），用户仍能看到和编辑。
- 断行合并是启发式的，前面加单测（见 4.2.11），避免把两条独立要点粘在一起。误合并比少合并影响小，但 `isHeading`/`isBullet` 判断要测。
- 文件解析上限 20000 字保留（`resume.js:12`）；纯 HTML/PDF 截断处不用补全。

#### 4.2.4 规则版简历摘要 `buildResumeBrief(cleanText)`

目标：产出可直接用于提词的 ≤1100 字精简历，**保留所有数字、技术栈、公司/岗位/时间、结果指标**，删掉模板套话。

**步骤 1：切分章节**

```js
const RESUME_SECTIONS = [
  { key: 'basic',   max: 120, aliases: ['基本信息', '个人信息', '个人资料', '联系方式'] },
  { key: 'intent',  max: 100, aliases: ['求职意向', '应聘岗位', '求职目标', '期望职位'] },
  { key: 'edu',     max: 120, aliases: ['教育经历', '教育背景', '学历'] },
  { key: 'work',    max: 420, aliases: ['工作经历', '工作经验', '实习经历', '职业经历'] },
  { key: 'project', max: 380, aliases: ['项目经历', '项目经验', '主要项目', '代表项目'] },
  { key: 'skill',   max: 120, aliases: ['专业技能', '技能特长', '技能清单', '技术栈', '技能'] },
  { key: 'cert',    max: 80,  aliases: ['证书', '获奖经历', '荣誉奖项', '资格证书'] },
];
const DROP_SECTIONS = ['自我评价', '个人总结', '兴趣爱好', '特长爱好', '求职信', '简历模板', '照片'];
```

- 标题识别：Markdown `#`、`【标题】`、`一、标题`、`1. 标题`、或独占一行且无句末标点且 ≤12 字的行；匹配 `aliases` 做别名归一。
- 未命中任何标题的文本归入 `basic` 或作为 `unknown`（兜底时整段截断）。
- `DROP_SECTIONS` 命中即丢整节（省 token，且对回答无用）。

**步骤 2：逐节清洗与截断**

| 章节 | 保留规则 | 预算 |
| --- | --- | --- |
| basic | 只保留「姓名 / 工作年限 / 学历 / 城市 / 当前职位」等；删手机号、邮箱、地址、身份证、照片占位、性别/民族/生日 | ≤120 |
| intent | 原文要点，去掉「希望找一个有发展空间的平台」类空话 | ≤100 |
| edu | 学校、专业、学历、时间、GPA/排名（有就保留）；每个学校 1 行 | ≤120 |
| work | 最多保留最近 3 段；每段：`公司｜岗位｜时间` + 2~4 条要点（优先带数字/技术栈/动作/结果的），每条 ≤80 字 | ≤420 |
| project | 最多保留最近 2 个项目；每个：`项目名｜角色｜技术栈` + 2~3 条要点（做了什么 + 结果/指标） | ≤380 |
| skill | 技能关键词按原文顺序保留，去重复词 | ≤120 |
| cert | 最近 3 条证书/奖项 | ≤80 |

清洗细节：
- 去掉行首符号 `• · ● ▪ * - – — 1. 1、 (1)`；每条丢掉纯形容词行（如「认真负责」「抗压能力强」）和长度 <4 字的碎片；相邻完全相同的要点去重。
- 每节超预算时：先逐条截到 80 字，再按顺序保留，最后一条用 `…` 截断；仍超就丢最旧的一段经历。
- 所有章节合计再套一次 `slice(0, 1100)` 硬上限；如果截断发生在句子中间，回退到上一个换行处。
- 输出格式：**纯文本、一行一条，不要 Markdown 代码块**，例如：

```text
【基本信息】张三｜5年经验｜本科｜杭州｜高级后端工程师
【求职意向】高级后端开发（Java/Go）
【教育经历】XX大学｜软件工程｜本科｜2016.09-2020.06
【工作经历】
A公司｜高级后端｜2022.03-至今
- 负责订单中台，支撑日均 300 万单，接口 P99 从 180ms 降到 65ms
- 引入 Redis+本地缓存，缓存命中率 92%
B公司｜后端开发｜2020.07-2022.02
- ...
【项目经历】
订单中心重构｜后端负责人｜Java/Spring Cloud/MySQL
- ...
【技能】Java、Go、Spring Cloud、MySQL、Redis、Kafka、Docker
```

**步骤 3：无标题/扫描版兜底**
- 如果识别不到任何标题：先丢弃 `DROP_SECTIONS` 关键词行和联系方式行，然后按行累加直到 1100 字；在 hint / meta 里标记 `fallback: true`，UI 提示「未识别到标准简历结构，已按原文截取精简版」。
- 输入长度 <1200 字：基本原样保留，只做清洗，不强行删内容。

#### 4.2.5 规则版大纲摘要 `buildSyllabusBrief(cleanText)`

目标：让模型知道「考什么范围」，不把整份教材塞进去。

- 优先保留「结构行」：Markdown 标题、`第一章/第1节/一、/（一）/1.1` 等编号行、独占一行且 ≤20 字无句末标点的行。
- 每个章节下最多保留 2 行关键术语/要点（≤40 字/行，行首是「例/例题/解析/答案/参考/习题/真题/详解/补充说明」的丢弃）；超过 100 字的解释性段落丢弃（原文仍保留供检索）。
- 去重后按顺序累加到 700 字硬上限；无结构行时退化为清洗后原文前 700 字。
- 输出示例：

```text
【考纲】
第1章 Java 基础：集合框架；JVM 内存模型；并发 synchronized/AQS
第2章 Spring：IoC/AOP；事务传播；Spring Boot 自动配置
第3章 MySQL：索引 B+树；事务隔离级别；慢查询优化
...
```

#### 4.2.6 可选的 AI 精炼（P1，服务端专用接口）

规则版覆盖大部分场景；如需要更高压缩率/更顺的表述再上 LLM 精炼。

**关键坑：不能复用 `/v1/chat/completions` 做导入时压缩** —— 该接口要求存在未结束的计时会话（`server.js:2474-2478`），而导入/设置时用户并没有在收音，会直接返回 `402 usage_not_started`。正确做法是新增独立接口：

```
POST /api/profile/compress
Authorization: Bearer <登录 token>
Body: { "kind": "resume" | "syllabus", "text": "<清洗后的原文，服务端截到 6000 字>", "max_chars": 1100 }
Resp: { "ok": true, "data": { "text": "...", "model": "...", "usage": { "prompt_tokens": 0, "completion_tokens": 0 } } }
```

- 鉴权：仅登录 token；按用户限流（如 5 次/天、每次间隔 ≥10 秒），计入统一每日成本上限；记录到 `llm_usage`（`purpose='profile_brief'`，需给 4.1 的 `llm_usage` 表加 `purpose TEXT NOT NULL DEFAULT 'chat'` 列）。
- 上游：用便宜模型（可配 `PROFILE_COMPRESS_MODEL`，默认跟 `RELAY_MODEL`），`temperature=0`，`max_tokens=600`。
- Prompt（简历版，示例）：

```text
你是简历整理助手。把下面的简历压缩成给面试提词器使用的「精简历」。
要求：
1. 只保留：姓名/年限/学历/城市等身份要点、求职意向、最近 2-3 段工作经历、最近 2 个项目、核心技能与证书。
2. 每段经历保留：公司｜岗位｜时间；2-4 条要点，优先保留带数字、技术栈、动作和结果的要点。
3. 删除自我评价、兴趣爱好、联系方式（电话/邮箱/地址）、重复内容、扫描噪声。
4. 不编造原文没有的信息；数字、公司名、技术名必须与原文一致。
5. 输出纯文本要点，不要 Markdown 代码块，总长度不超过 1100 个汉字。
<简历原文>
{{text}}
</简历原文>
```

大纲版同理：只保留章节骨架 + 关键考点，≤700 字，不得补充原文没有的知识点。

- 结果校验：去掉 ``` 代码围栏；长度超 `max_chars` 截断到最后一个换行/句号；为空或明显异常（重复同一行）时**自动退回规则版**。
- 缓存：`meta.resume_raw_hash` 未变不重复调用；同一用户重复点「重新整理」才强制刷新；客户端离线/未登录时只用规则版。
- 服务端不可用/402/429/超时：客户端静默回退规则版，只写日志不弹错误，不阻塞保存。

#### 4.2.7 按题检索片段 `retrieveSnippets(profile, question)`

用于：原文虽保留但每次只带最相关的 ≤500 字。

1. **切片（按 raw_hash 缓存，内存 Map 最多 10 份）**
   - 输入：`profile.resume`、`profile.syllabus` 原文。
   - 先按标题切成 section，再按行/句切成 20~160 字的 chunk；把连续的短行拼到 ≤160 字；长句按 `。；!?` 切成 2~3 段。跳过 `DROP_SECTIONS`（自我评价/兴趣等）。
   - 每个 chunk 记 `{text, source:'resume'|'syllabus', section}`。
2. **问句分词（不引第三方库）**
   - 提取英文/数字技术词：`/[A-Za-z][A-Za-z0-9_+#.-]{1,}/g`，转小写，过滤停用词（the/a/an/to/of/in/and/or/is/are/怎么/什么/为什么/我们/你们/可以/一下/这个/那个/然后/就是/请问…）。
   - 提取中文 bigram：把连续汉字切 2-gram。
3. **打分**
   - `score = 2 * 命中技术词数 + 1 * 命中中文 bigram 数`；chunk 的 `section` 与上一题命中的 section 相同 +0.5；问句过短/全停用词直接返回空。
   - 只在 `score >= 2` 的 chunk 里取；按分数降序、去重（包含关系视为重复）。
4. **拼装**
   - 按分数顺序取，直到 500 字预算；格式：

```text
【与本题相关的简历/考纲片段】
[简历·项目经历] 订单中心重构：负责订单状态机...
[简历·工作经历] A公司：日均 300 万单...
```

   - 无命中则不加这段；检索日志只记 `snippet_count/snippet_chars`，不落用户原文。
5. **注意**：如果问题通用（如「介绍一下你自己」「你的优点」），通常靠 `resume_brief` 就够，不强行塞片段。

#### 4.2.8 Prompt 组装、预算与调用链

**预算表（最终以这张为准，硬上限 4000 字符，超了按顺序丢：片段 → 历史 → 最近问答 → 大纲 brief）**

| 块 | 预算（字符） | 来源与处理 |
| --- | --- | --- |
| system | 500 | 精简版 system（见下） |
| 岗位/背景 | 300 | `profile.job` 截断 |
| 简历精简版 | 1100 | `resume_brief`；没有则截 `resume` 1100 并加「（已截断）」 |
| 大纲精简版 | 700 | `syllabus_brief`；没有则截 `syllabus` 700 |
| 相关片段 | 500 | `retrieveSnippets()` 结果 |
| 历史 | 280 | `history.slice(-4)`，每句截 70 字 |
| 最近问答 | 300 | 最近 1 轮：问 100 字 + 答 200 字；无追问时只带 1 轮 |
| 当前问题 | 320 | 超长截断 |
| **合计** | **4000** | 组装函数最后统一校验，必要时从低优先级块裁剪 |

**代码改动点**：

1. `src/main/llm.js:50-62` 改写 `profileBlock(profile)`：按上表从 `resume_brief/syllabus_brief` 取值；导出 `buildPromptSections({ profile, question, history, recentQA })` 方便单测字符数。
2. `src/main/llm.js:64-88` `buildMessages(profile, history, question, detail, oral, recentQA, style, snippets)`：
   - 顺序固定：`system(静态) → 岗位/简历/大纲/片段(按 profile hash 基本稳定) → history → recentQA → 当前问题`，便于命中上游 prompt 缓存；
   - 历史 `slice(-4)`；`recentQA` 传 1 轮（`app.js:1355-1363` 同步改为最近 1 轮、问 100 / 答 200；追问合并场景可传 2 轮，需要在请求时标记）；
   - 用户问题超过 320 字截断。
3. `src/main/llm.js:228-268` `streamAnswer`：先 `retrieveSnippets(settings.profile, question)` 再组 messages；`max_tokens` 改为 `Math.max([100,160,240,320,400][detail-1], style==='star'?420:0)`；打一条 debug 日志记录各块字符数（不含原文）。
4. `src/main/llm.js:8-35` 精简 system 提示（500 字左右），保留硬约束：还原 ASR 错字、先结论后要点、不编造、缺失用占位符/定性说法、语言跟随、只输出正文；口语模式保留不要 Markdown/列表。
5. `src/main/llm.js:37-43` `DETAIL_RULES` 同步精简；`ANSWER_STYLES`（未提交改动里有 `answer_style`）规则保持短句。
6. `app.js:1355-1363` 的 `recentQA` 组装改为最近 1 轮（问 100 字/答 200 字），历史 `slice(-8)` 改为 `slice(-4)`（同时更新传参处）。

**改造前后示例（2 万字简历 + 4000 字大纲）**：

| 项 | 改造前 | 改造后 |
| --- | --- | --- |
| system | ~1100 字 | ~500 字 |
| 简历/岗位 | 20000 + 岗位原文 | 1100 + 300 |
| 大纲 | 4000 | 700 + 检索片段 ≤500 |
| 历史 + 最近问答 | 800 + 1200 | 280 + 300 |
| 问题 | 100 | 100~320 |
| 合计 | **超 24000 字，触发 413** | **≤ 4000 字** |

#### 4.2.9 客户端交互、文案与首次引导

**建议新增 IPC**：

```js
// preload.js
pickResume: (payload) => call('resume:pick', payload),        // payload: { kind: 'resume'|'syllabus' }
profilePrepare: (payload) => call('profile:prepare', payload), // { job, resume, syllabus, force? } -> 清洗+规则 brief+meta
profileCompress: (payload) => call('profile:compress', payload) // 可选：走 /api/profile/compress
```

- `main.js` `resume:pick`：解析后调用 `normalizeImportText`，按 `kind` 生成规则 brief，返回：
  `{ ok, name, ocr?, text: clean, raw_chars, brief, brief_chars, meta: { raw_hash, brief_hash, method: 'rules' } }`。
- `main.js` 新增 `profile:prepare`：接收三个原始字段；若 `raw_hash` 与旧 `meta` 一致则直接复用旧 brief；否则重新 `normalizeImportText` + `buildResumeBrief/BuildSyllabusBrief`。返回完整 `profile` 对象（含 brief/meta）。
- `main.js` 新增 `profile:compress`（可选）：读本地 token/base_url，POST `/api/profile/compress`；失败返回 `{ok:false,error}`，渲染层不报错只保持规则版。

**设置页（`#profileResume` / `#profileSyllabus` 区域）**：

1. 上传完成（`uploadResume()`）：
   - textarea = 返回的清洗原文（同步镜像 `obProfile*`）；
   - 更新 hint：`已识别 12,000 字 · 提词精简版 1,080 字 · 文件：xxx.pdf`；
   - 更新隐藏状态 `pendingProfile.resume_brief/meta`；
   - 如果 token 过长在 hint 里加警告：`原文较长，模型只发送精简版；原文完整保留在本地，可随时编辑。`
2. 新增精简版预览（设置页与首次引导都可共用简单 `<details>` 或只读 `<pre>`）：
   - 标题：`查看发给模型的精简版（1,080 字）`，展开显示 `resume_brief`；只读，用户可以回原文改；
   - 可选按钮：`AI 精炼`（调用 `profileCompress`，显示 loading，成功写回 brief/meta 并 toast `已精炼为 980 字`；失败保留规则版并 toast `AI 精炼暂不可用，已使用本地精简版`）；
   - 按钮 `重新整理`：用当前 textarea 的原文重算规则版。
3. 手动编辑原文（`input` 事件）：
   - 标记 dirty；hint 显示 `原文已修改（12,300 字），保存时自动重新整理精简版`；
   - 不改 brief，也不每次敲字重算；保存时调用 `profilePrepare` 一次。
4. 保存（设置页 `saveSettings` 与首次引导保存两处）：
   - 调 `api.profilePrepare({ job, resume, syllabus })` 得到完整 profile，再 `api.saveConfig({... , profile: prepared})`；
   - 保存成功后刷新 hint/预览；保存失败保持界面原值并提示。
5. `bindCharCount()`（`app.js:4964-4976`）改造：除了 `n / 20000 字`，追加精简版字数；20000 上限保留。
6. 首次引导（`obProfileResume` / `obProfileSyllabus`）：
   - 现有 `uploadResume` 的镜像逻辑要同步 brief 状态：`profileResume ↔ obProfileResume` 镜像原文时，brief 也跟随同一份 `pendingProfile`；
   - 打开首次引导 `openOnboarding()`（`app.js:5935-5948`）时从 `cfg.profile.resume_brief` 恢复展示；
   - 完成引导保存（`app.js:6027-6029`）必须带上 brief/meta，否则前面生成的精简版会被丢掉；
   - 首次引导只显示字数/精简提示，不强制放 AI 按钮，减少步骤干扰。

**文案建议（统一）**：

- 默认 hint：`支持 txt / md / docx / pdf（扫描版自动本地 OCR）· 原文仅保存在本机`
- 导入成功：`已识别 12,000 字，已整理为 1,080 字提词版（原文仍保留，可编辑）`
- 超大原文警告：`原文较长，每道题只发送精简版（约 1,080 字）；原文完整留在本地。`
- 未识别结构：`未识别到标准简历结构，已按原文截取精简版；可在下方查看。`
- AI 不可用：`AI 精炼暂不可用，已使用本地精简版。`

#### 4.2.10 服务端兜底与旧客户端兼容

- 旧客户端（0.3.7 及以前）仍会发原始 2 万字简历：
  - 服务端保留 `RELAY_MAX_MESSAGE_CHARS=24000`，不要在服务端直接截断用户消息（容易截掉问题或格式）；
  - 在 relay 入口记录日志（仅长度）：`[relay] user=20 msgs_chars=21340`，超过 6000 字打点告警，便于评估旧版本占比；
  - 等 0.3.8 覆盖率足够后，再考虑把服务端上限降到 8000 并在 `/api/app/config` 下发 `min_supported`。
- `llm_usage` 表新增 `purpose TEXT NOT NULL DEFAULT 'chat'`（`chat` / `profile_brief`），后台成本看板可以把导入精炼单列。
- 多产品（interview / ops）：`profile` 目前是客户端本地配置，不受产品隔离影响；如果以后做云端简历存储，需按 `product_slug` 隔离。

#### 4.2.11 测试用例与验收（导入/精简）

| 编号 | 输入场景 | 预期结果 |
| --- | --- | --- |
| P1 | 15,000 字简历（含重复页眉 5 次、页码、PDF 断行、自我评价 800 字、5 段经历） | 清洗后无重复页眉/页码；断行被合理合并；`resume_brief` ≤1100 字；无自我评价/电话/邮箱；保留 ≥3 个量化数字与核心技术栈 |
| P2 | 5,000 字大纲（章节 + 大量例题/解析） | `syllabus_brief` ≤700 字；保留所有一级/二级标题；无「例题/解析」正文 |
| P3 | 300 字短简历 | `resume_brief` 基本等于清洗原文，不误删内容 |
| P4 | 无标题/扫描 OCR 纯段落简历 | 走兜底截断，不抛异常；meta 标记 fallback；UI 有提示 |
| P5 | 保存后重启应用；打开设置页与首次引导 | brief/meta 已持久化（验证 `DEFAULTS.profile` 已加字段）；两处显示一致 |
| P6 | 手动修改简历后再保存 | `raw_hash` 变化 → 重新生成规则 brief；未修改时复用缓存不重算 |
| P7 | 20,000 字简历 + 3,000 字大纲 + 20 道题（含 3 道项目追问、2 道无关题） | 每次请求 messages ≤4000 字符；3 道项目追问带对应项目片段（总片段 ≤500 字）；2 道无关题不带无关原文；不再出现 413 |
| P8 | 同一问题连续追问 | 检索片段优先同章节片段；历史仅最近 4 句、问答仅 1 轮 |
| P9 | 未登录/断网/接口 429/超时点 AI 精炼 | 自动保留规则版 brief，不阻塞保存，有可读 toast |
| P10 | 旧配置无 `resume_brief` 字段升级 | 能正常启动；首题使用「截断原文」回退；打开设置后自动补规则 brief |

**自动化建议**：把 `normalizeImportText` / `buildResumeBrief` / `buildSyllabusBrief` / `buildPromptSections` / `retrieveSnippets` 做成纯函数导出，补 Node 单测（fixture 文本放 `test/fixtures/profile/`，如没有测试脚本可加 `npm run test-profile`）；上线前在开发环境抓一次 `/v1/chat/completions` 请求体的 `messages` 总字符数与各块长度，和上表核对。

#### 4.2.12 实施 Checklist（给实施同学照着勾）

1. `config.js` 的 `DEFAULTS.profile` 加字段；确认 `merge()` 保存生效。
2. 新建 `src/main/profile-opt.js`，实现并单测 `normalizeImportText`、`buildResumeBrief`、`buildSyllabusBrief`、`retrieveSnippets`、`assembleBudget`。
3. 改 `resume.js`/`main.js` 的 `resume:pick` 返回清洗与规则 brief；`preload.js` 暴露新 IPC。
4. 改渲染层 `uploadResume`、两处保存逻辑、`bindCharCount`、精简预览与文案；首次引导同步。
5. 改 `llm.js`：`profileBlock`、`buildMessages`、`streamAnswer` 检索接入、system 提示精简、`max_tokens`、日志字符数。
6. （可选）服务端加 `/api/profile/compress` + `llm_usage.purpose`，渲染层加「AI 精炼」按钮与失败回退。
7. 跑 4.2.11 的 P1~P10，并记录改造前后单题 prompt 字符数、token、费用对比到 CHANGELOG。
8. 发客户端 0.3.8：`HANDOVER.md §3` 构建（`--publish never`）→ 校验 SHA256 → 上传 → 更新官网/发布接口；同时在服务端加 `msgs_chars` 告警日志观察旧客户端残留。

---

### 4.3 P0-3：ASR 降本与准确性

#### 客户端行为

1. **默认本机识别**：`config.asr.provider` 默认 `llama`（现状如此）。首次引导里把本地模型下载作为默认路径；0.6B 档足够面试现场用，不要默认推 4.4GB 大模型。
2. **选择云端必须明确确认 + 明示成本**：设置页「云端识别」旁显示「约 1.5 元/小时，由平台承担；本机识别免费」。切换时弹确认条。
3. **去掉静默兜底**：`src/main/asr.js:503-536` 本地优先时，本机单次失败不要立刻切云端。建议：
   - 本机失败先重试 1 次；
   - 仍失败则抛出可读错误，让用户决定「重试本机 / 本轮临时切云端（消耗平台额度）」；用户显式允许 `allow_cloud_fallback=true` 时才自动切，并受每日额度约束；
   - 切云端后界面**持续显示**「当前：云端识别（平台承担）」横幅，而不是一次性 toast。
4. **传真实时长**：`handleSegment` 已有 `seconds`；沿 `api.transcribe → asr.transcribe → transcribeRelay` 透传 `duration_ms = Math.round(seconds * 1000)`（当前 `asr.js:407-421` 的请求体没有该字段）。
5. **减少无效云端调用**：
   - VAD 输出丢弃 < 0.8~1.0 秒的纯噪声段（需要保留短问句时可设 0.6 秒 + 能量阈值）；
   - 同一说话人两段间隔 < 350ms 时先合并再送识别；
   - 空识别/静音段不重试；
   - 具体阈值用现有录音样本回放，确认不漏题后再上（参考 `TESTING.md`）。

#### 服务端

1. **修成本估算**：`ASR_FORMATS['ogg-opus'].bytesPerSec` 从 4000 改为 3000（24kbps = 3000 B/s，另留少量容器开销，可用 3100），或解析 Ogg/Opus 头得到真实时长；`audioMs = min(max(declaredMs, estimatedMs), limitMs)`（已有逻辑，`server.js:2008-2020`）。
2. **无语音也要有策略**：`ASR_RESPONSE_HAVE_NO_WORDS`（`server.js:2084-2099`）目前仍按 `costMicros` 记账。确认上游对无语音段是否计费：
   - 计费：保留记账但 `ok=0/error='no_words'`，让后台能看出噪声率；
   - 不计费：`costMicros=0`。
   同时客户端噪声过滤减少这类调用。
3. **上限**：设置 `DAILY_COST_CAP_CENTS=100`（统一含 ASR+LLM+视觉）。若要单独先压 ASR，可临时把 `ASR_DAILY_COST_CAP_CENTS` 从 500 调到 100~150（单位分；`0` 是不限，别配成 0）。
4. **看板**：后台 ASR 面板增加 `calls / audio_seconds / cost` 按天、按用户，标出云端占比。

#### 验收

- 用同一段 24kbps Opus 上传，库中 `audio_ms` 与真实时长误差 ≤ 5%；客户端传了 `duration_ms` 时以较大者为准。
- 本机正常时，跑 10 分钟识别，`asr_usage` 无新增云端记录。
- 本机故意失败：不再静默转云端；只有用户确认或 `allow_cloud_fallback` 且额度未满才转，界面有持续提示。
- 开启 `DAILY_COST_CAP_CENTS=100`，超限后 ASR/LLM/视觉统一 429。

---

### 4.4 P1-2：换便宜的模型/订阅（先测再换）

**接口层已经支持只改配置切换**，不需要发新客户端：

- 服务端环境变量：`UPSTREAM_BASE_URL`、`UPSTREAM_API_KEY`、`RELAY_MODEL`（强制覆盖）或 `OFFICIAL_MODELS`（逗号分隔白名单）。
- 客户端通过 `GET /api/models` 取 `default_model` 与 `models` 列表（当前线上返回 `default_model: deepseek-chat`）；`server.js` 的 `OFFICIAL_MODEL_LIST`、`/v1/models` 同步生效。
- 注意：`ops.echoq.cn` 的文案/配图接口也复用同一组上游 Key（`/opt/echoq-cloud/ops_api.js`），换渠道时两个产品都要回归，成本也要按 `product_slug` 分开统计。

**关于「便宜订阅」**：
- API 渠道的「包月/资源包」可以比按量便宜，但购买前核对：有效期、是否区分输入/缓存/输出单价、RPM/并发限制、是否支持流式、是否支持 `stream_options/include_usage`（用于我们记账）、模型版本是否固定、超额计费、发票。
- **不要先买长期包**：先完成 4.1~4.3，把同样 200 题的 token 降下来，再拿同一批题去横评 2~3 个候选，按「每 200 题成本 / 质量 / p95 延迟 / 限流」选型。
- 候选池建议（以实际报价为准）：现有 `deepseek-chat`；国内便宜档 OpenAI 兼容模型（如 Qwen Flash/Turbo 系、GLM Flash 系、豆包 Lite 系等）；要求**非推理模式**（别让模型输出 thinking，`reasoning_effort`、`best_of`、`max_completion_tokens` 等参数继续丢弃）。

**横评方法**：
- 固定 30 题：技术题 10（含代码/算法）、行为题 8、简历追问 6、事实题 3、英文题 3；配一份固定简历。
- 每模型：记录每题 prompt_tokens、completion_tokens、耗时、成本；人工按「可直接口语作答 / 有无编造 / 是否遵循结论+要点 / 语言」打分。
- 填入下表后选默认模型：

| 候选 | 输入价 | 缓存价 | 输出价 | 200题估算成本 | 质量分(1-5) | p95延迟 | RPM限制 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `deepseek-chat` |  |  |  | 0.7 元（实测） | 基线 |  |  |  |
| 候选 B |  |  |  |  |  |  |  |  |
| 候选 C |  |  |  |  |  |  |  |  |

**路由建议（可选，P1 后段）**：
- 默认走便宜模型；用户点「重新生成」或题目很长/含代码算法关键词时走强模型（可用 `OFFICIAL_MODELS` 暴露两个模型，由客户端或服务端按请求参数选择）。
- 主模型 5xx/429 时自动回退到备模型（记录 `model` 与实际 `cost_micros`）。
- 改动后先灰度某个产品/用户，观察一周成本和质量再全量。

---

### 4.5 P1-3 与 P2 其他优化

- **重复题/连问合并**：现有相似度合并阈值 0.82（`FEATURE-PLAN.md` 有记录），对 ASR 错字重写可加「编辑距离/拼音相似」；同一题自动作答间隔至少 8~10 秒，避免连续触发。
- **自动作答并发**：同一用户同一时刻只允许 1 个自动回答请求（`RELAY_MAX_CONCURRENT=2` 保留给手动重答）。
- **限流**：`RELAY_RPM` 下调到 15；`ASR_RPM` 保持 20。
- **告警**：后台今日总成本超过阈值（如 20 元）时总览红条；P2 可接邮件。
- **P2 混合 ASR**：先本地识别，仅当本地置信度低/返回空且命中问句特征时才送云端；或者评估更便宜的云端 ASR 模型/流式接口，但必须先有相同样本的 CER 对比。
- **P2 缓存**：确认各渠道对「稳定前缀」的自动缓存规则（最小 token 数、生效延迟），把所有稳定内容前置；客户端不要在多题之间改 system/背景。
- **全免期文案**：账号页/设置页明确「本机识别免费；云端识别与官方模型由平台承担额度，每日有上限」。

---

### 4.6 启动引导（首次初始化 Onboarding）优化（详细实施）

> 目标：从“让用户配完就行”改成 **默认本机识别、成本透明、不自动切云端、跳过不丢已填内容、组合可校验、随时可续配**。这既是降本点，也是首次使用体验的修复。

#### 4.6.1 现状代码链路

| 环节 | 位置 | 现状 |
| --- | --- | --- |
| 引导面板 | `src/renderer/index.html:816-973` `#onboarding` | 4 步 sheet：1 语音识别、2 岗位、3 个人资料、4 大模型与账号 |
| 步骤定义 | `src/renderer/app.js:5784-5801` `OB_STEPS`；`5803-5807` `obStep/obProvider/obLlmMode/obJob` | 4 步文案；状态只存在内存变量，不持久化 |
| 打开 | `app.js:5949-5978` `openOnboarding()` | 从 `cfg` 回填；调用 `refreshAssets/refreshAsrStatus/renderHardware` |
| 切步 | `app.js:5912-5934` `obSetStep()` | 改标题/高亮/显隐 pane/按钮文案；`app.js:5937-5947` 登录状态 |
| 硬件检测 | `app.js:5980-6007` `renderHardware()` | **低配（`hw.tier==='cloud'`）且本机资源未就绪时，自动把 `obProvider` 设为 cloud，并直接改设置页下拉 `#asrProvider`** |
| 保存 | `app.js:6015-6046` `onboardingPatch()` | 只提交 `asr{provider,hotwords,own creds}`、`llm`、`profile{job,resume,syllabus}`、`setup` |
| 完成 | `app.js:6048-6086` `finishOnboarding()` | 只校验自定义大模型；不校验自定义 ASR、不校验云端是否登录、不处理本机模型未就绪 |
| 跳过 | `app.js:6088-6099` `skipOnboarding()` | **只保存 `setup.done=true, hero_done=true`，前面所有选择全部丢弃** |
| 事件 | `app.js:6101-6171` `bindOnboarding()` | 最后一步 `obSkip`/关闭按钮实际调用 `finishOnboarding()`（文案“下次再说”但语义是完成） |
| 登录联动 | `app.js:3292-3296` | 登录成功后若停在最后一步，自动 `finishOnboarding()` |
| 重开 | `app.js:3622-3626` `reopenOnboarding()` | 重置 `obStep=1` 再打开（设置里的“重新运行初始化引导”） |
| 模型下载 | `app.js:2426-2519` `fillTierSelect/renderTierAction/tierAction` 等 | 本机档位选择、下载共用设置页与引导页 |
| 服务端配置 | `server/server.js:184-214` `FEATURES/PRICING`，`258-271` `appConfigResponse()`；`GET /api/app/config` 在 `758-768` | 返回 `pricing/features/entitlements` 等；本地快照没有 `free_mode` 字段，以生产版本为准（当前线上全免期 `price_per_minute=0`） |

#### 4.6.2 现状问题清单（按严重度）

**P0（直接导致成本/卡死）**

1. **低配自动切云端且没有任何成本提示**：`renderHardware()` 5996-6003 在 `hw.tier==='cloud'` 且 `!(assets && assets.ready)` 时把 `obProvider` 改成 `cloud`，还顺手改了设置页的 `#asrProvider` 下拉。用户没有主动选择、也没看到“云端识别由平台承担成本/额度”。线上唯一重度用户 529 次全部走云端 ASR，这是头号嫌疑。
2. **异步竞态**：硬件检测是异步的；用户如果先点了「本机识别」，检测回来后又被覆盖成云端。且在引导未完成时改 `#asrProvider` 会留下脏 UI 状态。
3. **跳过丢配置**：`skipOnboarding()` 只存 `setup` 两个布尔值，第 2/3/4 步选过的岗位、热词、资料、识别/模型配置全部丢失。
4. **配置组合不校验**：
   - 选「自定义识别」但三个输入框全空也能完成，之后识别直接失败；
   - 选「云端识别」+「自定义大模型」+ 未登录也能完成，但云端 ASR 服务端通过 `resolveRelayUser` 取账号（`server/server.js:1948-1961`），第一次收音必失败；
   - 官方大模型未登录时点“下次再说”直接退出，主界面没有持续提示。
5. **计费文案过期**：第 4 步写“登录后按实际使用时长扣费”（`index.html:947`、`app.js:5799`），但线上是全免期（`price_per_minute=0`）；用户既不知道平台承担成本，也不知道有每日额度，容易无感重度使用。
6. **本机模型未就绪就结束引导**：`finishOnboarding()` 里如果 `provider='llama'` 但模型没下载好，只是 `setDot('busy','ASR 未就绪')` 后关闭；用户回到主界面点收音才被拦住，很容易改去选云端。

**P1（体验/维护性）**

7. **下载进度不可见**：进度条 `#obProgress` 只在第 1 步，切到其他步后看不到；用户不知道下载还在不在跑、是否完成。
8. **步骤重复且偏重**：原第 2 步选岗位、第 3 步又填“岗位/面试背景”，信息重叠；4 步可压缩为「识别 → 账号与模型 → 岗位资料 → 确认」。
9. **按钮语义混乱**：最后一步 `obSkip` 文案“下次再说”，实际却调用 `finishOnboarding()` 保存并结束；关闭 ✕ 行为同 `obSkip`，且对未登录/未下载状态无任何拦截说明。
10. **重新运行引导从第 1 步开始**：已配置好的用户想改一项，要重新过 4 步；应从摘要/确认页进入，通过「修改」跳转。
11. **登录后自动完成**：`app.js:3292-3296` 依赖“登录只在最后一步”；如果步骤重排，这段必须同步改，否则登录成功会直接结束引导。
12. **共用下拉的副作用**：引导页的档位选择和设置页共用 `fillTierSelect()`，但引导中的选择只有点“完成配置”才真正保存；中途改全局 `#asrProvider` 容易出现“界面变了但配置没变”。

#### 4.6.3 目标流程（4 步，与原壳不变，内容重排）

保留 4 步的 UI 骨架与进度点，减少样式/结构改动；调整 `OB_STEPS` 顺序与 pane：

| 步骤 | 新标题 | 内容 | 为什么 |
| --- | --- | --- | --- |
| 1 | 先准备语音识别 | 本机识别（默认推荐）/ 云端识别（明示平台承担）/ 自定义 Key（高级） | 默认免费本机，云端不自动选、说清成本 |
| 2 | 大模型与账号 | 官方接入 / 自定义 Key + 账号登录 + 动态计费/额度说明 | 云识别和官方模型都需要登录，提前解决；避免最后一步被登录卡住 |
| 3 | 岗位与资料（可选） | 岗位卡片 + 热词 + 背景/简历/大纲（合并原 2、3 步，导入走 4.2 清洗与精简） | 减少一步，资料可跳过、可后补 |
| 4 | 确认并开始 | 状态摘要清单 + 阻断项 + 「开始使用」/「稍后再说」 | 完成前检查所有组合，结束后知道当前模式 |

> 若本次只想先修成本与 bug、不想动步骤结构：按 **4.6.9 最小改动清单** 做，保持原 4 步顺序，只改文案/默认值/校验/持久化，后续再做重排。

#### 4.6.4 Step 1：语音识别（成本透明 + 禁自动切云端）

**选项卡片与文案**（`#obAsrMode`，`index.html:838-851`）：

| 选项 | 主文案 | 副文案（建议） | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `llama` 本机识别 | 本机识别 | 免费 · 离线 · 需下载模型 | **默认选中** | 推荐档由 `assets` 的 `recommended` 决定；显示大小 |
| `cloud` 云端识别 | 云端识别 | 免下载 · 需登录 · 平台额度承担 | 不自动选 | 选中后显示成本说明卡；未登录时提示下一步登录 |
| `own` 自定义 Key | 自定义识别 | 自备服务 · 自行承担费用 | 高级 | 输入框折叠放在高级区，需校验完整 |

改动点：

1. **删除 `renderHardware()` 里的自动切换**（`app.js:5996-6003`），不再改 `obProvider`，也不再碰 `$('asrProvider').value`。替换为只读提示：
   - 当 `hw.tier === 'cloud'`：在 local 卡片下增加一行 `.ob-note.warn`：`检测到本机性能偏紧，可先试小型本机模型；若卡顿再切云端（由平台额度承担，约 1.5 元/小时）。`
   - 仅此而已，默认仍是用户/配置当前值（新用户为 `llama`）。
2. 加 `let obProviderTouched = false`；监听 `#obAsrMode` 点击时设为 true；`renderHardware` 完成时只更新提示文案，不再依赖 touched 改任何选择（保留 touched 供埋点/调试）。
3. **成本说明动态化**：启动/打开引导时读取 `appCfg`（来自 `GET /api/app/config`，落一份到 `state.appConfig`），按字段渲染副文案/说明卡：
   - 若 `pricing.price_per_minute === 0` 或 `pricing.free_mode === true`：`当前全免期：云端识别与官方模型由平台承担成本（云端识别约 1.5 元/小时），单账号每日额度约 ${daily_cost_cap_yuan} 元；重度使用建议改用本机识别或自定义 Key。`
   - 否则：`官方接入按分钟计费：${price_per_minute} 元/分钟；云端识别由平台按量承担（每日上限约 ${daily_cost_cap_yuan} 元）。`
   - 字段缺失时兜底用 `本机识别免费；云端识别由平台承担额度`，不要写死“按使用时长扣费”。
   - 服务端在 `/api/app/config` 增加 `limits: { daily_cost_cap_cents }`（与 4.1 的 `DAILY_COST_CAP_CENTS` 同源）；如生产已有 `pricing.free_mode` 沿用它。
4. **本机模型区**：
   - `obModelTier` 默认选 `recommended`（现有 `fillTierSelect()` 已支持）；文案显示 `约 0.9 GB`。
   - 主按钮 `obDownloadAll` 文案：未下载时 `下载推荐模型（约 ${size}）`；下载中禁用并显示 `下载中`；已下载未启用 `使用此模型`；使用中隐藏（沿用 `renderTierAction`，补中文案即可）。
   - **下载进度持久可见**：在 `#onboarding .sheet-head` 的 `#obStepLabel` 旁加 `#obDownloadBadge`（如 `下载中 45%`），或在 footer 上行加细进度条；切换步骤不隐藏下载任务，但页头徽标常驻；`downloadOne`/`onAssetProgress` 更新它。
   - 允许在下载中点击“下一步”，但完成时按 4.6.7 处理未就绪。
5. **自定义识别校验**：新增 `obAsrFieldsComplete()`：
   ```js
   const base = $('obAsrBaseUrl').value.trim();
   const key = $('obAsrApiKey').value.trim();
   const model = $('obAsrModel').value.trim();
   return /^https?:\/\//i.test(base) && Boolean(key) && Boolean(model);
   ```
   点击“下一步”时若 `obProvider==='own'` 且不完整：`toast('自定义识别还差参数：接口地址、API Key 和模型名', true)`，聚焦第一个空输入框，不切步。
6. 云端选择后的提示：`#obCloudFields` 文案改为
   - 标题 `云端识别（由平台承担额度）`
   - 副文案 `无需下载；需要登录官方账号；全免期每日单账号额度约 ${x} 元，超出后请明天再试或改用本机识别。`
   - 在 addon 位置增加 `当前登录状态：已登录/未登录（下一步登录）`，随 `authState` 更新。
7. 移除/弱化“low 配自动 cloud”的旧逻辑后，保留本机默认意味着**默认路径云端费用为 0**；云识别只作为显式选择出现。

#### 4.6.5 Step 2：大模型与账号（原 Step 4 迁移）

从 `index.html:934-965` 的旧 pane 4 改成新 pane 2；逻辑沿用 `#obLlmMode` 分段：

1. **官方接入（默认）**：
   - 登录状态卡（`#obOfficialCard`）：未登录 → 显示 `登录后即可使用官方模型` + 内联主按钮 `登录 / 注册`（调用现有 `openAuthGate()`，复用主界面登录层）；已登录 → 显示邮箱 + `已登录`，按钮变为普通状态。
   - **动态计费/额度文案**（替换 `index.html:947` 和 `OB_STEPS[3].desc` 的“按实际使用时长扣费”）：
     - 全免期：`当前全免期：官方模型与云端识别由平台承担（每日单账号上限约 ${x} 元）；重度使用建议填自己的 Key。`
     - 计费期：`官方接入按 ${price_per_minute} 元/分钟计费，登录后可用。`
     - 可选：若服务端 `/api/account/me` 或 usage 接口能返回当日已用额度，显示 `今日已用 ${used} / ${cap} 元`；没接口则先只显示上限。
   - **已登录但云识别被选**：自动消除 4.6.2 第 4 条阻断项；未登录点下一步进入第 3 步不强制登录，但完成前校验（见 4.6.7）。
2. **自定义 Key（高级）**：
   - 保持现有 3 个输入框；校验同现有 `obLlmFieldsComplete()`，额外要求 `base_url` 以 `http(s)://` 开头；文案注明 `只保存在本机，不消耗平台时长/额度`。
   - 选择自定义 Key 时，`hasAccess()` 不适用；如果同时选择了云端识别，仍需登录（阻断提示见下）。
3. **登录成功后的联动改造**（必须同步改 `app.js:3292-3296`）：
   - 原逻辑：`authState.logged_in && 引导打开 && obStep === 最后一步 → finishOnboarding()`；
   - 新逻辑：登录成功只调用 `renderOnboardAuth(); renderOnboardSummary(); updateObNextLabel();` 刷新界面，**不自动结束引导**；若登录弹层是从 Step 2 的“登录 / 注册”按钮打开的，可自动 `obSetStep(3)`（可选，需用户可感知），或停在 Step 2 让用户点“下一步”。
4. **账号卡展示条件**：官方模型模式或 `obProvider==='cloud'` 时都显示账号卡（云端识别需要登录），避免“自定义大模型 + 云端识别”看不到登录入口。

#### 4.6.6 Step 3：岗位与资料（合并原 Step 2 + Step 3）

1. HTML：把原 `data-pane="2"` 的 `#obJobGrid` 移到新 pane 3 顶部，下面接原 pane 3 的三个输入框（`#obProfileJob` / `#obProfileResume` / `#obProfileSyllabus`）与上传按钮；原 pane 2/3 合并为一个可滚动 pane。
2. 岗位卡片行为保持 `obSetJob()`（`app.js:5903-5910`）：
   - 点击卡片只更新 `obJob`、高亮、追加该岗位热词；
   - 若 `#obProfileJob` 为空则自动填入岗位名（别覆盖用户已输入内容）；
   - 再次切换岗位时，移除之前预设词再加新预设词（用 `HOTWORD_PRESETS` 比对），避免热词越积越多。
3. 资料区：
   - 标注“可选，可先跳过，进入主界面后在设置里补充”；
   - 上传按钮走 4.2 改造后的 `resume:pick`：回填清洗后的原文，hint 显示 `原文 12,000 字 · 提词精简版 1,080 字`，并保存 pending `resume_brief/syllabus_brief/meta`；
   - 引导里的 `onboardingPatch()` 必须把 brief/meta 一并写入 `profile`（同 4.2.2/4.2.9），否则前面生成的精简版丢失；
   - 若本次不做 4.2 的 brief 生成，至少保留原文清洗与“字数/超长会截断”提示，并在完成时仍能正常发送（走 4.2.8 的回退逻辑）。
4. 本步不设阻断：全部可跳过；`obNext` 直接进入 Step 4。

#### 4.6.7 Step 4：确认并开始（新增摘要页）

HTML 新增 `data-pane="4"`（替换旧 pane 4 的位置）：摘要容器 `#obSummaryList` + 阻断/警告区 `#obSummaryAlert`；由 `renderOnboardSummary()` 动态生成（每次进入 step 4 或状态变化时调用）：

```text
语音识别   本机识别 · 小型模型（已就绪）                 [修改]
大模型     官方接入 · 已登录 test@example.com             [修改]
资料       岗位：后端；简历：提词版 1,080 字；大纲：未填    [修改]
平台额度   全免期：本机识别免费；云端/官方模型每日上限约 1 元
```

- 每行「修改」= `obSetStep(对应步骤)`；资料行显示 `已填/未填` 或 `提词版 N 字`。
- 计费行只在官方模型或云端识别时显示；数据来自 `state.appConfig`。
- `getOnboardingBlockers()`（新增纯函数，返回阻断项数组）统一做组合校验：

| 条件 | 阻断/警告 | 文案 | 处理 |
| --- | --- | --- | --- |
| `obProvider==='own'` 且 `!obAsrFieldsComplete()` | 阻断 | `自定义识别还差参数：接口地址、API Key 和模型名` | 跳 Step 1 聚焦输入框 |
| `obLlmMode==='own'` 且 `!obLlmFieldsComplete()` | 阻断 | `自定义大模型还差参数：接口地址、API Key 和模型名` | 跳 Step 2 聚焦 |
| `obProvider==='cloud'` 且未登录 | 阻断 | `云端识别需要登录官方账号；请先登录，或改用本机识别/自定义识别` | CTA 打开登录层 / 跳 Step 2 |
| `obLlmMode==='official'` 且未登录 | 警告（允许暂不登录进入） | `官方模型需要登录后才能生成回答；也可以先填自己的 Key` | CTA 显示 `登录 / 注册`；次要按钮 `暂不登录，先进入` |
| `obProvider==='llama'` 且本机模型未就绪/下载中 | 警告 | `本机识别还没准备好` | 见下 |
| `obProvider==='cloud'` 且 `features.cloud_asr===false` | 阻断 | `当前服务端未开通云端识别，请改用本机识别` | 跳 Step 1 |
| 岗位/资料为空 | 不阻断 | `资料未填，可稍后在设置补充` | 仅灰色提示 |

- **本机未就绪的警告处理**（Step 4 内嵌卡片，三选一，绝不自作主张切云端）：
  1. `继续下载模型`（留在本步，显示页头进度，完成后自动变“已就绪”）；
  2. `先进入主界面，稍后下载`（保存配置并退出引导；主界面顶部常驻提示“本机模型未下载完成 · 继续下载速度约…”；点收音时引导去下载页/提示，不自动切云端）；
  3. `改用云端识别`（跳 Step 1 并选中 cloud，重新展示成本提示；若未登录先要求登录）。
- **CTA 与次要按钮**：
  - 无阻断 → 主按钮 `开始使用`；点击走 `finishOnboarding()`；
  - 有阻断 → 主按钮文案按阻断类型（`去登录` / `去下载模型` / `去补充参数`），点击跳对应步骤或打开登录层；
  - 次要按钮始终为 `稍后再说`；点击走 4.6.8 的“保存部分配置并退出”，不再丢弃。
- **`finishOnboarding()` 新流程**：
  1. `const blockers = getOnboardingBlockers(); if (blockers.some(b=>b.block)) { focus/jump; toast; return; }`
  2. 调用 `api.profilePrepare({...})`（若 4.2 已实现）生成完整 `profile`（含 brief/meta）；失败则退回原文清洗但仍可完成。
  3. 组装 `onboardingPatch(true)`：包含 `setup{ done:true, hero_done:false, skipped:false }`、`asr`（只有 own 才写自定义字段；cloud/llama 不残留旧 own 字段或按现有逻辑处理）、`llm`、`profile`（含 brief/meta）；
  4. `cfg = await api.saveConfig(patch); await refreshAll();` → `updateAsrMeta(); closeOnboarding(); syncIdle(); renderSourceBtn(); renderUserCard(); updateNotice();`
  5. 本机已就绪 → `api.warmupAsr()`（现有逻辑）；本机未就绪且用户选择先进入 → `setDot('busy','ASR 未就绪')` + 显示主界面未完成提示；`toast('初始化完成，可以开始使用了')`。
  6. 异常：保存失败仍退出引导但保留原配置（现有兜底保留），toast 错误信息。

#### 4.6.8 跳过/关闭不丢配置 + 主界面续配提示

1. **`skipOnboarding()` 改造**：
   - 从当前 UI 读取能保存的部分（不完整/无效的自定义 Key 不写，避免把坏配置落盘）：
     - `asr.provider`：若选了 own 但不完整，回退为当前 `cfg.asr.provider`（或 `llama`）；
     - 保存 `hotwords`（未选岗位则保持原值）、`llm.mode` 有效部分、`profile` 文本（不做 brief 生成也能保存原文，后台/下次打开设置时自动补规则 brief）；
     - `setup: { done: true, hero_done: true, skipped: true }`；
   - `api.saveConfig(patch)` → 更新 `cfg` → `closeOnboarding()` → `toast('已保存当前配置，随时可以在设置里继续完成')`。
   - 需要给 `DEFAULTS.setup` 增加 `skipped: false`（`config.js:91-94`，否则 `merge()` 不保存该字段）。
2. **关闭按钮 ✕ 与「稍后再说」统一**：任意步骤点击都走 `savePartialAndSkip()`（等同改造后的 `skipOnboarding()`）；最后一步的 `obSkip` 文案改为 `暂不完成，稍后再说`，明确它保存当前选择但不标记完全就绪；`btnCloseOnboarding` title 保持 `稍后再说`。
3. **主界面续配提示**：当 `cfg.setup.skipped === true` 或（`cfg.asr.provider==='llama'` 且本机模型未就绪）时：
   - 在现有 notice/banner 区域（`updateNotice()` 附近）展示一条可点击提示：`初始配置还没完成（本机模型未下载/未登录），点击继续 →`；
   - 点击调用 `openOnboarding()`；建议从 Step 4（摘要页）进入，已有内容无需重填；
   - `finishOnboarding()` 成功后把 `setup.skipped=false`。
4. **`reopenOnboarding()`**（`app.js:3622-3626`）：
   - 已处于 `setup.done=true` 的用户从设置里重开时，从摘要页（Step 4）开始而不是 Step 1；首次启动（done=false）从 Step 1 开始；
   - 仍重新读取 cfg 与资产状态，避免显示旧值。
5. **配置保存合并注意**：`config.js:206-218` 的 `merge()` 只拷贝 `DEFAULTS` 中已有的 key，所以新增 `setup.skipped`、`profile.resume_brief/syllabus_brief/meta` 必须先加到 DEFAULTS；`onboardingPatch()` 中不要提交与当前 provider 无关的失效字段（例如把旧 own Key 留在 `asr` 里）。

#### 4.6.9 最小改动清单（不想动步骤结构时先做这 6 条）

1. `renderHardware()` 删除自动切 cloud 和 `$('asrProvider').value` 副作用，改成只显示本机性能提示（4.6.4 第 1 条）。
2. Step 1 选项副文案 + 云端说明卡 + 计费/额度动态文案（4.6.4 第 3 条，配 `/api/app/config` 的 `limits`）。
3. `skipOnboarding()` 保存部分配置 + `setup.skipped` + 主界面续配提示（4.6.8）。
4. 组合校验：own ASR/LLM 字段完整；cloud 必须登录；服务端不支持 cloud 时阻断（4.6.7 表格，先不做重排也可把 `getOnboardingBlockers()` 接进 `finishOnboarding`）。
5. 本机未就绪的完成拦截/三选一，不再静默结束（4.6.7 警告处理）。
6. 登录成功后不再自动结束引导（改 `app.js:3292-3296`），并修正最后一步“下次再说”文案与行为。

#### 4.6.10 测试用例（O 系列）

| 编号 | 场景/操作 | 预期 |
| --- | --- | --- |
| O1 | 低配机器（`hw.tier==='cloud'`）首次打开引导 | 默认仍是本机识别；只多一条性能提示；`obProvider`、`#asrProvider` 不被改动 |
| O2 | 打开引导时硬件检测延迟返回；期间用户手点“本机识别” | 检测返回后选择保持本机，无竞态覆盖 |
| O3 | 选云端识别但未登录，Step 4 点开始 | 阻断并提示登录；跳转/打开登录层；登录后阻断消失 |
| O4 | 选云端识别 + 自定义大模型 + 未登录，Step 4 点开始 | 阻断：云端识别需要登录（或改用本机/自定义识别） |
| O5 | 选自定义识别但留空 Key 点下一步 | 不切步，toast 具体缺哪项，聚焦空框 |
| O6 | 选自定义大模型留空点完成 | 同现有：toast 阻断并停留 Step 2/4 |
| O7 | 第 1 步选云端、第 3 步填了简历；点“稍后再说” | 电源/简历等已保存（`cfg` 中可见）；`setup.skipped=true`；重启不丢；主界面有续配提示；重开引导从摘要页见已填内容 |
| O8 | 本机模型下载中切到第 2/3 步 | 页头下载徽标/进度仍可见；不中断下载 |
| O9 | 本机模型下载中直接点完成（未就绪） | 出现三选一警告，不自动切云端；选“先进入”后有主界面持续提示和继续下载入口 |
| O10 | 全免期（`price_per_minute=0`）打开 Step 2/4 | 不显示“按实际使用时长扣费”，显示平台承担/每日额度文案；付费模式下显示分钟单价 |
| O11 | Step 2 点击登录并成功 | 仅刷新登录状态与摘要；不自动关闭引导（除非显式点击开始）；退出登录后校验重新生效 |
| O12 | 引导第 3 步上传 1.2 万字简历 | 回填清洗原文，hint 显示原文与提词版字数；完成后 `cfg.profile` 持久化 brief/meta；重启后仍在 |
| O13 | 从设置点“重新运行初始化引导” | 打开 Step 4 摘要并展示当前识别/模型/资料；点「修改」可直达对应步骤 |
| O14 | 完成引导后重启 | `setup.done=true/skipped=false`，不再自动弹引导；主界面不再显示续配提示 |

#### 4.6.11 改动文件与实施 Checklist

**文件**：
- `src/renderer/index.html`：`#onboarding` 内 pane 顺序调整、选项文案、云端成本说明、Step 4 摘要/警告容器、页头下载徽标。
- `src/renderer/style.css`：`.ob-note`、`.ob-summary`、`.ob-alert`、`.ob-download-badge` 等样式（沿用现有暗色浅色变量）。
- `src/renderer/app.js`：`OB_STEPS` 重排；`renderHardware` 去自动切换；`obAsrFieldsComplete`；`obSyncMode` 文案；`renderOnboardSummary`；`getOnboardingBlockers`；`onboardingPatch` 带 brief/meta + partial；`finishOnboarding` 校验与三选一；`skipOnboarding` 保存部分；`reopenOnboarding` 起始步；`3292-3296` 登录联动；`bindOnboarding` 事件；`#obJobGrid` 热词去重。
- `src/main/config.js`：`DEFAULTS.setup` 加 `skipped: false`（以及 4.2 的 profile 字段）。
- `server/server.js`：`/api/app/config` 增加 `limits.daily_cost_cap_cents`（如无 `pricing.free_mode` 一并补）；无需改鉴权逻辑，但需与 4.1 的 `DAILY_COST_CAP_CENTS` 共享配置。
- 若与 4.2 同批做：`preload.js`/`main.js` 新增 `profilePrepare` IPC 等。

**Checklist**：
1. 删除自动切云端与 `#asrProvider` 副作用，加性能提示（O1/O2 通过）。
2. 做文案动态化：`state.appConfig` 接 `/api/app/config`，全免/计费两套文案，云端卡片显示额度与需登录（O3/O4/O10）。
3. 加 `obAsrFieldsComplete` 与 `getOnboardingBlockers`，接入 Next/Finish（O3~O6）。
4. 改 `skipOnboarding`/关闭按钮保存部分配置 + `setup.skipped` + 主界面续配提示（O7）。
5. 做 Step 1 下载持久进度 + Step 4 本机未就绪三选一（O8/O9）。
6. 改登录联动与重开起始步（O11/O13）。
7. 重排 4 步与新增摘要页（O12/O14）；若分批上线，先做 4.6.9 的 6 条，再发重排版。
8. 按 `HANDOVER.md §3` 发 0.3.8；在发布说明里写清“默认本机识别、云端不自动切换、跳过保留配置”。

---

| 编号 | 任务 | 位置 | 依赖 | 完成标准 |
| --- | --- | --- | --- | --- |
| T1 | 备份生产库；新增 `llm_usage` 表与 store 函数 | `/opt/echoq-cloud/store.js`（对应 `server/store.js`） | 无 | 表/索引建好，旧库无损 |
| T2 | relay 注入 `stream_options`、解析 usage、估算兜底、成本计算、写流水 | `/opt/echoq-cloud/server.js` | T1 | mock 测试通过；真实请求有记录 |
| T3 | 统一每日成本上限 `DAILY_COST_CAP_CENTS`，三个入口接入 | 同上 | T1/T2 | 超限 429，三接口一致 |
| T4 | 后台成本看板与用户成本明细 | `admin-ui.js` + admin API | T1-T3 | 页面/导出与 SQL 对账一致 |
| T5 | 客户端上下文预算 + system 精简 + max_tokens + 历史/问答收紧 | `src/main/llm.js`、`config.js` | 可与 T1-T3 并行 | 单次 messages ≤ 4000 字 |
| T6 | 上传清洗 + `*_brief` 生成/缓存 + 按题检索 + UI 提示（详设见 4.2.1~4.2.12） | `app.js`、`index.html`、`main` 配置读写 | T5 | 长简历场景通过 4.2.11 的 P1~P10 |
| T7 | ASR：默认本机/云端确认/禁静默兜底/持续横幅；`duration_ms`；`bytesPerSec` 修正；`no_words` 记账 | `src/main/asr.js`、`src/renderer/app.js`、`server.js` | 无 | 见 4.3 验收 |
| T8 | 噪声/短片段过滤与合并；重复题/节流/限流 | `src/renderer/audio.js`、`app.js` 等 | T7 | 回放样本不漏题，云端调用量下降 |
| T9 | 模型横评 + 配置切换 + 可选路由/回退 | 环境变量 + `ops_api.js` 回归 | T1-T8 | 填完对比表，成本与质量达标 |
| T10 | 文档与发布：`server/README.md`、`CHANGELOG.md`、`HANDOVER.md`；客户端 0.3.8 打包发布 | 按 `HANDOVER.md §3` | T5-T9 | 产物校验/上传/官网更新记录齐全 |
| T11 | 启动引导优化：成本透明、禁自动切云端、跳过保存、组合校验、摘要页（详设见 4.6） | `index.html`、`style.css`、`app.js`、`config.js`、`/api/app/config` | 可与 T5/T7 并行 | 4.6.10 的 O1~O14 通过 |

**建议上线顺序**：T1-T3 先上服务端（立刻能看见和止损）→ T5/T7/T11 发客户端 0.3.8 → T6 → T9 模型切换 → T4/T8 收尾。

**立刻可做的临时措施（不改代码）**：
- 在生产环境变量里把 `RELAY_RPM` 设为 15、`RELAY_MAX_TOKENS` 设为 768；
- 通过 systemd drop-in 或 env 文件把 `ASR_DAILY_COST_CAP_CENTS` 临时调到 100（注意别设 0）；
- 若确认云端 ASR 不是必需，可临时按上面限额度兜底，不建议直接清空 ASR 配置（会让选云端的旧客户端一直报错）。

---

## 6. 风险与回滚

| 风险 | 应对 |
| --- | --- |
| 精简 system / 截断简历导致回答质量下降 | 保留原文；预算常量做成可调配置；30 题 A/B 通过后再放开默认；必要时只降「历史/最近问答」先观察 |
| 上游不支持 `stream_options` | 环境变量开关 + 首次 400 自动重试去掉该字段；仍能靠字符估算记账 |
| 一天额度太低影响付费/真实用户 | `DAILY_COST_CAP_CENTS` 可按产品/阶段调；错误文案明确；后台可随时改配置重启生效 |
| 换模型后质量/限流不达标 | 保留 `UPSTREAM_*`/`RELAY_MODEL` 环境变量回滚；路由层保留主备回退 |
| 旧客户端仍发送长 prompt / 旧 ASR 无 `duration_ms` | 服务端保持向下兼容；`bytesPerSec` 修正只影响记账不影响识别；中转 usage 捕获对客户端透明 |
| 数据库迁移 | 升级前备份 `app.db`（`sqlite3 .backup` 或复制 + wal）；只新增表/索引，可回滚代码不删表 |

---

## 7. 关键位置与部署信息

**客户端（本仓库）**
- `src/main/llm.js`：`STRUCTURED_SYSTEM`/`ORAL_SYSTEM`、`DETAIL_RULES`、`profileBlock`、`buildMessages`、`streamAnswer`（max_tokens）。
- `src/main/asr.js`：`transcribe`、`transcribeRelay`、本机失败兜底逻辑。
- `src/main/config.js`：`profile`、`asr.provider`、`llm.*` 默认值。
- `src/renderer/app.js`：`uploadResume`、`bindCharCount(20000)`、`recentQA` 组装、ASR 路由提示、设置页。
- `src/renderer/opus.js`：24kbps 编码参数。
- `src/renderer/index.html` / `style.css`：设置页成本提示、摘要展示、云端识别确认条。

**服务端**
- 生产目录：`/opt/echoq-cloud/`（`server.js`、`store.js`、`admin-ui.js`、`admin.js`、`ops_api.js` 等，2026-12-04 版本，比本仓库 `server/` 新，改前先对齐两者差异）。
- 数据：`/srv/interview-copilot/data/app.db`；备份目录 `${DATA_DIR}/backups`。
- 服务：`systemd` 单元 `echoq-cloud.service`（`127.0.0.1:8787`，Nginx 443 反代）；环境文件在 `/etc/interview-copilot/*.env`（含上游 Key 与 ASR Key，**不要打印或提交内容**）。
- 日志：`journalctl -u echoq-cloud`（`[http] POST ...`）；Nginx 访问日志 `/var/log/nginx/ysc.access.log`（`/v1/*` 与 `/api/*`）、`ops` 域名同机。
- 发布客户端按 `HANDOVER.md §3`：构建固定 `--publish never`，产物校验 SHA256，上传 `dl.job.echoq.cn` 并更新官网/发布接口。

**基线 SQL（改前/改后对比用）**
```sql
-- 当日 LLM/ASR 成本（UTC+8）
SELECT 'asr' kind, provider, model, COUNT(*) calls, SUM(cost_micros)/10000.0 AS yuan
FROM asr_usage WHERE created_at >= '2026-12-16T16:00:00Z' GROUP BY provider, model
UNION ALL
SELECT 'llm', '', model, COUNT(*), SUM(cost_micros)/10000.0
FROM llm_usage WHERE created_at >= '2026-12-16T16:00:00Z' GROUP BY model;
```

---

## 8. 一句话总结给实施者

> 先用 `llm_usage` 把 DeepSeek 花费拦在可见上限内；客户端把简历/大纲做成「原文留本地 + 精简摘要 + 按题检索片段」，system/历史/max_tokens 一起瘦身；ASR 默认本机、云端显式确认并修准计时；最后用固定题集横评便宜模型/套餐再切换。预计同样 200 题/天从约 1.5 元降到 0.2~0.4 元以内。

/* 大模型：流式生成候选人可以照着说的回答。
 *
 * 网关是 OpenAI 兼容的，直接走 /chat/completions + stream。
 */
const config = require('./config');
const auth = require('./auth');
const profileOpt = require('./profile-opt');

/* 提示词预算（字符）：单次请求 messages 序列化后硬上限 4000 字。
 * 顺序固定为 system → 岗位/简历/大纲/片段 → history → recentQA → 当前问题，稳定前缀便于命中上游缓存。 */
const PROMPT_BUDGET = {
  system: 700,
  job: 300,
  resume: 1100,
  syllabus: 700,
  snippets: 500,
  history: 280,
  recentQA: 320,
  question: 320,
  total: 4000,
};

const STRUCTURED_SYSTEM = `你是候选人面试现场的回答提词器，适用于任何行业岗位。面试官的话来自语音识别，可能有同音错字、漏字或断句，先结合上下文还原问题再回答。
要求：
1. 先判断题型：专业题给行业术语和可验证结论；行为题用 STAR 压缩；开放题给有取舍的观点；事实题（姓名、年龄、学历、年限、薪资等）只答事实，不扩展。
2. 第一行用【结论】给一句话核心观点，能直接说出口。
3. 再按【回答详略】给要点：每条一句话、不超过 30 字，带具体动作、对象和结果，不写空话。
4. 第一人称口语，像真人说话；不要“首先/其次/综上所述”等播音腔，不复述问题，不写旁白。
5. 背景里没有的姓名、年龄、学校、公司、项目、年限、数字、指标绝不编造；缺失用「[姓名]」「[学校]」等占位或定性说法（如“不多”“明显下降”）。需要案例但没有真实细节时用概括说法，不留括号提示。
6. 回答语言跟随提问语言；英文提问用英文回答。
只输出答案正文：第一行【结论】，之后每行一条要点。只出现一次【结论】，不要【回答详略】【要点】等小标题，不要前言、后记、括号备注。`;

const ORAL_SYSTEM = `你是候选人面试现场的回答提词器，适用于任何行业岗位。面试官的话来自语音识别，可能有同音错字、漏字或断句，先还原问题再回答。
要求：
1. 开口第一句直接给结论，第一人称口语，像真人说话；不复述问题。
2. 全部用短句，一句一个意思，尽量不超过 25 字。
3. 用口语词，不要“首先、其次、此外、综上所述、值得注意的是、总的来说、由此可见”等书面过渡；不要“你可以回答、建议你”等旁白。
4. 只输出可以直接念出来的正文：不要 Markdown、列表符号、编号、加粗、【】标签、括号备注、结尾总结或反问。
5. 专业题带术语和可验证结论；行为题用 STAR 讲清情境、行动、结果；开放题给有取舍的观点；事实题只答事实，不扩展。
6. 背景里没有的姓名、年龄、学校、公司、项目、年限、数字、指标不要编造；缺失用「[姓名]」「[学校]」等占位或定性说法（如“不多”“占比较低”）；需要举例但没有真实细节时用概括说法，不留占位提示。题干里的关键前提、阈值和数字必须说全，条件不能省略。
7. 回答语言跟随提问语言；英文提问用英文回答。
不要输出解释、前言、后记或任何格式说明。`;

const DETAIL_RULES = {
  1: '回答详略：极简，1-2 句、40 字内，只给结论和最关键理由。',
  2: '回答详略：简洁，2-3 句、60-100 字，结论加一条支撑。',
  3: '回答详略：标准，3-5 句、100-160 字，结论之后给两三个具体做法。',
  4: '回答详略：详细，5-7 句、160-260 字，补一个具体做法或结果。',
  5: '回答详略：深入，6-9 句、260-360 字，讲清取舍、风险或结果，不要空泛。',
};

function detailRule(detail) {
  const value = Math.max(1, Math.min(5, Number(detail) || 3));
  return DETAIL_RULES[value];
}

function clipText(text, max, suffix) {
  const value = String(text || '').trim();
  if (value.length <= max) return value;
  const tail = suffix || '…';
  return value.slice(0, Math.max(0, max - tail.length)) + tail;
}

/* 按预算拼背景块；没有 brief 时退回截断后的原文，兼容旧配置。 */
function profileBlock(profile, snippets) {
  const lines = [];
  if (profile && profile.job && String(profile.job).trim()) {
    lines.push(`【岗位 / 面试背景】\n${clipText(profile.job, PROMPT_BUDGET.job)}`);
  }
  const resumeBrief = profile && String(profile.resume_brief || '').trim();
  const resumeRaw = profile && String(profile.resume || '').trim();
  if (resumeBrief) {
    lines.push(`【候选人简历（提词精简版）】\n${clipText(resumeBrief, PROMPT_BUDGET.resume, '…')}`);
  } else if (resumeRaw) {
    lines.push(`【候选人简历】\n${clipText(resumeRaw, PROMPT_BUDGET.resume, '（已截断）')}`);
  }
  const syllabusBrief = profile && String(profile.syllabus_brief || '').trim();
  const syllabusRaw = profile && String(profile.syllabus || '').trim();
  if (syllabusBrief) {
    lines.push(`【考试大纲 / 考试范围】\n${clipText(syllabusBrief, PROMPT_BUDGET.syllabus)}`);
  } else if (syllabusRaw) {
    lines.push(`【考试大纲 / 考试范围】\n${clipText(syllabusRaw, PROMPT_BUDGET.syllabus)}`);
  }
  if (snippets && String(snippets).trim()) {
    lines.push(clipText(snippets, PROMPT_BUDGET.snippets));
  }
  return lines.join('\n\n');
}

function serializedLength(messages) {
  try { return JSON.stringify(messages).length; } catch (err) { return 0; }
}

/* 组装带预算的 prompt：返回 messages 与各块字符数（便于单测和日志）。 */
function buildPromptSections(options) {
  const opts = options || {};
  const profile = opts.profile || {};
  const answerOral = Boolean(opts.answerOral);
  const answerStyle = opts.answerStyle;
  const answerDetail = opts.answerDetail;
  const system = `${answerOral ? ORAL_SYSTEM : STRUCTURED_SYSTEM}\n\n${answerStyleRule(answerStyle)}\n\n${detailRule(answerDetail)}`;
  const question = clipText(opts.question, PROMPT_BUDGET.question, '…');

  let job = clipText(profile.job, PROMPT_BUDGET.job);
  const resumeBrief = String(profile.resume_brief || '').trim();
  const resumeRaw = String(profile.resume || '').trim();
  let resume = resumeBrief
    ? clipText(resumeBrief, PROMPT_BUDGET.resume, '…')
    : clipText(resumeRaw, PROMPT_BUDGET.resume, '（已截断）');
  const syllabusBrief = String(profile.syllabus_brief || '').trim();
  const syllabusRaw = String(profile.syllabus || '').trim();
  let syllabus = syllabusBrief
    ? clipText(syllabusBrief, PROMPT_BUDGET.syllabus)
    : clipText(syllabusRaw, PROMPT_BUDGET.syllabus);
  let snippets = String(opts.snippets || '').trim();
  let historyLines = (Array.isArray(opts.history) ? opts.history : [])
    .slice(-4)
    .map((item) => clipText(item, 62))
    .filter(Boolean);
  let recentRounds = (Array.isArray(opts.recentQA) ? opts.recentQA : [])
    .slice(-1)
    .map((item) => {
      const q = clipText(item && item.question, 100);
      const a = clipText(item && item.answer, 200);
      return q && a ? `问：${q}\n答：${a}` : '';
    })
    .filter(Boolean);

  const compose = () => {
    const context = [];
    const lines = [];
    if (job) lines.push(`【岗位 / 面试背景】\n${job}`);
    if (resume) lines.push(`【候选人简历${resumeBrief ? '（提词精简版）' : ''}】\n${resume}`);
    if (syllabus) lines.push(`【考试大纲 / 考试范围】\n${syllabus}`);
    if (snippets) lines.push(snippets);
    if (lines.length) {
      context.push({ role: 'system', content: `${lines.join('\n\n')}\n\n以上是候选人的真实背景与考试范围，回答必须与之吻合。` });
    }
    if (historyLines.length) {
      context.push({ role: 'user', content: `【面试官前面说过的话，供理解上下文】\n${historyLines.map((item) => `面试官：${item}`).join('\n')}` });
    }
    if (recentRounds.length) {
      context.push({ role: 'user', content: `【最近已回答过的问题，供保持前后一致，不要重复】\n${recentRounds.join('\n\n')}` });
    }
    return [
      { role: 'system', content: system },
      ...context,
      { role: 'user', content: `【面试官刚说的内容】\n${question}\n\n请直接给出回答提词。` },
    ];
  };

  let messages = compose();
  // 超预算时按「片段 → 历史 → 最近问答 → 大纲 → 简历 → 岗位」顺序裁剪。
  if (serializedLength(messages) > PROMPT_BUDGET.total && snippets) {
    snippets = '';
    messages = compose();
  }
  if (serializedLength(messages) > PROMPT_BUDGET.total && historyLines.length) {
    historyLines = historyLines.slice(-2);
    messages = compose();
  }
  if (serializedLength(messages) > PROMPT_BUDGET.total && historyLines.length) {
    historyLines = [];
    messages = compose();
  }
  if (serializedLength(messages) > PROMPT_BUDGET.total && recentRounds.length) {
    recentRounds = [];
    messages = compose();
  }
  for (const max of [500, 300, 0]) {
    if (serializedLength(messages) <= PROMPT_BUDGET.total) break;
    if (!syllabus) break;
    syllabus = max ? clipText(syllabus, max) : '';
    messages = compose();
  }
  for (const max of [800, 500, 0]) {
    if (serializedLength(messages) <= PROMPT_BUDGET.total) break;
    if (!resume) break;
    resume = max ? clipText(resume, max) : '';
    messages = compose();
  }
  for (const max of [150, 0]) {
    if (serializedLength(messages) <= PROMPT_BUDGET.total) break;
    if (!job) break;
    job = max ? clipText(job, max) : '';
    messages = compose();
  }
  if (serializedLength(messages) > PROMPT_BUDGET.total && messages.length > 1) {
    // 极端兜底：去掉背景块，只保留 system + 当前问题
    messages = [messages[0], messages[messages.length - 1]];
  }
  const sectionChars = {
    system: messages[0] ? messages[0].content.length : 0,
    job: job.length,
    resume: resume.length,
    syllabus: syllabus.length,
    snippets: snippets.length,
    history: historyLines.reduce((sum, item) => sum + item.length + 4, 0),
    recentQA: recentRounds.reduce((sum, item) => sum + item.length + 1, 0),
    question: question.length,
    total: serializedLength(messages),
  };
  return { messages, sectionChars };
}

function buildMessages(profile, history, question, answerDetail, answerOral, recentQA, answerStyle, snippets) {
  return buildPromptSections({
    profile, history, question, answerDetail, answerOral, recentQA, answerStyle, snippets,
  }).messages;
}

/* 模型偶尔会把「【结论】」当小标题再写一遍，或者行尾多出空格。
 * 这里只做确定性清理，不改内容：重复的【结论】前缀去掉保留句子，口语模式压掉空行。 */
function tidyAnswer(text, oral) {
  const lines = String(text || '').replace(/[ \t]+$/gm, '').split('\n');
  let seenHead = false;
  const out = [];
  for (const line of lines) {
    if (line.startsWith('【结论】')) {
      const body = line.slice(4).trim();
      if (seenHead && body) {
        out.push(body);
        continue;
      }
      seenHead = true;
      out.push(body ? `【结论】${body}` : '【结论】');
      continue;
    }
    out.push(line);
  }
  let joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (oral) joined = joined.replace(/\n{2,}/g, '\n');
  return joined;
}

function joinUrl(base) {
  return `${String(base || '').replace(/\/$/, '')}/chat/completions`;
}

function modelsUrl(base) {
  return `${String(base || '').replace(/\/$/, '')}/models`;
}

/* 用接口地址和 Key 拉取可用模型列表，供设置页「获取模型」使用。 */
async function listModels(payload = {}) {
  const base = String(payload.base_url || '').trim();
  const key = String(payload.api_key || '').trim();
  if (!base) throw new Error('先填接口地址');
  if (!key) throw new Error('先填 API Key');

  const response = await fetch(modelsUrl(base), {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(await describeError(response));

  const data = await response.json().catch(() => ({}));
  const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
  const ids = list
    .map((item) => String((item && item.id) || item || '').trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

/* 两种接入方式：
 *   official —— 默认。登录后用官方中转，按使用时长扣费；
 *   own      —— 高级选项。用户自己的 OpenAI 兼容网关，客户端直连、不产生官方费用。
 * 中转地址跟随账号服务地址，用户不需要知道也不需要填域名。 */
function resolveAccess(llm) {
  if (llm.mode === 'own') {
    const base = String(llm.base_url || '').trim();
    const key = String(llm.api_key || '').trim();
    const model = String(llm.model || '').trim();
    if (!base || !key || !model) {
      throw new Error('自定义大模型未配置完整：请填写接口地址、API Key 和模型名');
    }
    return { base_url: base, api_key: key, model };
  }
  /* 官方接入：登录态优先，旧的、手填过的 official_key 只作为未登录时的兜底。 */
  const key = auth.token() || llm.official_key;
  if (!key) {
    throw new Error('请先登录账号后再使用（设置 → 大模型 → 登录 / 查看余额）');
  }
  return {
    base_url: `${auth.baseUrl()}/v1`,
    api_key: key,
    model: llm.official_model || 'interview-copilot',
  };
}

/* 官方接入中转发的是 OpenAI 兼容错误体（{ error: { message, type } }），
 * 自己接入的网关多半也是这种结构，统一取 message；按 type 给出能直接照做的提示。 */
const RELAY_HINTS = {
  usage_not_started: '本地计时会话已结束：请重新点「开始听面试官」，或直接用「重新生成」按单题结算',
  insufficient_quota: '剩余时长不足，请在账号页兑换时长码后再用',
  invalid_api_key: '账号登录已失效：请在账号页重新登录',
  relay_disabled: '官方接入暂未开启，请先在设置里改用自己的模型',
};

/* fetch 抛的是英文 TypeError（fetch failed / terminated），直接抛给用户看不懂。
 * 按接入方式给出能照做的中文提示，并保留原始信息方便排查。 */
function networkError(err, llm) {
  const raw = String((err && err.message) || err || '');
  const cause = err && err.cause && (err.cause.code || err.cause.message);
  const official = llm && llm.mode === 'official';
  const offline = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(String(cause || raw));
  const message = official
    ? (offline
      ? '连不上官方服务，请检查网络后重试（若刚断网，重新点「开始听面试官」）'
      : '官方服务连接中断，请检查网络后重试')
    : (offline
      ? '连不上你配置的模型接口，请检查接口地址、网络和代理设置'
      : '模型接口连接中断，请检查网络后重试');
  const friendly = new Error(message);
  friendly.network = true;
  friendly.raw = raw;
  return friendly;
}

async function describeError(response) {
  const raw = (await response.text()).slice(0, 500);
  let message = raw;
  let type = '';
  try {
    const json = JSON.parse(raw);
    const error = json && json.error;
    if (error && typeof error === 'object') {
      message = String(error.message || message);
      type = String(error.type || '');
    } else if (typeof error === 'string') {
      message = error;
    }
  } catch (err) {
    // 非 JSON 响应（HTML 网关错误页等），保留原文
  }
  if (RELAY_HINTS[type]) return RELAY_HINTS[type];
  if (response.status === 401) return '大模型 Key 无效或已过期，请检查设置';
  return `大模型调用失败（HTTP ${response.status}）：${message}`;
}

/* 流式回答的两道看门狗：网关连上但不吐字、或吐到一半卡住，都不能让界面无限等。
 * 首字 12 秒、总时长 60 秒，超时用独立的 AbortController 中断，和用户手动停止区分开。 */
const FIRST_TOKEN_MS = 12000;
const ANSWER_TOTAL_MS = 60000;

async function streamAnswer(question, opts = {}) {
  const settings = config.load();
  const llm = settings.llm;
  const access = resolveAccess(llm);
  const model = access.model;
  const detail = Math.max(1, Math.min(5, Number(llm.answer_detail) || 3));
  const oral = Boolean(llm.answer_oral);
  const style = ANSWER_STYLES[llm.answer_style] ? llm.answer_style : 'detailed';

  const snippets = profileOpt.retrieveSnippets(settings.profile, question);
  const built = buildPromptSections({
    profile: settings.profile,
    history: opts.history || [],
    question,
    answerDetail: detail,
    answerOral: oral,
    recentQA: opts.recentQA || [],
    answerStyle: style,
    snippets: snippets.text,
  });
  const messages = built.messages;
  console.log('[llm] prompt_chars', JSON.stringify({ ...built.sectionChars, snippet_count: snippets.count }));
  const userSignal = opts.signal;
  const controller = new AbortController();
  let timedOut = '';
  const abortFromUser = () => controller.abort();
  if (userSignal) {
    if (userSignal.aborted) controller.abort();
    else userSignal.addEventListener('abort', abortFromUser, { once: true });
  }
  const firstTokenTimer = setTimeout(() => {
    if (timedOut) return;
    timedOut = 'first';
    controller.abort();
  }, FIRST_TOKEN_MS);
  const totalTimer = setTimeout(() => {
    if (timedOut) return;
    timedOut = 'total';
    controller.abort();
  }, ANSWER_TOTAL_MS);

  try {
    const response = await fetch(joinUrl(access.base_url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${access.api_key}`,
        ...(opts.answerMode ? { 'X-Answer-Mode': String(opts.answerMode) } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: Number(llm.temperature) || 0.4,
        max_tokens: Math.max([100, 160, 240, 320, 400][detail - 1], style === 'star' ? 420 : 0),
        stream: true,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(await describeError(response));
    }

    const onDelta = opts.onDelta || (() => {});
    let full = '';
    let gotFirst = false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (err) {
          // 半截 JSON 忽略即可，下一帧会补上
        }
        if (!json) continue;
        /* 服务端在流中断 / 超时 / 上游报错时会推 error 帧（带 truncated 标记）。
         * 这时这次回答是不完整的，必须判失败让用户重试，不能把半截内容当完成。 */
        if (json.error) {
          const streamErr = new Error(String(json.error.message || '回答流中断，内容不完整，请重新生成'));
          streamErr.truncated = Boolean(json.error.truncated);
          streamErr.code = String(json.error.type || 'upstream_error');
          throw streamErr;
        }
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) {
          if (!gotFirst) {
            gotFirst = true;
            clearTimeout(firstTokenTimer);
          }
          full += delta;
          onDelta(delta);
        }
      }
    }

    const cleaned = tidyAnswer(full, oral);
    /* 200 但没有任何内容：按失败抛出，让界面显示失败并可重试，不能显示「已完成」。 */
    if (!cleaned) {
      const empty = new Error('模型没有返回内容，请点「重试」');
      empty.code = 'empty_stream';
      throw empty;
    }
    return cleaned;
  } catch (err) {
    if (timedOut) {
      const seconds = Math.round((timedOut === 'first' ? FIRST_TOKEN_MS : ANSWER_TOTAL_MS) / 1000);
      const message = timedOut === 'first'
        ? `回答生成超时：${seconds} 秒内没有开始返回，请重试`
        : `回答生成超时：超过 ${seconds} 秒未完成，请重试`;
      const timeout = new Error(message);
      timeout.timeout = true;
      timeout.code = timedOut === 'first' ? 'first_token_timeout' : 'total_timeout';
      throw timeout;
    }
    if (userSignal && userSignal.aborted) {
      const stopped = new Error('已停止生成');
      stopped.aborted = true;
      throw stopped;
    }
    if (err && err.network) throw err;
    /* fetch 层失败：TypeError 且没有 HTTP 状态；业务错误（describeError）保留原文。 */
    const fetchLevel = err && (err.name === 'TypeError'
      || /fetch failed|terminated|socket hang up|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(String(err.message || '')));
    if (fetchLevel) throw networkError(err, llm);
    if (!(err && (err.timeout || err.aborted))) throw err;
    throw err;
  } finally {
    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
    if (userSignal) userSignal.removeEventListener('abort', abortFromUser);
  }
}

/* 面试回答风格：与设置页「回答风格」三选一、主界面答案区快捷切换共用同一组取值。
 * 风格决定输出结构，复杂度（answer_detail）决定篇幅，二者正交；口语直读是再叠加一层口吻。 */
const ANSWER_STYLES = {
  brief: {
    label: '简短回答',
    rule: '按简短面试口语回答：结论先行，3～5 句内说完，不展开背景、不堆例子、不写小标题，总长 150 字以内。',
  },
  detailed: {
    label: '详细回答',
    rule: '按详细面试回答：先给结论，再分 2～4 个要点，每个要点一句核心+一句解释或例子，可用列表但不超过四层，总长 300～500 字。',
  },
  star: {
    label: 'STAR 法则',
    rule: '按 STAR 法则组织：第一行一句话给结论或亮点，然后分四段，依次以「情境：」「任务：」「行动：」「结果：」开头；行动 3～5 句写具体做法，结果写可衡量的效果。没有真实经历时不要编造公司、项目或数据，改用通用做法与取舍说明。',
  },
};

function answerStyleRule(style) {
  const picked = ANSWER_STYLES[style] || ANSWER_STYLES.detailed;
  /* 风格决定结构、优先级高于「回答详略」：二者冲突时按风格的结构出稿，篇幅随之压缩。 */
  return `回答风格（优先级高于下方「回答详略」，冲突时以本风格结构为准、篇幅按风格压缩）：${picked.rule}`;
}

/* 笔试题：输入是 OCR / 视觉模型还原出的题目文字，输出答案。与非流式接口共用同一套鉴权与中转。
 * 输出格式约定与 src/renderer/answer-render.js 的解析规则一一对应，改动需同步。 */
const WRITTEN_SYSTEM = `你是笔试答题助手。用户给的是从屏幕截图识别出的题目，可能有错别字、断行或排版错误。
先还原题意，再给出可直接作答的答案。输出遵循以下格式约定（前端会按这些标记渲染，务必遵守）：
- 选择题：第一行写「答案：X」（多选写「答案：X、Y」），再给一句理由；然后每个选项单独一行，用「A. 」「B. 」这样的格式列出。
- 代码题：用带语言标识的围栏代码块输出，如 \`\`\`python、\`\`\`javascript、\`\`\`java、\`\`\`sql，完整保留缩进、注释，给出完整可运行代码。
- 填空题：把填入的答案用两个等号包住，如「不能被 ==JavaScript== 读取」；不要输出 HTML 标签。
- 数学公式：行内公式用 $...$，独立推导用 $$...$$ 包裹；给出推导关键步骤和最终结果。
- 问答题：结论先行，分点，控制篇幅。
识别文字明显有错时，按最合理的原题理解，并在开头用一句话说明你的理解。
不要编造题目中没有的条件；无法确定时给出最可能的解法并说明假设。
禁止输出 HTML 标签、表格和多余客套，只输出答案本身。`;

async function solveText(text, opts = {}) {
  const settings = config.load();
  const access = resolveAccess(settings.llm);
  const model = access.model;
  const question = String(text || '').trim();
  if (!question) throw new Error('没有识别到题目文字');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(joinUrl(access.base_url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${access.api_key}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: WRITTEN_SYSTEM },
          { role: 'user', content: question },
        ],
        temperature: 0.3,
        max_tokens: 1200,
        stream: false,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(await describeError(response));
    const data = await response.json();
    const answer = String(data.choices && data.choices[0] && data.choices[0].message
      && data.choices[0].message.content || '').trim();
    if (!answer) throw new Error('模型没有返回内容，请重试');
    return { answer, usage: data.usage || null };
  } catch (err) {
    if (controller.signal.aborted) throw new Error('回答超时，请重试');
    const fetchLevel = err && (err.name === 'TypeError'
      || /fetch failed|terminated|socket hang up|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(String(err.message || '')));
    throw fetchLevel ? networkError(err, settings.llm) : err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  streamAnswer,
  buildMessages,
  buildPromptSections,
  profileBlock,
  PROMPT_BUDGET,
  listModels,
  solveText,
};

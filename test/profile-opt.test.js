/* 客户端上下文优化回归测试：node test/profile-opt.test.js */
const assert = require('assert');
const opt = require('../src/main/profile-opt');
const llm = require('../src/main/llm');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

function makeLongResume() {
  const header = '张三 · 高级后端工程师';
  const filler = Array.from({ length: 150 }, (_, i) => (
    `- 参与项目${i + 1}的技术评审与代码审查，输出改进项 ${i + 1} 项，推动监控告警与可观测性体系落地。`
  )).join('\n');
  const sections = [
    '基本信息\n张三｜8 年经验｜本科｜深圳\n电话 13800138000 邮箱 zhangsan@example.com',
    '求职意向\n高级后端工程师 / 架构师',
    '教育经历\n2012.09-2016.06 某某大学 计算机科学与技术 本科',
    '工作经历\n' + Array.from({ length: 5 }, (_, i) => [
      `202${i}.01-202${i + 1}.12 某科技公司${i + 1}｜后端工程师｜负责交易系统`,
      `- 主导订单系统重构，QPS 从 2000 提升到 8000，延迟降低 60%`,
      `- 使用 Java、Spring Boot、MySQL、Redis、Kafka 搭建异步履约链路`,
      `- 负责核心支付对账模块，日均处理 120 万笔交易，差错率降到 0.01%`,
      `- 推动团队引入 Kubernetes 与 CI/CD，发布耗时从 30 分钟缩短到 5 分钟`,
    ].join('\n')).join('\n') + '\n' + filler,
    '项目经历\n智能订单履约平台｜技术负责人｜2023.01-2024.06\n' +
      '- 设计分库分表与消息队列削峰方案，支撑双十一峰值 3 万 QPS，订单丢失率为 0\n' +
      '- 使用 Redis 分布式锁和状态机解决重复下单问题，日均拦截 5 万次异常请求\n' +
      '数据对账平台｜核心开发｜2021.01-2022.12\n' +
      '- 搭建 Flink 实时对账链路，覆盖 30 个业务线，对账时效从 T+1 缩短到分钟级\n' +
      '- 使用 ClickHouse 存储明细，查询性能提升 20 倍',
    '专业技能\nJava、Spring Boot、MySQL、Redis、Kafka、Kubernetes、Flink、ClickHouse、分布式、高并发、微服务、性能优化',
    '证书\nCET-6、软件设计师',
    '自我评价\n' + Array.from({ length: 30 }, (_, i) => `认真负责，抗压能力强，沟通能力好，有团队精神（${i}）。`).join(''),
  ];
  const body = sections.join('\n');
  // 重复页眉 5 次 + 页码
  return `${header}\n第 1 页 / 共 8 页\n${header}\n第 2 页 / 共 8 页\n${body}\n${header}\n第 3 页 / 共 8 页\n${header}\n第 4 页 / 共 8 页\n${header}\n第 5 页 / 共 8 页`;
}

function makeSyllabus() {
  const chapters = [
    '第一章 计算机基础\n1.1 操作系统\n进程与线程的区别\n例题：请简述进程调度算法。\n解析：进程调度分为先来先服务、短作业优先等。\n1.2 计算机网络\nTCP 三次握手与四次挥手\n解析：三次握手用于建立可靠连接，详细过程如下……\n例题：TCP 和 UDP 的区别是什么？',
    '第二章 数据库\n2.1 索引原理\nB+ 树索引、联合索引最左前缀、覆盖索引\n例题：为什么 MySQL 使用 B+ 树？\n解析：B+ 树叶子节点存储数据且链表相连。\n2.2 事务与隔离级别\nACID、MVCC、幻读、可重复读',
    '第三章 分布式系统\n3.1 一致性\nCAP 理论、BASE 理论、Raft 算法\n例题：如何保证分布式事务一致性？\n解析：可以使用两阶段提交或本地消息表。\n3.2 消息队列\nKafka 分区、消费者组、消息幂等',
    '第四章 项目与架构\n4.1 高并发设计\n缓存、限流、降级、熔断、异步削峰\n例题：如何设计一个秒杀系统？\n解析：先做流量削峰，再做库存扣减。',
  ];
  let text = chapters.join('\n');
  while (text.length < 5000) {
    text += '\n例题：请结合实际项目说明技术选型。\n解析：需要从性能、成本、可维护性三个角度展开，先给出结论再分点说明。';
  }
  return text;
}

console.log('profile-opt tests');

check('normalizeImportText 去页眉/页码/零宽并合并断行', () => {
  const raw = '\uFEFF页眉公司\n第 1 页\n第一段被PDF工具切开并且需要继续拼接\n继续写完了。\n\n\n\n第二段\u200B内容\n页眉公司\n第 2 页\n页眉公司\n第 3 页';
  const out = opt.normalizeImportText(raw);
  assert(!out.includes('第 1 页'));
  assert(!out.includes('第 2 页'));
  assert(!out.includes('\u200B'));
  assert(out.includes('第一段被PDF工具切开并且需要继续拼接继续写完了。'));
  assert(!/\n{3,}/.test(out));
});

check('P1 长简历清洗+精简 ≤1100，保留数字/技术栈，去掉联系方式与自我评价', () => {
  const resume = makeLongResume();
  const brief = opt.buildResumeBrief(resume);
  assert(brief.text.length > 0 && brief.text.length <= 1100, `len=${brief.text.length}`);
  assert(!/13800138000|zhangsan@example\.com/.test(brief.text));
  assert(!/自我评价|抗压能力强/.test(brief.text));
  assert(/Java|Redis|Kafka/.test(brief.text));
  const numbers = brief.text.match(/\d+/g) || [];
  assert(numbers.length >= 3, `numbers=${numbers.length}`);
  assert(brief.fallback === false);
});

check('P2 大纲精简 ≤700，保留章节标题，无例题/解析正文', () => {
  const brief = opt.buildSyllabusBrief(makeSyllabus());
  assert(brief.text.length > 0 && brief.text.length <= 700, `len=${brief.text.length}`);
  assert(brief.text.includes('第一章'));
  assert(brief.text.includes('第二章'));
  assert(brief.text.includes('第三章'));
  assert(brief.text.includes('第四章'));
  assert(!/例题|解析/.test(brief.text));
  assert(brief.fallback === false);
});

check('P3 300 字短简历基本原样保留', () => {
  const raw = '李四\n求职意向：前端工程师\n教育经历：某大学 本科\n技能：JavaScript、React、TypeScript\n项目：电商后台管理系统，负责商品模块和性能优化。';
  const brief = opt.buildResumeBrief(raw);
  assert(brief.text.includes('李四'));
  assert(brief.text.includes('React'));
  assert(brief.text.length <= 1100);
});

check('P4 无标题纯段落简历走兜底不抛异常', () => {
  const raw = '这是一份扫描识别出来的纯段落简历，没有标准标题。\n' + '我做过很多项目，熟悉后端开发。'.repeat(80);
  const brief = opt.buildResumeBrief(raw);
  assert(brief.text.length > 0 && brief.text.length <= 1100);
  assert(brief.fallback === true);
});

check('P6 prepareProfile 复用缓存，修改后重算', () => {
  const first = opt.prepareProfile({ job: '后端', resume: makeLongResume(), syllabus: makeSyllabus() });
  assert(first.resume_brief && first.syllabus_brief);
  assert(first.meta.resume_raw_hash && first.meta.resume_brief_hash);
  const second = opt.prepareProfile({ ...first });
  assert.strictEqual(second.resume_brief, first.resume_brief);
  assert.strictEqual(second.syllabus_brief, first.syllabus_brief);
  const edited = opt.prepareProfile({ ...first, resume: first.resume.replace('张三', '李四') });
  assert.notStrictEqual(edited.meta.resume_raw_hash, first.meta.resume_raw_hash);
  assert.notStrictEqual(edited.resume_brief, first.resume_brief);
  // AI 精炼结果在原文不变时保留
  const llmBrief = { ...first, resume_brief: 'AI 精炼后的简历内容', meta: { ...first.meta, brief_method: 'llm:deepseek-chat' } };
  delete llmBrief.meta.resume_brief_hash;
  const kept = opt.prepareProfile(llmBrief);
  assert.strictEqual(kept.resume_brief, 'AI 精炼后的简历内容');
  assert.strictEqual(kept.meta.brief_method, 'llm:deepseek-chat');
});

check('P7/P8 检索命中项目片段、无关问题不带片段、prompt ≤4000', () => {
  const profile = opt.prepareProfile({
    job: '应聘高级后端工程师，负责交易与履约系统，要求熟悉高并发和分布式。'.repeat(3),
    resume: makeLongResume(),
    syllabus: makeSyllabus(),
  });
  opt._resetSnippetState();
  const q1 = '讲一下你的订单系统项目';
  const s1 = opt.retrieveSnippets(profile, q1);
  assert(s1.count > 0, 'should hit project snippets');
  assert(s1.text.includes('订单'), s1.text);
  assert(s1.chars <= 500);
  const q2 = '介绍一下你的数据对账平台';
  const s2 = opt.retrieveSnippets(profile, q2, { lastSection: s1.section });
  assert(s2.count > 0 && s2.chars <= 500);
  assert(s2.text.includes('对账'));
  const q3 = '你喜欢什么颜色';
  const s3 = opt.retrieveSnippets(profile, q3);
  assert(!s3.text.includes('订单'), 'unrelated question should not carry project text');

  const questions = [
    q1, q2, 'TCP 三次握手是什么', 'MySQL 索引为什么用 B+ 树', 'MVCC 怎么实现', 'Raft 算法怎么选主',
    'Kafka 如何保证消息不丢', '如何设计秒杀系统', '缓存穿透怎么解决', '限流算法有哪些',
    '你最大的优点是什么', '为什么离职', '期望薪资多少', '你做过哪些性能优化',
    'Redis 分布式锁怎么实现', '分库分表怎么选键', 'Flink 怎么保证 exactly once', '项目里怎么排查线上问题',
    '你平时怎么学习新技术', '还有什么想问我的吗',
  ];
  const history = ['前面面试官说了很多背景信息'.repeat(10), '第二个长句'.repeat(20), '第三个长句'.repeat(20), '第四个长句'.repeat(20), '第五个长句'.repeat(20), '第六个长句'.repeat(20)];
  const recentQA = [
    { question: '上一轮问题'.repeat(30), answer: '上一轮回答'.repeat(120) },
    { question: '更早的问题'.repeat(30), answer: '更早的回答'.repeat(120) },
  ];
  for (const q of questions) {
    const snippets = opt.retrieveSnippets(profile, q);
    const built = llm.buildPromptSections({
      profile,
      history,
      question: q,
      answerDetail: 3,
      answerOral: false,
      recentQA,
      answerStyle: 'detailed',
      snippets: snippets.text,
    });
    const size = JSON.stringify(built.messages).length;
    assert(size <= 4000, `question=${q} size=${size}`);
    assert(built.sectionChars.snippets <= 500);
    assert(built.messages[built.messages.length - 1].content.includes(q.slice(0, 20)));
    if (q === q1) assert(built.messages.some((m) => m.content.includes('订单')));
    if (q === q3) assert(!built.messages.some((m) => m.content.includes('订单系统')));
  }
  const built = llm.buildPromptSections({
    profile, history, question: q1, answerDetail: 3, answerOral: false, recentQA, answerStyle: 'star', snippets: s1.text,
  });
  assert(built.messages.length >= 2);
  assert.strictEqual(built.messages[0].role, 'system');
  assert(!/系统提示词/.test(built.messages[0].content));
});

check('P10 旧配置没有 brief 时回退截断原文', () => {
  const legacy = { job: '后端', resume: makeLongResume(), syllabus: makeSyllabus() };
  const built = llm.buildPromptSections({
    profile: legacy, history: [], question: '介绍一下你的项目', answerDetail: 3, answerOral: false, recentQA: [], answerStyle: 'detailed',
  });
  assert(JSON.stringify(built.messages).length <= 4000);
  assert(built.sectionChars.resume <= 1100);
  assert(built.sectionChars.syllabus <= 700);
});

console.log(`\n${passed} checks passed`);

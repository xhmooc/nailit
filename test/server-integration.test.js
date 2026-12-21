/* 服务端成本计量集成测试：node test/server-integration.test.js
 * 启动本地 mock 上游 + server.js（临时 DATA_DIR），验证 llm_usage、usage 解析、估算兜底、每日限额。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'echoq-cost-test-'));
process.env.DATA_DIR = DATA_DIR;
process.env.FREE_MODE = '1';
const store = require('../server/store');

let mockMode = { rejectStreamOptions: false, omitUsage: false };

function startMock() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch (err) { body = {}; }
        if (req.url === '/chat/completions' && mockMode.rejectStreamOptions && body.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'stream_options is not supported' } }));
          return;
        }
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '世界' } }] })}\n\n`);
          if (!mockMode.omitUsage) {
            res.write(`data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
            })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        const payload = { choices: [{ message: { role: 'assistant', content: '非流式回答内容' } }] };
        if (!mockMode.omitUsage) payload.usage = { prompt_tokens: 50, completion_tokens: 12 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function waitForServer(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout: ${out}`)), timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes('listening http://')) { clearTimeout(timer); resolve(out); }
    });
    child.stderr.on('data', (chunk) => { out += chunk.toString(); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out}`)); });
  });
}

async function main() {
  const mock = await startMock();
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR,
      FREE_MODE: '1',
      UPSTREAM_BASE_URL: `http://127.0.0.1:${mock.port}`,
      UPSTREAM_API_KEY: 'mock-key',
      RELAY_MODEL: 'deepseek-chat',
      RELAY_MODEL_STRONG: 'qwen-flash',
      RELAY_ROUTE_COMPLEX_CHARS: '10',
      DAILY_COST_CAP_CENTS: '1',
      RELAY_RPM: '1000',
      RELAY_MAX_CONCURRENT: '10',
      BACKUP_HOURS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child, 15000);
    const user = store.createUser({ email: 'cost-test@example.com', password: 'secret1', freeMinutes: 10 });
    store.startUsageSession(user.id, 'sess-cost-test', 'interview');
    const key = store.ensureRelayKey(user.id, 'interview');
    const base = `http://127.0.0.1:${port}`;
    const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
    const rows = () => db.prepare('SELECT * FROM llm_usage ORDER BY id').all();

    const callRelay = async (body) => {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Request-Id': 'test-req' },
        body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text(), type: response.headers.get('content-type') || '' };
    };

    // 1) 流式 + usage：记录真实 token 与成本
    let res = await callRelay({
      model: 'deepseek-chat',
      stream: true,
      messages: [{ role: 'user', content: '请介绍一下你自己' }],
    });
    assert.strictEqual(res.status, 200);
    assert(res.text.includes('你好'));
    await new Promise((r) => setTimeout(r, 150));
    let list = rows();
    assert.strictEqual(list.length, 1, 'should record one llm_usage');
    let row = list[0];
    assert.strictEqual(row.prompt_tokens, 100);
    assert.strictEqual(row.completion_tokens, 20);
    assert.strictEqual(row.cached_tokens, 10);
    // (90*200 + 10*20 + 20*300) / 1e6 * 10000 = 242 micros
    assert.strictEqual(row.cost_micros, 242, `cost=${row.cost_micros}`);
    assert.strictEqual(row.stream, 1);
    assert.strictEqual(row.ok, 1);
    assert.strictEqual(row.purpose, 'chat');
    assert.strictEqual(row.request_id, 'test-req');
    assert(row.input_chars > 0);
    assert.strictEqual(row.output_chars, 4);
    console.log('  ok - 流式 usage 解析与成本计算');

    // 2) 非流式且上游不返回 usage：字符估算兜底，仍记录非零 token
    mockMode.omitUsage = true;
    res = await callRelay({
      model: 'deepseek-chat',
      stream: false,
      messages: [{ role: 'user', content: '估算一下这条消息的 token 数量，中文内容应该被估算为合理值' }],
    });
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 100));
    list = rows();
    assert.strictEqual(list.length, 2);
    row = list[1];
    assert(row.prompt_tokens > 0, 'estimated prompt tokens');
    assert(row.completion_tokens > 0, 'estimated completion tokens');
    assert(row.cost_micros > 0, 'estimated cost');
    assert.strictEqual(row.stream, 0);
    console.log('  ok - 无 usage 时字符估算兜底');

    // 2b) 模型路由：复杂题（长文本 + 算法关键词）自动走强模型，并按强模型价目表记账
    mockMode.omitUsage = false;
    res = await callRelay({
      model: 'deepseek-chat',
      stream: true,
      messages: [{ role: 'user', content: '请手写一个动态规划算法并分析时间复杂度和空间复杂度，给出完整代码实现。' }],
    });
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    list = rows();
    row = list[list.length - 1];
    assert.strictEqual(row.model, 'qwen-flash');
    // qwen-flash: (90*20 + 10*5 + 20*80) / 1e6 * 10000 = 34.5 -> 35 micros
    assert.strictEqual(row.cost_micros, 35, `cost=${row.cost_micros}`);
    console.log('  ok - 复杂题路由到强模型并按强模型计价');

    // 3) 统一每日成本上限：写入接近 1 分的成本后，后续请求返回 429 daily_cost_limit
    store.recordLlmUsage({
      userId: user.id, requestId: 'seed', purpose: 'chat', model: 'deepseek-chat',
      promptTokens: 1000, completionTokens: 100, costMicros: 10000, ok: true,
    });
    assert(store.dailyCostMicros(user.id) >= 10000);
    res = await callRelay({ model: 'deepseek-chat', stream: false, messages: [{ role: 'user', content: '超限测试' }] });
    assert.strictEqual(res.status, 429);
    const err = JSON.parse(res.text);
    assert.strictEqual(err.error.type, 'daily_cost_limit');
    console.log('  ok - 超过 DAILY_COST_CAP_CENTS 返回 429 daily_cost_limit');

    // 4) 上游不支持 stream_options：自动去掉重试一次，仍成功并记账
    db.prepare('DELETE FROM llm_usage WHERE request_id = ?').run('seed');
    const before = rows().length;
    mockMode.rejectStreamOptions = true;
    mockMode.omitUsage = false;
    res = await callRelay({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: '重试测试' }] });
    assert.strictEqual(res.status, 200);
    assert(res.text.includes('世界'));
    await new Promise((r) => setTimeout(r, 150));
    list = rows();
    assert.strictEqual(list.length, before + 1);
    assert(list[list.length - 1].cost_micros > 0);
    console.log('  ok - stream_options 被拒时自动重试并记账');

    // 5) 后台聚合与用户明细、导出包含 llm_usage
    const costs = store.adminCosts(7);
    assert(costs.today.llm_requests >= 1);
    assert(costs.today.llm_cost_cents >= 0);
    assert(Array.isArray(costs.top_llm));
    assert(Array.isArray(costs.llm_by_model));
    assert(costs.llm_by_model.some((item) => item.model === 'deepseek-chat'));
    const detail = store.adminUserDetail(user.id);
    assert(detail.costs && detail.costs.today.llm_requests >= 1);
    assert(detail.costs.llm_recent.length >= 1);
    const exported = store.adminExport('llm_usage');
    assert(exported && exported.csv.includes('deepseek-chat'));
    console.log('  ok - 后台成本聚合 / 用户明细 / CSV 导出');

    db.close();
  } finally {
    child.kill();
    mock.server.close();
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
  }
  console.log('\nserver integration checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

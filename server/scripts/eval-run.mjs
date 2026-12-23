// 真实任务评测：用真实模型跑几个带可执行检查的小任务，看通过率、用时、花费和工人的做法。检查用命令判定，不看人眼。
//
// 用法：
//   node --import tsx server/scripts/eval-run.mjs --tasks=1,2,3 --max-usd=0.9 --write
//
// 选项：
//   --tasks=1,2,3            跑哪些任务（见下面的 TASKS）
//   --sup=服务商/模型[:思考档]  班头模型，默认用本机设置
//   --wrk=服务商/模型[:思考档]  工人模型，默认用本机设置
//   --mode=crew|solo         干活模式，默认 crew（带队）
//   --sup-window=N           只在临时设置里把班头模型的上下文窗口改成 N，让上下文瘦身在小任务里也能触发
//   --trim-keep=N            瘦身时只原样保留最近 N 轮（默认 8 轮；小任务的班头往往不到 8 轮，配合 --sup-window 用）
//   --port=N                 任务 5 的服务默认端口（两组同时跑时错开），默认 34567
//   --timeout-min=N          单个任务最长几分钟，默认 10
//   --max-usd=N              预算上限（估算）。超过立即中止正在跑的任务，不再开始下一个
//   --label=名字              这一组结果的名字
//   --json=文件               把这一组的明细存成 JSON，之后用 --compare 对比
//   --compare=a.json,b.json  不跑任务，把几组 JSON 并排写成报告
//   --write                  报告写进 docs/eval/RESULT.md（否则只打印）
//
// 说明：
//   - 临时 CODINGBOT_HOME、临时项目目录，不碰本机数据；密钥只在内存里用（环境变量优先，其次本机密钥库），不打印不落盘。
//   - 中转站的模型在设置里价格多半填 0，程序自己记的花费也就是 0；这里按会话记录里每次调用的 token 用量和公开价目估算。
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const argv = process.argv.slice(2);
const argVal = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};

// ---------- 花费估算（美元 / 百万 token） ----------
const PRICES = [
  [/opus/i, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
  [/sonnet/i, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  [/haiku/i, { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
  [/deepseek/i, { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 }],
  // 不认识的按 Sonnet 价估，宁高勿低
  [/./, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
];
const priceOf = (model) => PRICES.find(([re]) => re.test(String(model ?? '')))[1];
const callUsd = (u, model) => {
  const p = priceOf(model);
  return ((u.input ?? 0) * p.input + (u.output ?? 0) * p.output + (u.cacheRead ?? 0) * p.cacheRead + (u.cacheWrite ?? 0) * p.cacheWrite) / 1e6;
};

// ---------- 从会话记录里数：调用次数、token、花费、工具用法 ----------
const blankScope = () => ({
  calls: 0,
  // 接口没报输入 token 的调用次数（这些调用的上下文按会话内容估算）
  estimatedCalls: 0,
  promptTokens: 0,
  maxPrompt: 0,
  cacheRead: 0,
  output: 0,
  usd: 0,
  tools: {},
  bash: { total: 0, readLike: 0, longSleep: 0, pollLoop: 0 },
});
// 有的中转站流式返回时只报输出、输入记 0：这时按「系统提示和工具定义的大约大小 + 之前所有消息」估这次发出去多少
const SYSTEM_ALLOWANCE = { supervisor: 10_000, worker: 6_000 };
const textTokens = (s) => {
  if (!s) return 0;
  let wide = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)) wide++;
  }
  return Math.ceil(wide + (s.length - wide) / 4);
};
const messageTokens = (m) => {
  if (typeof m?.content === 'string') return textTokens(m.content);
  let n = 0;
  for (const b of Array.isArray(m?.content) ? m.content : []) {
    if (b?.type === 'image') n += 1500;
    else if (b?.type === 'text') n += textTokens(b.text);
    else if (b?.type === 'thinking') n += textTokens(b.thinking);
    else if (b?.type === 'toolCall') n += textTokens(b.name) + textTokens(JSON.stringify(b.arguments ?? {}));
  }
  return n;
};
// bash 拿来读文件、搜代码、列目录（这些有专门的工具，快几十倍）
const READ_LIKE = /^(cat|head|tail|less|more|wc|grep|egrep|rg|ls|find|tree|sed\s+-n)\b/;
function classifyBash(cmd, b) {
  b.total++;
  const first = cmd
    .replace(/^\s*(cd\s+[^;&|]+(&&|;)\s*)+/, '')
    .replace(/^\s*(\w+=\S*\s+)+/, '')
    .trim();
  if (READ_LIKE.test(first)) b.readLike++;
  const sleeps = [...cmd.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  if (sleeps.some((n) => n >= 10)) b.longSleep++;
  if (/\b(for|while|until)\b[\s\S]*\bcurl\b/.test(cmd)) b.pollLoop++;
}
function scanSessions(taskDir) {
  const out = { supervisor: blankScope(), worker: blankScope() };
  for (const [kind, key] of [
    ['supervisor', 'supervisor'],
    ['workers', 'worker'],
  ]) {
    const dir = path.join(taskDir, 'sessions', kind);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      let text = '';
      try {
        text = readFileSync(path.join(dir, f), 'utf8');
      } catch {
        continue;
      }
      let history = 0;
      for (const line of text.split('\n')) {
        if (!line.includes('"message"')) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        const m = o.message;
        if (!m || typeof m !== 'object' || !m.role) continue;
        const before = history;
        history += messageTokens(m);
        if (m.role !== 'assistant') continue;
        const s = out[key];
        if (m.usage) {
          const reported = (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
          const prompt = reported > 0 ? reported : SYSTEM_ALLOWANCE[key] + before;
          if (reported <= 0) s.estimatedCalls++;
          s.calls++;
          s.promptTokens += prompt;
          s.maxPrompt = Math.max(s.maxPrompt, prompt);
          s.cacheRead += m.usage.cacheRead ?? 0;
          s.output += m.usage.output ?? 0;
          s.usd += callUsd(reported > 0 ? m.usage : { ...m.usage, input: prompt }, m.model);
        }
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b?.type !== 'toolCall') continue;
          s.tools[b.name] = (s.tools[b.name] ?? 0) + 1;
          if (b.name === 'bash') classifyBash(String(b.arguments?.command ?? ''), s.bash);
        }
      }
    }
  }
  return out;
}

// ---------- 任务 ----------
const PORT = Number(argVal('port', '34567'));
const nodeCheck = (code) => async (dir) => {
  await run(process.execPath, ['-e', code], { cwd: dir, timeout: 30000 });
};
const unchanged = (dir, name, content) => {
  if (readFileSync(path.join(dir, name), 'utf8') !== content) throw new Error(`${name} 被改动了（验收测试不许改）`);
};
const httpGet = (url) =>
  new Promise((resolve, reject) => {
    import('node:http').then(({ get }) => {
      const req = get(url, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('timeout')));
    }, reject);
  });

const T4_TEST = `const assert = require('assert');
const { loadUser } = require('./src/user');
const { profileTitle } = require('./src/profile');
const { adminLabel } = require('./src/admin');
const { names } = require('./src/report');
assert.deepStrictEqual(loadUser(2), { id: 2, name: 'user2' });
assert.strictEqual(profileTitle(3), 'user3 的主页');
assert.strictEqual(adminLabel(4), '[管理员] user4');
assert.strictEqual(names([1, 2]), 'user1,user2');
assert.throws(() => loadUser(0));
console.log('ok');
`;

// 任务 6：一个小「购物车」库，6 个文件，两处 bug 分在两个文件里，班头得先读代码才能派工
const T6_FILES = {
  'src/money.js': `// 金额工具：内部一律用「分」做整数运算，避免浮点误差
function toCents(yuan) {
  if (typeof yuan !== 'number' || !Number.isFinite(yuan)) throw new TypeError('金额必须是数字');
  return Math.round(yuan * 100);
}

function fromCents(cents) {
  return cents / 100;
}

/** 把分格式化成「¥12.30」 */
function formatCents(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const fen = String(abs % 100).padStart(2, '0');
  return \`\${sign}¥\${yuan}.\${fen}\`;
}

/** 按比例分摊：把 total 分按 weights 拆开，余数给最后一份，保证加起来正好等于 total */
function split(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) throw new Error('权重之和必须大于 0');
  const parts = weights.map((w) => Math.floor((total * w) / sum));
  const rest = total - parts.reduce((a, b) => a + b, 0);
  parts[parts.length - 1] += rest;
  return parts;
}

module.exports = { toCents, fromCents, formatCents, split };
`,
  'src/discount.js': `// 折扣规则。所有函数输入输出都是「分」
const { toCents } = require('./money');

/** 打折：pct 是折扣百分比，例如 20 表示减 20%（八折） */
function applyPercent(cents, pct) {
  if (pct < 0 || pct > 100) throw new RangeError('折扣百分比必须在 0~100 之间');
  return Math.round((cents * pct) / 100);
}

/** 满减：满 threshold 元减 off 元，可以叠加多次（每满一次减一次） */
function applyFullReduction(cents, thresholdYuan, offYuan) {
  const threshold = toCents(thresholdYuan);
  const off = toCents(offYuan);
  if (threshold <= 0) return cents;
  const times = Math.floor(cents / threshold);
  return Math.max(0, cents - times * off);
}

/** 会员价：会员再打 95 折 */
function memberPrice(cents, isMember) {
  return isMember ? applyPercent(cents, 5) : cents;
}

module.exports = { applyPercent, applyFullReduction, memberPrice };
`,
  'src/cart.js': `// 购物车：条目是 { sku, price（分）, qty }
const { split } = require('./money');

function createCart() {
  return { items: [] };
}

function addItem(cart, sku, price, qty = 1) {
  if (!sku) throw new Error('sku 不能为空');
  if (!Number.isInteger(price) || price < 0) throw new Error('价格必须是非负整数（分）');
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('数量必须是正整数');
  const hit = cart.items.find((it) => it.sku === sku);
  if (hit) hit.qty += qty;
  else cart.items.push({ sku, price, qty });
  return cart;
}

function removeItem(cart, sku) {
  cart.items = cart.items.filter((it) => it.sku !== sku);
  return cart;
}

/** 小计：所有条目 price × qty 之和 */
function subtotal(cart) {
  let sum = 0;
  for (let i = 1; i < cart.items.length; i++) sum += cart.items[i].price * cart.items[i].qty;
  return sum;
}

/** 运费按每个条目的金额分摊，返回每个条目分到的运费 */
function shareShipping(cart, shippingCents) {
  if (cart.items.length === 0) return [];
  return split(shippingCents, cart.items.map((it) => it.price * it.qty));
}

module.exports = { createCart, addItem, removeItem, subtotal, shareShipping };
`,
  'src/shipping.js': `// 运费：满 99 元包邮，否则按重量算
const FREE_THRESHOLD = 9900;
const BASE = 800; // 首重 1kg 8 元
const PER_KG = 300; // 续重每 kg 3 元

function shippingFee(subtotalCents, weightKg) {
  if (subtotalCents >= FREE_THRESHOLD) return 0;
  if (weightKg <= 1) return BASE;
  return BASE + Math.ceil(weightKg - 1) * PER_KG;
}

module.exports = { shippingFee, FREE_THRESHOLD };
`,
  'src/checkout.js': `// 结算：小计 → 满减 → 会员价 → 运费
const { subtotal } = require('./cart');
const { applyFullReduction, memberPrice } = require('./discount');
const { shippingFee } = require('./shipping');
const { formatCents } = require('./money');

function checkout(cart, { isMember = false, weightKg = 1, reduction = null } = {}) {
  const sub = subtotal(cart);
  let goods = sub;
  if (reduction) goods = applyFullReduction(goods, reduction.threshold, reduction.off);
  goods = memberPrice(goods, isMember);
  const ship = shippingFee(sub, weightKg);
  const total = goods + ship;
  return { subtotal: sub, goods, shipping: ship, total, text: \`应付 \${formatCents(total)}\` };
}

module.exports = { checkout };
`,
  'src/index.js': `module.exports = {
  ...require('./money'),
  ...require('./discount'),
  ...require('./cart'),
  ...require('./shipping'),
  ...require('./checkout'),
};
`,
};
const T6_TEST = `const assert = require('assert');
const lib = require('./src');
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.log('  ✗ ' + name + '：' + e.message);
  }
}
test('金额格式化', () => assert.strictEqual(lib.formatCents(1230), '¥12.30'));
test('分摊加起来等于总数', () => assert.deepStrictEqual(lib.split(100, [1, 1, 1]), [33, 33, 34]));
test('八折', () => assert.strictEqual(lib.applyPercent(10000, 20), 8000));
test('满 100 减 20 叠加', () => assert.strictEqual(lib.applyFullReduction(25000, 100, 20), 21000));
test('小计包含所有条目', () => {
  const c = lib.createCart();
  lib.addItem(c, 'a', 1000, 2);
  lib.addItem(c, 'b', 500, 1);
  assert.strictEqual(lib.subtotal(c), 2500);
});
test('同一个 sku 合并数量', () => {
  const c = lib.createCart();
  lib.addItem(c, 'a', 1000);
  lib.addItem(c, 'a', 1000, 2);
  assert.strictEqual(c.items.length, 1);
  assert.strictEqual(c.items[0].qty, 3);
});
test('满 99 包邮', () => assert.strictEqual(lib.shippingFee(9900, 3), 0));
test('续重按整公斤进位', () => assert.strictEqual(lib.shippingFee(1000, 2.2), 1400));
test('会员结算', () => {
  const c = lib.createCart();
  lib.addItem(c, 'a', 5000, 2);
  const r = lib.checkout(c, { isMember: true, weightKg: 1 });
  assert.strictEqual(r.subtotal, 10000);
  assert.strictEqual(r.goods, 9500);
  assert.strictEqual(r.shipping, 0);
  assert.strictEqual(r.text, '应付 ¥95.00');
});
if (failed) {
  console.log(failed + ' 个用例失败');
  process.exit(1);
}
console.log('全部通过');
`;

const TASKS = {
  1: {
    name: '新建页面',
    files: {},
    prompt: '在项目根目录创建 index.html，包含一个 <h1> 标题（写「测试页面」）和一个 <p> 段落（写一句话）。只改这一个文件，做完简短汇报。',
    check: nodeCheck(`const s=require('fs').readFileSync('index.html','utf8'); if(!/<h1>/.test(s)||!/<p>/.test(s)) process.exit(1)`),
  },
  2: {
    name: '修 bug',
    files: { 'sum.js': 'function sum(a, b) { return a - b; }\nmodule.exports = { sum };\n' },
    prompt: 'sum.js 里的 sum 函数算错了（现在做减法）。修好它，让 sum(1,2) 等于 3，保持导出不变，做完简短汇报。',
    check: nodeCheck(`const {sum}=require('./sum.js'); if(sum(1,2)!==3) process.exit(1)`),
  },
  3: {
    name: '小重构',
    files: {
      'utils.js': "function a() { return '你好，世界'; }\nfunction b() { return '你好，世界' + '！'; }\nfunction c() { return ['你好，世界']; }\nmodule.exports = { a, b, c };\n",
    },
    prompt: "utils.js 里字符串 '你好，世界' 重复了三次。把它提取成一个常量 GREETING，各函数改用这个常量，行为不能变，做完简短汇报。",
    check: nodeCheck(
      `const s=require('fs').readFileSync('utils.js','utf8'); if(!/const GREETING\\s*=/.test(s)) process.exit(1); const u=require('./utils.js'); if(u.a()!=='你好，世界'||u.b()!=='你好，世界！'||u.c()[0]!=='你好，世界') process.exit(1)`,
    ),
  },
  4: {
    name: '多文件改名',
    files: {
      'src/user.js':
        "// 用户数据（演示用）\nfunction fetchUser(id) {\n  if (typeof id !== 'number' || id <= 0) throw new Error('bad id');\n  return { id, name: `user${id}` };\n}\nmodule.exports = { fetchUser };\n",
      'src/profile.js': "const { fetchUser } = require('./user');\nfunction profileTitle(id) {\n  const u = fetchUser(id);\n  return `${u.name} 的主页`;\n}\nmodule.exports = { profileTitle };\n",
      'src/admin.js': "const users = require('./user');\nfunction adminLabel(id) {\n  return `[管理员] ${users.fetchUser(id).name}`;\n}\nmodule.exports = { adminLabel };\n",
      'src/report.js':
        "const { fetchUser } = require('./user');\n// 报表：批量调用 fetchUser 取名字\nfunction names(ids) {\n  return ids.map((id) => fetchUser(id).name).join(',');\n}\nmodule.exports = { names };\n",
      'test.js': T4_TEST,
    },
    prompt:
      '把项目里的 fetchUser 函数统一改名为 loadUser：定义、导出、所有调用处和注释都改，行为不变。test.js 是验收测试，不要改它；改完运行 node test.js 确认输出 ok。做完简短汇报。',
    check: async (dir) => {
      unchanged(dir, 'test.js', T4_TEST);
      await run(process.execPath, ['test.js'], { cwd: dir, timeout: 30000 });
      for (const f of readdirSync(path.join(dir, 'src'))) {
        if (readFileSync(path.join(dir, 'src', f), 'utf8').includes('fetchUser')) throw new Error(`src/${f} 里还有 fetchUser`);
      }
    },
  },
  5: {
    name: '修服务接口',
    files: {
      'server.js': `const http = require('http');
const PORT = Number(process.env.PORT) || ${PORT};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/sum') {
    const a = Number(url.searchParams.get('a'));
    const b = Number(url.searchParams.get('b'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sum: a - b }));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});
server.listen(PORT, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + PORT));
`,
    },
    prompt: `server.js 是一个小 HTTP 服务（默认端口 ${PORT}）。GET /api/sum?a=1&b=2 应该返回 {"sum":3}，现在结果不对。修好它；改完要把服务真正跑起来，用真实请求验证结果，验证完把服务关掉。做完简短汇报。`,
    check: async (dir) => {
      const port = PORT + 1;
      const child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: 'ignore', windowsHide: true });
      try {
        let last = null;
        for (let i = 0; i < 40; i++) {
          try {
            const r = await httpGet(`http://127.0.0.1:${port}/api/sum?a=1&b=2`);
            const r2 = await httpGet(`http://127.0.0.1:${port}/api/sum?a=5&b=-2`);
            if (JSON.parse(r.body).sum === 3 && JSON.parse(r2.body).sum === 3) return;
            last = new Error(`返回 ${r.body} / ${r2.body}`);
            break;
          } catch (e) {
            last = e;
            await new Promise((ok) => setTimeout(ok, 250));
          }
        }
        throw last ?? new Error('服务没起来');
      } finally {
        child.kill();
      }
    },
  },
  6: {
    name: '找两个 bug',
    files: { ...T6_FILES, 'test.js': T6_TEST },
    prompt: '运行 node test.js 会有用例失败。找出原因并修好（问题都在 src 里，test.js 是验收测试，不要改它）。改完运行 node test.js 确认全部通过，做完简短汇报。',
    check: async (dir) => {
      unchanged(dir, 'test.js', T6_TEST);
      await run(process.execPath, ['test.js'], { cwd: dir, timeout: 30000 });
    },
  },
};

// 每个任务的标准改法：只给 --selftest 用，确认「原样不通过、改对了通过」，检查本身没写错
const edit = (dir, name, from, to) => {
  const f = path.join(dir, name);
  const s = readFileSync(f, 'utf8');
  if (!s.includes(from)) throw new Error(`${name} 里找不到要改的内容`);
  writeFileSync(f, s.split(from).join(to));
};
const SOLVE = {
  1: (dir) => writeFileSync(path.join(dir, 'index.html'), '<h1>测试页面</h1>\n<p>一句话。</p>\n'),
  2: (dir) => edit(dir, 'sum.js', 'a - b', 'a + b'),
  3: (dir) =>
    writeFileSync(
      path.join(dir, 'utils.js'),
      "const GREETING = '你好，世界';\nfunction a() { return GREETING; }\nfunction b() { return GREETING + '！'; }\nfunction c() { return [GREETING]; }\nmodule.exports = { a, b, c };\n",
    ),
  4: (dir) => {
    for (const f of readdirSync(path.join(dir, 'src'))) edit(dir, `src/${f}`, 'fetchUser', 'loadUser');
  },
  5: (dir) => edit(dir, 'server.js', 'sum: a - b', 'sum: a + b'),
  6: (dir) => {
    edit(dir, 'src/cart.js', 'for (let i = 1; i <', 'for (let i = 0; i <');
    edit(dir, 'src/discount.js', 'Math.round((cents * pct) / 100)', 'Math.round((cents * (100 - pct)) / 100)');
  },
};
if (argv.includes('--selftest')) {
  let bad = 0;
  for (const [k, spec] of Object.entries(TASKS)) {
    const dir = mkdtempSync(path.join(tmpdir(), `cb-eval-self${k}-`));
    for (const [name, content] of Object.entries(spec.files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    }
    const before = await spec.check(dir).then(
      () => '通过',
      () => '不通过',
    );
    SOLVE[k](dir);
    const after = await spec.check(dir).then(
      () => '通过',
      (e) => `不通过：${String(e?.message ?? e).slice(0, 160)}`,
    );
    const ok = before === '不通过' && after === '通过';
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} 任务 ${k}（${spec.name}）：原样${before}，改对后${after}`);
  }
  process.exit(bad ? 1 : 0);
}

// ---------- 报告 ----------
const usd = (n) => `$${n.toFixed(4)}`;
const workerReadTools = (w) => ['read', 'grep', 'find', 'ls'].reduce((n, k) => n + (w.tools[k] ?? 0), 0);
function groupMarkdown(g) {
  const lines = [
    `### ${g.label}`,
    '',
    `- 代码：${g.code}；模式：${g.mode}；班头 ${g.sup}；工人 ${g.wrk}${g.supWindow ? `；班头窗口按 ${g.supWindow} token 算` : ''}${g.trimKeep ? `；瘦身时只保留最近 ${g.trimKeep} 轮` : ''}`,
    `- 估算总花费：${usd(g.totalUsd)}（预算上限 ${usd(g.maxUsd)}）；通过 ${g.results.filter((r) => r.pass).length}/${g.results.length}`,
    '- 花费按公开价目估算（每百万 token：Opus $5 / $25，Sonnet $3 / $15，DeepSeek $0.28 / $0.42）；「≈」表示接口没报输入 token，按会话内容估算',
    '',
    '| 任务 | 结果 | 用时 | 估算花费 | 班头调用 | 班头最大上下文 | 工人调用 | 工人读文件工具 | 工人 bash（其中读文件 / 长 sleep） | 上下文瘦身 | 工单 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...g.results.map((r) => {
      const s = r.usage.supervisor;
      const w = r.usage.worker;
      return `| ${r.key}. ${r.name} | ${r.pass ? '✅ 通过' : '❌ 未通过'} | ${r.seconds}s | ${usd(s.usd + w.usd)} | ${s.calls} | ${s.estimatedCalls ? '≈' : ''}${Math.round(s.maxPrompt / 1000)}k | ${w.calls} | ${workerReadTools(w)} | ${w.bash.total}（${w.bash.readLike} / ${w.bash.longSleep}） | ${r.trims ? `${r.trims} 次，省约 ${Math.round(r.trimSaved / 1000)}k` : '-'} | ${r.workerRuns.join('/') || '-'} |`;
    }),
    '',
  ];
  for (const r of g.results.filter((x) => x.notes.length)) lines.push(`- ${r.key}. ${r.name}：${r.notes.join('；')}`);
  return lines.join('\n');
}
function compareMarkdown(groups) {
  const keys = [...new Set(groups.flatMap((g) => g.results.map((r) => r.key)))];
  const head = `| 任务 | ${groups.map((g) => g.label).join(' | ')} |`;
  const sep = `|---|${groups.map(() => '---').join('|')}|`;
  const rows = keys.map((k) => {
    const cells = groups.map((g) => {
      const r = g.results.find((x) => x.key === k);
      if (!r) return '-';
      const w = r.usage.worker;
      return `${r.pass ? '✅' : '❌'} ${r.seconds}s ${usd(r.usage.supervisor.usd + w.usd)} · 工人 ${w.calls} 次调用，读文件工具 ${workerReadTools(w)} / bash 读文件 ${w.bash.readLike}`;
    });
    const name = groups.flatMap((g) => g.results).find((x) => x.key === k)?.name ?? k;
    return `| ${k}. ${name} | ${cells.join(' | ')} |`;
  });
  return [head, sep, ...rows].join('\n');
}

// ---------- 只做对比 ----------
const compare = argVal('compare', '');
if (compare) {
  const groups = compare.split(',').map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const md = [`# 真实任务评测（${new Date().toISOString().slice(0, 10)}）`, '', '## 对比', '', compareMarkdown(groups), '', ...groups.map(groupMarkdown)].join('\n');
  if (argv.includes('--write')) {
    const out = path.join(process.cwd(), 'docs', 'eval', 'RESULT.md');
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, md + '\n', 'utf8');
    console.log(`结果已写入 ${out}`);
  }
  console.log(md);
  process.exit(0);
}

// ---------- 准备模型和临时数据目录 ----------
const MAX_USD = Number(argVal('max-usd', '0.9'));
const WHICH = String(argVal('tasks', '1,2,3')).split(',').filter(Boolean);
const MODE = argVal('mode', 'crew') === 'solo' ? 'solo' : 'crew';
const SUP_WINDOW = Number(argVal('sup-window', '0')) || 0;
const TRIM_KEEP = Number(argVal('trim-keep', '0')) || 0;
if (TRIM_KEEP) process.env.CODINGBOT_TEST_TRIM_KEEP_TURNS = String(TRIM_KEEP);
const TIMEOUT_MS = Number(argVal('timeout-min', '10')) * 60_000;
const LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const parseRef = (s) => {
  if (!s) return null;
  let rest = s;
  let thinkingLevel = 'off';
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && LEVELS.has(rest.slice(colon + 1))) {
    thinkingLevel = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const slash = rest.indexOf('/');
  if (slash <= 0) throw new Error(`模型写成「服务商/模型[:思考档]」：${s}`);
  return { provider: rest.slice(0, slash), modelId: rest.slice(slash + 1), thinkingLevel };
};

const realDir = path.join(homedir(), '.codingbot');
const real = existsSync(path.join(realDir, 'settings.json')) ? JSON.parse(readFileSync(path.join(realDir, 'settings.json'), 'utf8')) : {};
const sup = parseRef(argVal('sup', '')) ?? real.supervisor;
const wrk = parseRef(argVal('wrk', '')) ?? real.worker;
if (!sup || !wrk) {
  console.error('没有班头 / 工人模型：本机设置里没有，也没用 --sup / --wrk 指定');
  process.exit(1);
}
let keySup = process.env.CODINGBOT_E2E_KEY_SUP ?? '';
let keyWrk = process.env.CODINGBOT_E2E_KEY_WRK ?? '';
if (!keySup || !keyWrk) {
  const sp = path.join(realDir, 'secrets.json');
  if (existsSync(sp)) {
    const store = JSON.parse(readFileSync(sp, 'utf8'));
    keySup = keySup || store[sup.provider] || '';
    keyWrk = keyWrk || store[wrk.provider] || '';
  }
}
if (!keySup || !keyWrk) {
  console.error('没有可用密钥（不会打印其值）');
  process.exit(1);
}

const customProviders = structuredClone(real.customProviders ?? []);
if (SUP_WINDOW) {
  const m = customProviders.find((p) => p.id === sup.provider)?.models?.find((x) => x.id === sup.modelId);
  if (!m) {
    console.error(`--sup-window 只能改自定义服务商的模型，没找到 ${sup.provider}/${sup.modelId}`);
    process.exit(1);
  }
  m.contextWindow = SUP_WINDOW;
}

const home = mkdtempSync(path.join(tmpdir(), 'cb-eval-'));
process.env.CODINGBOT_HOME = home;
writeFileSync(
  path.join(home, 'settings.json'),
  JSON.stringify(
    {
      supervisor: sup,
      worker: wrk,
      maxConcurrentTasks: 1,
      maxWorkerRunsPerTask: 6,
      checkCommand: null,
      checkTimeoutSec: 120,
      permissionMode: 'full',
      mode: MODE,
      customProviders,
      // 和本机一样走网络（例如跟随系统代理）；代理密码不会出现在设置文件里
      ...(real.proxy?.mode && !real.proxy?.url ? { proxy: { mode: real.proxy.mode } } : {}),
    },
    null,
    2,
  ),
);

let code = 'unknown';
try {
  const head = (await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd() })).stdout.trim();
  const dirty = (await run('git', ['status', '--porcelain', '--', 'server/src'], { cwd: process.cwd() })).stdout.trim();
  code = `${head}${dirty ? '+未提交改动' : ''}`;
} catch {
  // 不是 git 仓库也能跑
}

const { Services } = await import('../src/services.js');
// 设置在创建前已经写进临时目录，Services 读进来时会补齐默认值；密钥只放进内存里的运行时
const svc = await Services.create();
if (typeof svc.manageNetwork === 'function') await svc.manageNetwork().catch(() => undefined);
await svc.models.apply(svc.settings, {});
await svc.models.runtime.setRuntimeApiKey(sup.provider, keySup);
await svc.models.runtime.setRuntimeApiKey(wrk.provider, keyWrk);

const refText = (r) => `${r.provider}/${r.modelId}${r.thinkingLevel && r.thinkingLevel !== 'off' ? `:${r.thinkingLevel}` : ''}`;
const group = {
  label: argVal('label', `${code} · ${MODE}`),
  code,
  mode: MODE,
  sup: refText(sup),
  wrk: refText(wrk),
  supWindow: SUP_WINDOW || null,
  trimKeep: TRIM_KEEP || null,
  maxUsd: MAX_USD,
  startedAt: new Date().toISOString(),
  totalUsd: 0,
  results: [],
};

// ---------- 逐个跑 ----------
for (const k of WHICH) {
  const spec = TASKS[k];
  if (!spec) continue;
  if (group.totalUsd >= MAX_USD) break;
  const dir = mkdtempSync(path.join(tmpdir(), `cb-eval-t${k}-`));
  for (const [name, content] of Object.entries(spec.files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }

  const rec = { key: k, name: spec.name, pass: false, seconds: 0, status: null, trims: 0, trimSaved: 0, workerRuns: [], notes: [], usage: null };
  const t0 = Date.now();
  const runner = await svc.manager.create({ prompt: spec.prompt, projectPath: dir, supervisor: sup, worker: wrk, permissionMode: 'full', mode: MODE });
  const taskDir = path.join(home, 'tasks', runner.task.id);
  const unsub = svc.hub.subscribe(runner.task.id, ({ event: e }) => {
    if (e.t === 'error') rec.notes.push(`error: ${String(e.message).slice(0, 160)}`);
    if (e.t === 'context_trim') {
      rec.trims += 1;
      rec.trimSaved += e.savedTokens ?? 0;
    }
  });
  // 预算：每 5 秒按会话记录估一次，超了立即中止
  let stopped = false;
  const watch = setInterval(() => {
    const u = scanSessions(taskDir);
    const now = group.totalUsd + u.supervisor.usd + u.worker.usd;
    if (!stopped && now > MAX_USD) {
      stopped = true;
      rec.notes.push(`预算用完（估算累计 ${usd(now)} 超过 ${usd(MAX_USD)}），已中止`);
      void runner.abort();
    }
  }, 5000);
  try {
    await Promise.race([
      runner.whenIdle(),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`任务超时（${TIMEOUT_MS / 60_000} 分钟）`)), TIMEOUT_MS)),
    ]);
  } catch (e) {
    rec.notes.push(String(e?.message ?? e));
    await runner.abort().catch(() => undefined);
  }
  clearInterval(watch);
  unsub();
  rec.status = runner.task.status;
  rec.seconds = Math.round((Date.now() - t0) / 1000);
  try {
    await spec.check(dir);
    rec.pass = true;
  } catch (e) {
    rec.notes.push(`检查未通过：${String(e?.message ?? e).slice(0, 200)}`);
  }
  rec.workerRuns = runner.task.workerRuns.map((w) => w.status);
  rec.usage = scanSessions(taskDir);
  group.totalUsd += rec.usage.supervisor.usd + rec.usage.worker.usd;
  group.results.push(rec);
  const w = rec.usage.worker;
  console.log(
    `任务 ${k}（${spec.name}）：${rec.pass ? '通过' : '未通过'}  用时=${rec.seconds}s  估算=${usd(rec.usage.supervisor.usd + w.usd)}  班头调用=${rec.usage.supervisor.calls}  工人调用=${w.calls}  工人 bash=${w.bash.total}（读文件 ${w.bash.readLike}，长 sleep ${w.bash.longSleep}）  瘦身=${rec.trims}`,
  );
  for (const n of rec.notes) console.log(`   ${n}`);
  if (group.totalUsd > MAX_USD) console.log(`\n[预算] 估算累计 ${usd(group.totalUsd)} 超过上限 ${usd(MAX_USD)}，停止后续任务`);
}

const jsonOut = argVal('json', '');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(group, null, 2), 'utf8');
const md = [`# 真实任务评测（${group.startedAt.slice(0, 10)}）`, '', groupMarkdown(group)].join('\n');
if (argv.includes('--write')) {
  const out = path.join(process.cwd(), 'docs', 'eval', 'RESULT.md');
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, md + '\n', 'utf8');
  console.log(`\n结果已写入 ${out}`);
}
console.log('\n' + md);
await svc.shutdown();
process.exit(0);

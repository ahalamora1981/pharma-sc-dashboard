import express from 'express';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================
// Lightweight .env Loader (strictly local pharma-sc-dashboard/.env)
// ============================================================
function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const localEnv = parseEnvFile(path.join(__dirname, '.env'));

const env = (key, fallback = '') =>
  process.env[key] || localEnv[key] || fallback;

const PORT = Number(env('PORT', '3080'));
const AO_BASE_URL = env('AO_BASE_URL', 'http://127.0.0.1:3000');
const AO_EMAIL = env('AO_EMAIL', 'admin@nvidia.com');
const AO_PASSWORD = env('AO_PASSWORD', 'AutoOntologyAdmin2026');
const TARGET_DB = env('TARGET_DB', 'demo_pharma_sc_dw');

const LLM_ENDPOINT = env('LLM_ENDPOINT', '').replace(/\/+$/, '');
const LLM_API_KEY = env('LLM_API_KEY', '');
const LLM_MODEL = env('LLM_MODEL', '');

const SQLITE_PATH = path.join(__dirname, 'data', 'pharma_sc.sqlite');
const ONTOLOGY_PATH = path.join(__dirname, 'ontology', 'pharma_ontology.json');

// Active runtime mode: 'standalone' (default) | 'auto-ontology'
let activeMode = env('DATA_MODE', 'standalone') === 'auto-ontology' ? 'auto-ontology' : 'standalone';

// ============================================================
// Local SQLite & Compiled Ontology Pack (Standalone Mode)
// ============================================================
let sqliteDb = null;
let ontologyPack = null;

function initStandaloneResources() {
  if (fs.existsSync(SQLITE_PATH)) {
    sqliteDb = new DatabaseSync(SQLITE_PATH, { readOnly: true });
    console.log(`[standalone] Loaded local SQLite DB: ${SQLITE_PATH}`);
  } else {
    console.warn(`[standalone] SQLite DB not found at ${SQLITE_PATH}`);
  }
  if (fs.existsSync(ONTOLOGY_PATH)) {
    ontologyPack = JSON.parse(fs.readFileSync(ONTOLOGY_PATH, 'utf-8'));
    console.log(`[standalone] Loaded compiled ontology pack: ${ontologyPack.tables?.length || 0} terms, ${ontologyPack.certifiedKpis?.length || 0} KPIs`);
  }
}
initStandaloneResources();

// ============================================================
// Postgres Pool (Auto Ontology Mode)
// ============================================================
const pool = new pg.Pool({
  host: env('PGHOST', '127.0.0.1'),
  port: Number(env('PGPORT', '5432')),
  user: env('PGUSER', 'postgres'),
  password: env('PGPASSWORD', 'AutoOntologyPg2026x'),
  database: TARGET_DB,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000,
});

// ============================================================
// Auto Ontology Silent Auto-Login Cookie Manager
// ============================================================
let cachedCookie = null;
let loginPromise = null;

async function ensureAoCookie(forceRefresh = false) {
  if (cachedCookie && !forceRefresh) return cachedCookie;
  if (loginPromise) return loginPromise;

  loginPromise = (async () => {
    const resp = await fetch(`${AO_BASE_URL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'http://localhost:3000' },
      body: JSON.stringify({ email: AO_EMAIL, password: AO_PASSWORD }),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`Auto Ontology auto-login failed (${resp.status}): ${txt}`);
    }
    const setCookies = resp.headers.getSetCookie
      ? resp.headers.getSetCookie()
      : [resp.headers.get('set-cookie')].filter(Boolean);
    const cookieStr = setCookies.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
    if (!cookieStr) throw new Error('Auto Ontology login returned no session cookie.');
    cachedCookie = cookieStr;
    return cachedCookie;
  })();

  try {
    return await loginPromise;
  } finally {
    loginPromise = null;
  }
}

async function aoFetch(apiPath, options = {}, retried = false) {
  const cookie = await ensureAoCookie(retried);
  const headers = { 'Origin': 'http://localhost:3000', 'Cookie': cookie, ...(options.headers || {}) };
  const resp = await fetch(`${AO_BASE_URL}${apiPath}`, { ...options, headers });
  if (resp.status === 401 && !retried) {
    cachedCookie = null;
    return aoFetch(apiPath, options, true);
  }
  return resp;
}

// ============================================================
// Read-Only SQL Guard & Dual-Dialect Adapter (Postgres <-> SQLite)
// ============================================================
const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|EXECUTE|CALL|ATTACH|DETACH|PRAGMA)\b/i;

function sanitizeSql(rawSql) {
  let sql = String(rawSql || '').trim().replace(/;+\s*$/, '').trim();
  if (!sql) throw new Error('SQL 不能为空');

  const withoutComments = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();

  if (!/^(SELECT|WITH)\b/i.test(withoutComments)) {
    throw new Error('安全限制：仅允许执行只读 SELECT / WITH 查询');
  }
  if (FORBIDDEN_SQL.test(withoutComments)) {
    throw new Error('安全限制：检测到非只读 SQL 关键字');
  }
  if (withoutComments.includes(';')) {
    throw new Error('安全限制：不允许一次执行多条 SQL 语句');
  }
  return sql;
}

function adaptSqlForSqlite(sql) {
  return sql
    // demo_pharma_sc_dw.ops.sales_orders -> ops_sales_orders
    .replace(/\bdemo_pharma_sc_dw\.(mdm|scm|ops)\.([a-zA-Z0-9_]+)\b/gi, '$1_$2')
    // ops.sales_orders -> ops_sales_orders
    .replace(/\b(mdm|scm|ops)\.([a-zA-Z0-9_]+)\b/gi, '$1_$2')
    // TO_CHAR(col, 'YYYY-MM') -> strftime('%Y-%m', col)
    .replace(/TO_CHAR\(\s*([^,]+?)\s*,\s*'YYYY-MM'\s*\)/gi, "strftime('%Y-%m', $1)")
    // Postgres casts ::numeric -> * 1.0 (preserves floating-point division in SQLite!)
    .replace(/::(numeric|float|double precision|real)\b/gi, ' * 1.0')
    .replace(/::(int|integer|bigint|text)\b/gi, '')
    // Boolean literals
    .replace(/\b=\s*true\b/gi, '= 1')
    .replace(/\b=\s*false\b/gi, '= 0')
    .replace(/\bIS\s+TRUE\b/gi, '= 1')
    .replace(/\bIS\s+FALSE\b/gi, '= 0')
    // ILIKE -> LIKE (SQLite LIKE is case-insensitive for ASCII)
    .replace(/\bILIKE\b/gi, 'LIKE');
}

function adaptSqlForPostgres(sql) {
  return sql
    // ops_sales_orders -> demo_pharma_sc_dw.ops.sales_orders (only for known schema prefixes)
    .replace(/\b(mdm|scm|ops)_(drugs|suppliers|warehouses|customers|batches|purchase_orders|inventory_snapshots|demand_forecasts|sales_orders|cold_chain_shipments|quality_events)\b/gi, 'demo_pharma_sc_dw.$1.$2')
    // strftime('%Y-%m', col) -> TO_CHAR(col, 'YYYY-MM')
    .replace(/strftime\(\s*'%Y-%m'\s*,\s*([^)]+?)\s*\)/gi, "TO_CHAR($1, 'YYYY-MM')")
    // SQLite boolean integer comparisons on known boolean columns
    .replace(/\b(vbp_flag|nrdl_flag|is_on_time|is_in_full|temp_excursion_flag|cold_chain_capable|gsp_cert_valid)\s*=\s*1\b/gi, '$1 = true')
    .replace(/\b(vbp_flag|nrdl_flag|is_on_time|is_in_full|temp_excursion_flag|cold_chain_capable|gsp_cert_valid)\s*=\s*0\b/gi, '$1 = false');
}

function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 18) return Number(v);
  return v;
}

function executeSqliteQuery(rawSql) {
  if (!sqliteDb) throw new Error('本地 SQLite 数据库未加载');
  const start = Date.now();
  const cleanSql = sanitizeSql(rawSql);
  const adapted = adaptSqlForSqlite(cleanSql);
  const stmt = sqliteDb.prepare(adapted);
  const rawRows = stmt.all();
  const limited = rawRows.slice(0, 500);
  const columns = limited.length > 0 ? Object.keys(limited[0]) : [];
  const rows = limited.map((r) => {
    const out = {};
    for (const c of columns) out[c] = normalizeValue(r[c]);
    return out;
  });
  return {
    columns,
    rows,
    rowCount: rawRows.length,
    durationMs: Date.now() - start,
    executedAt: new Date().toISOString(),
    dialect: 'sqlite',
    executedSql: adapted,
  };
}

async function executePostgresQuery(rawSql) {
  const start = Date.now();
  const cleanSql = sanitizeSql(rawSql);
  const adapted = adaptSqlForPostgres(cleanSql);
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query("SET LOCAL statement_timeout = '10000'");
    const result = await client.query(adapted);
    await client.query('COMMIT');
    const columns = result.fields.map((f) => f.name);
    const rows = result.rows.slice(0, 500).map((row) => {
      const out = {};
      for (const col of columns) out[col] = normalizeValue(row[col]);
      return out;
    });
    return {
      columns,
      rows,
      rowCount: result.rowCount ?? rows.length,
      durationMs: Date.now() - start,
      executedAt: new Date().toISOString(),
      dialect: 'postgres',
      executedSql: adapted,
    };
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    if (client) client.release();
  }
}

// ============================================================
// Standalone Self-Healing Text-to-SQL Agent (Ontology Pack + LLM + SQLite)
// ============================================================
function buildOntologySystemPrompt() {
  if (!ontologyPack) return 'You are a SQLite BI SQL assistant.';
  const tableLines = ontologyPack.tables.map((t) => {
    const colStr = t.columns.map((c) => `${c.name}(${c.type})`).join(', ');
    return `- ${t.sqliteTable} [${t.term}, ${t.rowCount}行]: ${t.description}\n  列: ${colStr}`;
  }).join('\n');

  const relLines = ontologyPack.relationships.map((r) => `- ${r}`).join('\n');
  const enumLines = Object.entries(ontologyPack.enums || {})
    .map(([k, vals]) => `- ${k}: ${vals.join(', ')}`)
    .join('\n');
  const kpiLines = (ontologyPack.certifiedKpis || [])
    .map((k) => `- ${k.name}: ${k.description}\n  参考SQL: ${k.expression}`)
    .join('\n');

  return `你是 Infosys 医药供应链决策驾驶舱的语义本体分析专家，底层连接本地编译态 SQLite 数据库。
严格依据以下从 NVIDIA Auto Ontology 导出的医药供应链语义本体生成精准的 SQLite 只读 SQL：

【数据表与业务语义 (11 Terms)】
${tableLines}

【表间关联关系 (Join Graph)】
${relLines}

【关键字段真实枚举值】
${enumLines}

【已认证核心医药 KPI 口径】
${kpiLines}

【SQLite 方言规则】
1. 只能输出单条 SELECT 或 WITH 只读查询，禁止任何写操作或分号结尾。
2. 布尔字段为 INTEGER：1 表示 true，0 表示 false（如 d.vbp_flag = 1, o.is_on_time = 1, s.temp_excursion_flag = 1）。
3. 日期字段为 YYYY-MM-DD 文本：按月分组用 strftime('%Y-%m', col)，日期差天数用 julianday(d1) - julianday(d2)。
4. 比率或百分比请乘以 100.0 并用 ROUND(..., 1) 保留 1 位小数，避免整数除法归零。
5. 结果尽量简洁适合 BI 可视化（建议返回 2~6 列，最多 20 行，列别名优先用简洁中文或清晰英文）。

请**只返回一个 JSON 对象**（不要输出多余解释或 markdown 代码块之外的文本），格式如下：
{
  "title": "简短专业中文图表标题（15字以内）",
  "chartType": "bar | hbar | line | donut | table | kpi 之一",
  "sql": "完整可执行的 SQLite SELECT 语句",
  "reasoning": "一句话说明用到的本体实体与口径"
}`;
}

async function callStandaloneLlm(messages, sessionId = 'rxpulse-standalone') {
  // Dynamically reload local .env so editing LLM_API_KEY takes effect immediately without restart
  const freshEnv = parseEnvFile(path.join(__dirname, '.env'));
  const endpoint = (process.env.LLM_ENDPOINT || freshEnv.LLM_ENDPOINT || LLM_ENDPOINT || '').replace(/\/+$/, '');
  const apiKey = process.env.LLM_API_KEY || freshEnv.LLM_API_KEY || LLM_API_KEY || '';
  const model = process.env.LLM_MODEL || freshEnv.LLM_MODEL || LLM_MODEL || '';

  if (!endpoint || !apiKey || !model) {
    throw new Error('未配置大模型 API Key（请在 pharma-sc-dashboard/.env 中填写 LLM_API_KEY、LLM_ENDPOINT 与 LLM_MODEL）');
  }
  const resp = await fetch(`${endpoint}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'x-opencode-session': sessionId,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`LLM 接口返回 ${resp.status}: ${errText.slice(0, 200)}`);
  }
  const data = await resp.json();
  const content = data.choices?.[0]?.message?.content || '';
  return content;
}

function extractJsonObject(text) {
  const cleaned = String(text || '').trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('模型未返回有效 JSON 规格');
  return JSON.parse(candidate.slice(start, end + 1));
}

async function handleStandaloneChat(question, conversationId, res) {
  const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  send({ type: 'meta', conversationId, mode: 'standalone' });
  send({ type: 'step', node: 'ontology', label: `加载本地本体包 (${ontologyPack?.tables?.length || 11} Terms · ${ontologyPack?.certifiedKpis?.length || 9} KPIs)` });

  const messages = [
    { role: 'system', content: buildOntologySystemPrompt() },
    { role: 'user', content: question },
  ];

  let parsed = null;
  let queryRes = null;
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      send({
        type: 'step',
        node: 'llm',
        label: attempt === 1 ? `语义推理与 SQLite SQL 生成 (${LLM_MODEL.split('/').pop()})` : `SQL 报错自修复中 (第 ${attempt - 1} 次重试)`,
      });

      const rawText = await callStandaloneLlm(messages, conversationId);
      parsed = extractJsonObject(rawText);
      if (!parsed.sql) throw new Error('未生成有效 SQL');

      send({ type: 'sql', node: 'sql', sql: parsed.sql });
      send({ type: 'step', node: 'sqlite', label: '本地 SQLite 实时执行与结果校验' });

      queryRes = executeSqliteQuery(parsed.sql);
      lastError = null;
      break;
    } catch (err) {
      lastError = err.message;
      messages.push({ role: 'assistant', content: parsed ? JSON.stringify(parsed) : '' });
      messages.push({
        role: 'user',
        content: `上述 SQL 在 SQLite 中执行失败，报错如下：\n${err.message}\n请修正 SQL 并严格按原 JSON 格式重新输出。`,
      });
    }
  }

  if (lastError || !queryRes) {
    send({ type: 'error', message: `独立模式查询失败：${lastError}` });
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  // Generate crisp business summary from real returned rows
  let summary = parsed.reasoning || `已完成本地 SQLite 实时分析，共返回 ${queryRes.rowCount} 条结果。`;
  try {
    send({ type: 'step', node: 'summarize', label: '生成业务洞察与 BI 可视化规格' });
    const previewRows = queryRes.rows.slice(0, 8);
    const sumText = await callStandaloneLlm([
      {
        role: 'system',
        content: '你是医药供应链 BI 分析师。根据问题与查询结果，用 1~2 句简洁、专业、带具体数字的中文总结核心发现（不要写 markdown 表格或大段文字，控制在 90 字以内）。',
      },
      {
        role: 'user',
        content: `问题：${question}\n返回总行数：${queryRes.rowCount}\n前几行数据：${JSON.stringify(previewRows)}`,
      },
    ], conversationId);
    if (sumText && sumText.trim()) summary = sumText.trim();
  } catch { /* keep reasoning fallback */ }

  send({
    type: 'result',
    answer: {
      response: summary,
      sql_code: queryRes.executedSql,
    },
    target_db: 'pharma_sc.sqlite (Standalone)',
  });

  const chartSpec = {
    type: parsed.chartType || 'bar',
    title: parsed.title || question.slice(0, 18),
  };
  send({
    type: 'charts',
    content: '```chart\n' + JSON.stringify(chartSpec) + '\n```',
  });

  res.write('data: [DONE]\n\n');
  res.end();
}

// ============================================================
// Express App & Dual-Mode Routes
// ============================================================
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function resolveMode(req) {
  const reqMode = req.query?.mode || req.body?.mode || req.headers['x-data-mode'];
  if (reqMode === 'standalone' || reqMode === 'auto-ontology') return reqMode;
  return activeMode;
}

// Switch active mode at runtime
app.post('/api/mode', (req, res) => {
  const next = req.body?.mode;
  if (next !== 'standalone' && next !== 'auto-ontology') {
    return res.status(400).json({ error: 'mode 必须为 standalone 或 auto-ontology' });
  }
  if (next === 'standalone' && !sqliteDb) {
    return res.status(400).json({ error: '未找到本地 SQLite 文件，请先运行导出脚本' });
  }
  activeMode = next;
  console.log(`[mode] Switched active mode -> ${activeMode}`);
  res.json({ mode: activeMode });
});

// Health Check (reports BOTH standalone SQLite & Auto Ontology readiness)
app.get('/api/health', async (req, res) => {
  const mode = resolveMode(req);
  const status = {
    ok: true,
    mode,
    targetDb: mode === 'standalone' ? 'pharma_sc.sqlite' : TARGET_DB,
    standalone: {
      ready: Boolean(sqliteDb && ontologyPack),
      dbFile: 'data/pharma_sc.sqlite',
      termsCount: ontologyPack?.tables?.length || 0,
      kpisCount: ontologyPack?.certifiedKpis?.length || 0,
      llmConfigured: Boolean(LLM_ENDPOINT && LLM_API_KEY && LLM_MODEL),
      llmModel: LLM_MODEL ? LLM_MODEL.split('/').pop() : null,
    },
    postgres: { connected: false },
    autoOntology: { connected: false, url: AO_BASE_URL },
    checkedAt: new Date().toISOString(),
  };

  // Probe Postgres & Auto Ontology with short timeout so standalone stays fast even without Docker
  try {
    const r = await pool.query('SELECT current_database() AS db');
    status.postgres = { connected: true, db: r.rows[0].db };
  } catch (err) {
    status.postgres = { connected: false, error: err.message };
  }

  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2000);
    const aoResp = await aoFetch('/api/semantic-compilation/status', { signal: ac.signal });
    clearTimeout(timer);
    status.autoOntology.connected = aoResp.ok;
    if (aoResp.ok) {
      const data = await aoResp.json();
      status.autoOntology.semanticReady = !data.running;
    }
  } catch (err) {
    status.autoOntology = { connected: false, url: AO_BASE_URL, error: err.message };
  }

  // If active mode is auto-ontology but Docker/PG is offline, auto-fallback to standalone!
  if (activeMode === 'auto-ontology' && !status.postgres.connected && status.standalone.ready) {
    activeMode = 'standalone';
    status.mode = 'standalone';
    status.targetDb = 'pharma_sc.sqlite';
    status.autoFallback = true;
  }

  res.json(status);
});

// Catalog: Certified KPIs & Custom Analyses
app.get('/api/ontology/catalog', async (req, res) => {
  const mode = resolveMode(req);
  if (mode === 'standalone') {
    return res.json({
      mode: 'standalone',
      sqlAttributes: ontologyPack?.certifiedKpis || [],
      customAnalyses: ontologyPack?.customAnalyses || [],
    });
  }

  try {
    const [saResp, caResp] = await Promise.all([
      aoFetch('/api/sql-attributes'),
      aoFetch('/api/custom-analyses'),
    ]);
    const saJson = saResp.ok ? await saResp.json() : { data: [] };
    const caJson = caResp.ok ? await caResp.json() : { data: [] };
    res.json({
      mode: 'auto-ontology',
      sqlAttributes: saJson.data || ontologyPack?.certifiedKpis || [],
      customAnalyses: caJson.data || [],
    });
  } catch (err) {
    res.json({
      mode: 'standalone-fallback',
      sqlAttributes: ontologyPack?.certifiedKpis || [],
      customAnalyses: ontologyPack?.customAnalyses || [],
      warning: err.message,
    });
  }
});

// Execute Live Read-Only SQL (routes to SQLite or Postgres based on mode)
app.post('/api/query', async (req, res) => {
  const mode = resolveMode(req);
  try {
    const result = mode === 'standalone'
      ? executeSqliteQuery(req.body?.sql)
      : await executePostgresQuery(req.body?.sql);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message, mode });
  }
});

// AI Chat SSE Endpoint (routes to Standalone Ontology Agent or Auto Ontology)
app.post('/api/chat', async (req, res) => {
  const mode = resolveMode(req);
  const question = String(req.body?.question || '').trim();
  if (!question) return res.status(400).json({ error: '请输入分析问题' });

  const conversationId = req.body?.conversationId || crypto.randomUUID();
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  if (mode === 'standalone') {
    console.log(`[chat:standalone] (${conversationId}): ${question.slice(0, 60)}`);
    return handleStandaloneChat(question, conversationId, res);
  }

  // Auto Ontology Mode
  res.write(`data: ${JSON.stringify({ type: 'meta', conversationId, mode: 'auto-ontology' })}\n\n`);
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      console.log(`[chat:ao] client disconnected early (${conversationId})`);
      controller.abort();
    }
  });

  console.log(`[chat:ao] -> Auto Ontology (${conversationId}): ${question.slice(0, 60)}`);
  try {
    const upstream = await aoFetch('/api/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify({ question, conversation_id: conversationId, target_db: TARGET_DB }),
      signal: controller.signal,
    });

    console.log(`[chat:ao] <- Auto Ontology HTTP ${upstream.status} (${conversationId})`);
    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => 'Unknown error');
      res.write(`data: ${JSON.stringify({ type: 'error', message: `Auto Ontology 返回 ${upstream.status}: ${errText}` })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(decoder.decode(value, { stream: true }));
    }
    res.end();
  } catch (err) {
    if (err.name !== 'AbortError') {
      res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
      res.write('data: [DONE]\n\n');
    }
    res.end();
  }
});

app.post('/api/chat/cancel', async (req, res) => {
  const conversationId = req.body?.conversationId;
  if (!conversationId || resolveMode(req) === 'standalone') return res.json({ cancelled: false });
  try {
    const r = await aoFetch(`/api/chat/cancel?conversation_id=${encodeURIComponent(conversationId)}`, { method: 'POST' });
    res.json(r.ok ? await r.json() : { cancelled: false });
  } catch {
    res.json({ cancelled: false });
  }
});

// ============================================================
// Hackathon AI Modules: Morning Briefing & What-If Baselines
// ============================================================
async function runQueryByMode(mode, sql) {
  return mode === 'standalone' ? executeSqliteQuery(sql) : await executePostgresQuery(sql);
}

function buildServerWhere(filters = {}, kind = 'orders') {
  const allowedRegions = new Set(['EAST', 'SOUTH', 'NORTH', 'WEST']);
  const region = allowedRegions.has(filters.region) ? filters.region : 'ALL';
  const vbp = (filters.vbp === 'VBP' || filters.vbp === 'NON_VBP') ? filters.vbp : 'ALL';
  const period = (filters.period === 'Q4' || filters.period === 'H2') ? filters.period : 'ALL';

  const clauses = [];
  if (region !== 'ALL') {
    if (kind === 'orders') clauses.push(`c.region = '${region}'`);
    if (kind === 'cold' || kind === 'inventory' || kind === 'quality') clauses.push(`w.region = '${region}'`);
  }
  if (vbp !== 'ALL') {
    const flag = vbp === 'VBP' ? '1' : '0';
    if (kind === 'orders' || kind === 'inventory' || kind === 'quality' || kind === 'forecast') {
      clauses.push(`d.vbp_flag = ${flag}`);
    }
  }
  if (period !== 'ALL') {
    const startDate = period === 'Q4' ? '2026-10-01' : '2026-07-01';
    if (kind === 'orders') clauses.push(`o.order_date >= '${startDate}'`);
    if (kind === 'cold') clauses.push(`s.ship_date >= '${startDate}'`);
    if (kind === 'quality') clauses.push(`q.event_date >= '${startDate}'`);
    if (kind === 'forecast') clauses.push(`f.forecast_month >= '${startDate}'`);
  }
  return clauses.length ? ' AND ' + clauses.join(' AND ') : '';
}

function buildFallbackBriefing(snapshot, filters) {
  const otif = Number(snapshot.kpis.otifPct ?? 0);
  const cold = Number(snapshot.kpis.coldPct ?? 0);
  const nearExp = Number(snapshot.kpis.nearExpWan ?? 0);
  const loss = Number(snapshot.kpis.qualityLossWan ?? 0);

  // Health score 0-100
  let score = 100;
  if (otif < 92) score -= Math.min(30, Math.round((92 - otif) * 1.1));
  if (cold < 98) score -= Math.min(25, Math.round((98 - cold) * 2.5));
  if (nearExp > 150) score -= Math.min(20, Math.round((nearExp - 150) / 15));
  if (loss > 50) score -= Math.min(15, Math.round((loss - 50) / 10));
  score = Math.max(38, Math.min(99, score));

  const worstVbp = snapshot.worstVbp[0];
  const worstCarrier = snapshot.worstCarriers[0];
  const topInv = snapshot.topInventoryRisk[0];
  const delayedSup = snapshot.delayedSuppliers[0];

  const items = [];

  // Risk 1: VBP OTIF
  items.push({
    id: 'risk-vbp',
    severity: otif < 85 || (worstVbp && Number(worstVbp.otif_pct) < 75) ? 'P0' : 'P1',
    title: worstVbp
      ? `${worstVbp.region} 大区集采品种 ${worstVbp.generic_name} 履约告警`
      : '国家集采 (VBP) 订单交付率偏离目标红线',
    metricBadge: worstVbp ? `OTIF ${worstVbp.otif_pct}% (目标 ≥92%)` : `OTIF ${otif}%`,
    fact: worstVbp
      ? `当前全局 OTIF 为 ${otif}%，其中 ${worstVbp.region} 大区集采品种「${worstVbp.generic_name}」OTIF 仅 ${worstVbp.otif_pct}%（有效订单 ${worstVbp.orders} 笔，缺口明显）。`
      : `当前医药订单整体 OTIF 为 ${otif}%，低于 92% 行业交付基准线。`,
    rootCause: delayedSup
      ? `上游供应商「${delayedSup.supplier_name}」存在 ${delayedSup.delayed_cnt} 笔采购单延误，叠加区域仓安全库存不足导致欠交。`
      : '区域分仓集采品种安全库存水位偏低，跨仓补货响应滞后。',
    recommendation: '建议立即启动跨仓紧急调拨，并在沙盘中测算加急运力与违约成本的平衡点。',
    locateFilter: {
      region: worstVbp?.region || (filters.region !== 'ALL' ? filters.region : 'EAST'),
      vbp: 'VBP',
      widgetId: 'w-chart-vbp',
    },
    whatIfScenario: 'vbp',
  });

  // Risk 2: Cold Chain
  items.push({
    id: 'risk-cold',
    severity: cold < 95 || (worstCarrier && Number(worstCarrier.compliance_pct) < 92) ? 'P0' : 'P1',
    title: worstCarrier
      ? `2-8°C 冷链承运商 ${worstCarrier.carrier_name} 超温频发`
      : '2-8°C 生物制剂冷链温控合规率低于 98% 红线',
    metricBadge: worstCarrier ? `合规率 ${worstCarrier.compliance_pct}%` : `合规率 ${cold}%`,
    fact: worstCarrier
      ? `全局 2-8°C 冷链合规率 ${cold}%，承运商「${worstCarrier.carrier_name}」合规率仅 ${worstCarrier.compliance_pct}%（超温 ${worstCarrier.excursions} 次，平均超温 ${worstCarrier.avg_min ?? 0} 分钟）。`
      : `2-8°C 冷链温控合规率为 ${cold}%，低于 GSP 98% 红线要求。`,
    rootCause: '部分冷链线路干冰/主动温控箱保障不足，导致高货值生物制剂存在超温报废风险。',
    recommendation: '建议将低合规承运商的部分生物制剂运力切换至高合规承运商，并在沙盘测算运费增量与报废止损。',
    locateFilter: {
      region: filters.region || 'ALL',
      vbp: 'ALL',
      widgetId: 'w-chart-cold',
    },
    whatIfScenario: 'cold',
  });

  // Risk 3: Near-Expiry / Inventory
  items.push({
    id: 'risk-expiry',
    severity: nearExp > 150 ? 'P1' : 'P2',
    title: topInv
      ? `${topInv.wh_code} 仓「${topInv.generic_name}」效期与隔离风险积压`
      : '仓网近效期风险库存与预测偏差监控',
    metricBadge: `近效期货值 ¥${nearExp}万`,
    fact: topInv
      ? `当前近效期风险货值 ¥${nearExp}万、质量异常总损失 ¥${loss}万；${topInv.wh_code} 仓「${topInv.generic_name}」（${topInv.inv_status}）单品风险货值达 ¥${topInv.value_wan}万。`
      : `当前近效期风险库存货值 ¥${nearExp}万，质量与效期异常总损失 ¥${loss}万。`,
    rootCause: '前期 S&OP 需求预测正偏差叠加部分批次 QA 隔离，压缩了医院端可接受的剩余效期窗口。',
    recommendation: '建议对近效期批次执行 FEFO 优先出库与渠道折价清库，并同步压降下季度预测正偏差。',
    locateFilter: {
      region: filters.region || 'ALL',
      vbp: 'ALL',
      widgetId: 'w-table-alerts',
    },
    whatIfScenario: 'expiry',
  });

  const scopeLabel = filters.region && filters.region !== 'ALL' ? `${filters.region}大区` : '全网';
  const executiveSummary = `${scopeLabel}医药供应链今日健康度 ${score} 分：订单 OTIF ${otif}%、2-8℃冷链合规率 ${cold}%、近效期风险货值 ¥${nearExp}万。当前首要战役是拉回集采断供缺口与治理低合规冷链承运商。`;
  const voiceScript = `各位管理层早上好，这是 Infosys 医药供应链今日 AI 晨会巡检战报。当前${scopeLabel}供应链综合健康度 ${score} 分。第一项核心风险，订单 OTIF 交付率为百分之 ${otif}，${worstVbp ? `其中 ${worstVbp.region} 大区集采品种 ${worstVbp.generic_name} 仅百分之 ${worstVbp.otif_pct}，建议优先启动跨仓调拨。` : '低于百分之九十二目标线。'}第二项风险，2到8度冷链合规率为百分之 ${cold}，${worstCarrier ? `承运商 ${worstCarrier.carrier_name} 超温 ${worstCarrier.excursions} 次，建议在决策沙盘中评估运力切换方案。` : '需重点排查超温线路。'}第三项风险，近效期风险库存货值 ${nearExp} 万元，建议尽快启动折价清库与预测纠偏。播报完毕，请点击下方按钮进入沙盘推演。`;

  return {
    healthScore: score,
    executiveSummary,
    voiceScript,
    items,
  };
}

app.post('/api/briefing', async (req, res) => {
  const mode = resolveMode(req);
  const filters = {
    region: req.body?.region || 'ALL',
    vbp: req.body?.vbp || 'ALL',
    period: req.body?.period || 'ALL',
  };
  const start = Date.now();

  try {
    const wOrders = buildServerWhere(filters, 'orders');
    const wCold = buildServerWhere(filters, 'cold');
    const wInv = buildServerWhere(filters, 'inventory');
    const wQual = buildServerWhere(filters, 'quality');

    const [kpiOrders, kpiCold, kpiInv, kpiQual, worstVbpRes, worstCarriersRes, topInvRes, delayedSupRes] = await Promise.all([
      runQueryByMode(mode, `
        SELECT
          ROUND(AVG(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS otif_pct,
          COUNT(*) AS total_orders,
          SUM(CASE WHEN o.order_status IN ('BACKORDERED', 'PARTIAL_FULFILLED') THEN 1 ELSE 0 END) AS shortfall_orders
        FROM ops_sales_orders o
        JOIN mdm_customers c ON c.customer_id = o.customer_id
        JOIN mdm_drugs d ON d.drug_id = o.drug_id
        WHERE o.order_status <> 'CANCELLED' ${wOrders}
      `),
      runQueryByMode(mode, `
        SELECT
          ROUND(AVG(CASE WHEN s.temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS cold_pct,
          COUNT(*) AS total_shipments,
          SUM(CASE WHEN s.temp_excursion_flag = 1 THEN 1 ELSE 0 END) AS excursion_cnt
        FROM ops_cold_chain_shipments s
        JOIN mdm_warehouses w ON w.warehouse_id = s.warehouse_id
        WHERE s.required_temp_range = '2-8C' ${wCold}
      `),
      runQueryByMode(mode, `
        SELECT
          ROUND(COALESCE(SUM(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN i.inventory_value ELSE 0 END), 0) / 10000.0, 1) AS near_exp_wan,
          COUNT(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN 1 END) AS near_exp_lots,
          ROUND(COALESCE(SUM(CASE WHEN i.inv_status = 'QUARANTINED' THEN i.inventory_value ELSE 0 END), 0) / 10000.0, 1) AS quarantined_wan
        FROM scm_inventory_snapshots i
        JOIN mdm_warehouses w ON w.warehouse_id = i.warehouse_id
        JOIN mdm_drugs d ON d.drug_id = i.drug_id
        WHERE 1=1 ${wInv}
      `),
      runQueryByMode(mode, `
        SELECT
          ROUND(COALESCE(SUM(q.financial_loss), 0) / 10000.0, 1) AS loss_wan,
          COUNT(*) AS event_cnt
        FROM ops_quality_events q
        JOIN mdm_warehouses w ON w.warehouse_id = q.warehouse_id
        JOIN mdm_drugs d ON d.drug_id = q.drug_id
        WHERE 1=1 ${wQual}
      `),
      runQueryByMode(mode, `
        SELECT
          c.region,
          d.generic_name,
          COUNT(*) AS orders,
          ROUND(AVG(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS otif_pct
        FROM ops_sales_orders o
        JOIN mdm_customers c ON c.customer_id = o.customer_id
        JOIN mdm_drugs d ON d.drug_id = o.drug_id
        WHERE o.order_status <> 'CANCELLED' AND d.vbp_flag = 1 ${wOrders}
        GROUP BY c.region, d.generic_name
        HAVING COUNT(*) >= 3
        ORDER BY otif_pct ASC
        LIMIT 3
      `),
      runQueryByMode(mode, `
        SELECT
          s.carrier_name,
          COUNT(*) AS shipments,
          SUM(CASE WHEN s.temp_excursion_flag = 1 THEN 1 ELSE 0 END) AS excursions,
          ROUND(AVG(CASE WHEN s.temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS compliance_pct,
          ROUND(AVG(CASE WHEN s.temp_excursion_flag = 1 THEN s.excursion_duration_min END), 0) AS avg_min
        FROM ops_cold_chain_shipments s
        JOIN mdm_warehouses w ON w.warehouse_id = s.warehouse_id
        WHERE s.required_temp_range = '2-8C' ${wCold}
        GROUP BY s.carrier_name
        ORDER BY compliance_pct ASC
        LIMIT 3
      `),
      runQueryByMode(mode, `
        SELECT
          w.wh_code,
          w.region,
          d.generic_name,
          i.inv_status,
          ROUND(SUM(i.inventory_value) / 10000.0, 1) AS value_wan
        FROM scm_inventory_snapshots i
        JOIN mdm_warehouses w ON w.warehouse_id = i.warehouse_id
        JOIN mdm_drugs d ON d.drug_id = i.drug_id
        WHERE i.inv_status IN ('NEAR_EXPIRY', 'QUARANTINED') ${wInv}
        GROUP BY w.wh_code, w.region, d.generic_name, i.inv_status
        ORDER BY value_wan DESC
        LIMIT 3
      `),
      runQueryByMode(mode, `
        SELECT
          s.supplier_name,
          COUNT(*) AS delayed_cnt
        FROM scm_purchase_orders po
        JOIN mdm_suppliers s ON s.supplier_id = po.supplier_id
        WHERE po.po_status = 'DELAYED'
        GROUP BY s.supplier_name
        ORDER BY delayed_cnt DESC
        LIMIT 3
      `),
    ]);

    const snapshot = {
      kpis: {
        otifPct: kpiOrders.rows[0]?.otif_pct ?? 0,
        totalOrders: kpiOrders.rows[0]?.total_orders ?? 0,
        shortfallOrders: kpiOrders.rows[0]?.shortfall_orders ?? 0,
        coldPct: kpiCold.rows[0]?.cold_pct ?? 0,
        totalShipments: kpiCold.rows[0]?.total_shipments ?? 0,
        excursionCnt: kpiCold.rows[0]?.excursion_cnt ?? 0,
        nearExpWan: kpiInv.rows[0]?.near_exp_wan ?? 0,
        nearExpLots: kpiInv.rows[0]?.near_exp_lots ?? 0,
        quarantinedWan: kpiInv.rows[0]?.quarantined_wan ?? 0,
        qualityLossWan: kpiQual.rows[0]?.loss_wan ?? 0,
        qualityEvents: kpiQual.rows[0]?.event_cnt ?? 0,
      },
      worstVbp: worstVbpRes.rows,
      worstCarriers: worstCarriersRes.rows,
      topInventoryRisk: topInvRes.rows,
      delayedSuppliers: delayedSupRes.rows,
    };

    const fallback = buildFallbackBriefing(snapshot, filters);
    let finalBriefing = { ...fallback, engine: 'rule-fallback' };

    // Try LLM executive polish with a strict 12s timeout so demo never hangs
    try {
      const llmPrompt = `你是 Infosys 医药供应链首席决策官的 AI 晨会巡检官。请基于以下刚刚从数据库实时拉取的指标快照，润色一份专业、犀利、简洁的晨会战报 JSON。
严格基于真实数字，严禁编造数据！

【当前筛选范围】大区=${filters.region}, 集采=${filters.vbp}, 周期=${filters.period}
【实时数据快照】
${JSON.stringify(snapshot)}

【基础结构参考】
${JSON.stringify({
  healthScore: fallback.healthScore,
  executiveSummary: fallback.executiveSummary,
  voiceScript: fallback.voiceScript,
  items: fallback.items.map(({ id, severity, title, metricBadge, fact, rootCause, recommendation }) => ({
    id, severity, title, metricBadge, fact, rootCause, recommendation,
  })),
})}

请只返回一个 JSON 对象，字段必须完全包含：
{
  "executiveSummary": "60字以内高管总览一句话",
  "voiceScript": "160字以内适合语音播报的流畅中文口语晨会简报（不要带特殊符号如%请写百分之）",
  "items": [
    { "id": "risk-vbp", "severity": "P0|P1|P2", "title": "18字内标题", "metricBadge": "简短核心数字", "fact": "45字内量化事实", "rootCause": "45字内跨表根因", "recommendation": "40字内行动建议" },
    { "id": "risk-cold", ... },
    { "id": "risk-expiry", ... }
  ]
}`;

      const llmRaw = await Promise.race([
        callStandaloneLlm([
          { role: 'system', content: '你只输出合法 JSON，不输出任何额外解释或 markdown 标记。' },
          { role: 'user', content: llmPrompt },
        ], `briefing-${Date.now()}`),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Briefing LLM timeout')), 12000)),
      ]);

      const parsed = extractJsonObject(llmRaw);
      if (parsed && Array.isArray(parsed.items) && parsed.items.length >= 2) {
        const mergedItems = fallback.items.map((base) => {
          const hit = parsed.items.find((x) => x.id === base.id) || {};
          return {
            ...base,
            severity: ['P0', 'P1', 'P2'].includes(hit.severity) ? hit.severity : base.severity,
            title: hit.title || base.title,
            metricBadge: hit.metricBadge || base.metricBadge,
            fact: hit.fact || base.fact,
            rootCause: hit.rootCause || base.rootCause,
            recommendation: hit.recommendation || base.recommendation,
          };
        });
        finalBriefing = {
          healthScore: fallback.healthScore,
          executiveSummary: parsed.executiveSummary || fallback.executiveSummary,
          voiceScript: parsed.voiceScript || fallback.voiceScript,
          items: mergedItems,
          engine: 'llm',
        };
      }
    } catch (llmErr) {
      console.warn(`[briefing] LLM fallback used: ${llmErr.message}`);
    }

    res.json({
      ...finalBriefing,
      snapshot,
      filters,
      mode,
      durationMs: Date.now() - start,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: `生成晨会战报失败: ${err.message}` });
  }
});

app.get('/api/whatif/baseline', async (req, res) => {
  const mode = resolveMode(req);
  const filters = {
    region: req.query?.region || 'ALL',
    vbp: req.query?.vbp || 'ALL',
    period: req.query?.period || 'ALL',
  };

  try {
    const wOrders = buildServerWhere(filters, 'orders');
    const wCold = buildServerWhere(filters, 'cold');
    const wInv = buildServerWhere(filters, 'inventory');
    const wForecast = buildServerWhere(filters, 'forecast');

    const [vbpSummaryRes, vbpByRegionRes, coldSummaryRes, coldCarriersRes, coldScrapRes, expirySummaryRes, expiryTopRes, forecastRes] = await Promise.all([
      runQueryByMode(mode, `
        SELECT
          COUNT(*) AS total_orders,
          SUM(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 1 ELSE 0 END) AS otif_orders,
          ROUND(AVG(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS otif_pct,
          SUM(CASE WHEN o.ordered_qty > o.delivered_qty THEN (o.ordered_qty - o.delivered_qty) ELSE 0 END) AS shortfall_qty,
          ROUND(COALESCE(SUM(CASE WHEN o.ordered_qty > o.delivered_qty THEN (o.ordered_qty - o.delivered_qty) * d.unit_price ELSE 0 END), 0) / 10000.0, 2) AS shortfall_value_wan
        FROM ops_sales_orders o
        JOIN mdm_customers c ON c.customer_id = o.customer_id
        JOIN mdm_drugs d ON d.drug_id = o.drug_id
        WHERE o.order_status <> 'CANCELLED' AND d.vbp_flag = 1 ${wOrders}
      `),
      runQueryByMode(mode, `
        SELECT
          c.region,
          COUNT(*) AS total_orders,
          SUM(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 1 ELSE 0 END) AS otif_orders,
          ROUND(AVG(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS otif_pct
        FROM ops_sales_orders o
        JOIN mdm_customers c ON c.customer_id = o.customer_id
        JOIN mdm_drugs d ON d.drug_id = o.drug_id
        WHERE o.order_status <> 'CANCELLED' AND d.vbp_flag = 1 ${wOrders}
        GROUP BY c.region
        ORDER BY c.region
      `),
      runQueryByMode(mode, `
        SELECT
          COUNT(*) AS total_shipments,
          SUM(CASE WHEN s.temp_excursion_flag = 1 THEN 1 ELSE 0 END) AS excursions,
          ROUND(AVG(CASE WHEN s.temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS compliance_pct,
          ROUND(AVG(s.freight_cost), 1) AS avg_freight
        FROM ops_cold_chain_shipments s
        JOIN mdm_warehouses w ON w.warehouse_id = s.warehouse_id
        WHERE s.required_temp_range = '2-8C' ${wCold}
      `),
      runQueryByMode(mode, `
        SELECT
          s.carrier_name,
          COUNT(*) AS shipments,
          SUM(CASE WHEN s.temp_excursion_flag = 1 THEN 1 ELSE 0 END) AS excursions,
          ROUND(AVG(CASE WHEN s.temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS compliance_pct,
          ROUND(AVG(s.freight_cost), 1) AS avg_freight
        FROM ops_cold_chain_shipments s
        JOIN mdm_warehouses w ON w.warehouse_id = s.warehouse_id
        WHERE s.required_temp_range = '2-8C' ${wCold}
        GROUP BY s.carrier_name
        ORDER BY compliance_pct ASC
      `),
      runQueryByMode(mode, `
        SELECT ROUND(COALESCE(SUM(financial_loss), 0) / 10000.0, 2) AS scrap_loss_wan
        FROM ops_quality_events
        WHERE event_type = 'TEMP_EXCURSION_SCRAP'
      `),
      runQueryByMode(mode, `
        SELECT
          ROUND(COALESCE(SUM(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN i.inventory_value ELSE 0 END), 0) / 10000.0, 2) AS near_exp_wan,
          COUNT(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN 1 END) AS near_exp_lots,
          ROUND(COALESCE(SUM(CASE WHEN i.inv_status = 'QUARANTINED' THEN i.inventory_value ELSE 0 END), 0) / 10000.0, 2) AS quarantined_wan,
          ROUND(COALESCE(SUM(i.inventory_value), 0) / 10000.0, 2) AS total_inv_wan
        FROM scm_inventory_snapshots i
        JOIN mdm_warehouses w ON w.warehouse_id = i.warehouse_id
        JOIN mdm_drugs d ON d.drug_id = i.drug_id
        WHERE 1=1 ${wInv}
      `),
      runQueryByMode(mode, `
        SELECT
          w.wh_code,
          d.generic_name,
          ROUND(SUM(i.inventory_value) / 10000.0, 1) AS value_wan
        FROM scm_inventory_snapshots i
        JOIN mdm_warehouses w ON w.warehouse_id = i.warehouse_id
        JOIN mdm_drugs d ON d.drug_id = i.drug_id
        WHERE i.inv_status = 'NEAR_EXPIRY' ${wInv}
        GROUP BY w.wh_code, d.generic_name
        ORDER BY value_wan DESC
        LIMIT 5
      `),
      runQueryByMode(mode, `
        SELECT
          ROUND(SUM(f.forecast_qty - f.actual_demand_qty) * 1.0 / NULLIF(SUM(f.actual_demand_qty), 0) * 100.0, 1) AS forecast_bias_pct
        FROM scm_demand_forecasts f
        JOIN mdm_drugs d ON d.drug_id = f.drug_id
        WHERE 1=1 ${wForecast}
      `),
    ]);

    res.json({
      mode,
      filters,
      vbp: {
        summary: vbpSummaryRes.rows[0] || {},
        byRegion: vbpByRegionRes.rows,
      },
      cold: {
        summary: coldSummaryRes.rows[0] || {},
        carriers: coldCarriersRes.rows,
        scrapLossWan: coldScrapRes.rows[0]?.scrap_loss_wan ?? 0,
      },
      expiry: {
        summary: expirySummaryRes.rows[0] || {},
        topItems: expiryTopRes.rows,
        forecastBiasPct: forecastRes.rows[0]?.forecast_bias_pct ?? 0,
      },
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: `拉取沙盘基数失败: ${err.message}` });
  }
});

app.listen(PORT, () => {
  console.log(`Infosys Pharma SC Dashboard listening on http://localhost:${PORT}`);
  console.log(`Default Mode: ${activeMode} | SQLite: ${sqliteDb ? 'READY' : 'MISSING'} | LLM: ${LLM_MODEL || 'NOT SET'}`);
});

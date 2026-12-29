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

app.listen(PORT, () => {
  console.log(`Infosys Pharma SC Dashboard listening on http://localhost:${PORT}`);
  console.log(`Default Mode: ${activeMode} | SQLite: ${sqliteDb ? 'READY' : 'MISSING'} | LLM: ${LLM_MODEL || 'NOT SET'}`);
});

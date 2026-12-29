// ============================================================
// RxPulse BI — Live-Connected Pharma Supply Chain Dashboard
// Every widget is a pure query container: stores SQL + visual spec only,
// and fetches real-time data from Postgres `demo_pharma_sc_dw` via /api/query.
// ============================================================

const STORAGE_KEY = 'rxpulse_bi_containers_v1';
const AI_LIBRARY_KEY = 'rxpulse_bi_ai_library_v1';
const THEME_KEY = 'rxpulse_bi_theme_v1';
const COPILOT_W_KEY = 'rxpulse_bi_copilot_w_v1';
const MODE_KEY = 'rxpulse_bi_mode_v1';
const DEFAULT_COPILOT_W = 430;

// Complex, multi-table pharma supply chain business prompts for Auto Ontology
const COMPLEX_PROMPTS = [
  {
    tag: '集采断供根因穿透',
    q: '按药品通用名和上游供应商穿透分析华东区国家集采（VBP）品种的订单缺货率、数量满足率与采购到货延迟天数，定位核心断供瓶颈',
  },
  {
    tag: '冷链超温 × 财务报损',
    q: '结合2-8°C冷链发运记录与质量事件，按承运商和大区统计冷链超温次数、平均超温时长以及对应的超温报废财务损失金额',
  },
  {
    tag: '预测偏差 × 近效期积压',
    q: '对比各大区与重点药品的2026年需求预测偏差率（Forecast Bias）与当前近效期库存货值，识别因高估需求导致效期积压的高风险品种',
  },
  {
    tag: '生物制剂隔离影响评估',
    q: '统计所有生物制剂（Biologics）中处于QA隔离或近效期状态的批次数量、涉及货值，以及对三甲医院客户OTIF交付率的影响',
  },
  {
    tag: 'CMO 供应商交期稳定性',
    q: '按供应商类型和GMP认证状态统计各上游供应商的采购总额、准时足量到货率（Supplier OTIF）及平均交期延误天数',
  },
  {
    tag: '仓网安全库存缺口调拨',
    q: '筛选各仓库当前可用库存低于安全库存警戒线的非隔离药品，按缺口数量、集采属性和所在区域排序，给出紧急补货优先级清单',
  },
];

// Default BI Container Definitions (NO static data — pure SQL + visual spec!)
const DEFAULT_CONTAINERS = [
  {
    id: 'w-kpi-otif',
    title: '医药订单 OTIF 交付率',
    sub: '准时足量交付率 · 目标 ≥92%',
    source: 'certified',
    col: 3,
    viewType: 'kpi',
    filterMode: 'orders',
    unit: '%',
    target: 92,
    higherIsBetter: true,
    sqlTemplate: `
      SELECT
        ROUND(AVG(CASE WHEN o.is_on_time AND o.is_in_full THEN 100.0 ELSE 0.0 END), 1) AS main_val,
        COUNT(*) AS total_orders
      FROM demo_pharma_sc_dw.ops.sales_orders o
      JOIN demo_pharma_sc_dw.mdm.customers c ON c.customer_id = o.customer_id
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = o.drug_id
      WHERE o.order_status <> 'CANCELLED' {{WHERE}}
    `,
    desc: '剔除 CANCELLED 取消订单后，同时满足准时交付与足量交付的订单占比（实时查询 ops.sales_orders）。',
  },
  {
    id: 'w-kpi-cold',
    title: '2-8°C 冷链温控合规率',
    sub: 'GSP 生物制剂冷链 · 红线 ≥98%',
    source: 'certified',
    col: 3,
    viewType: 'kpi',
    filterMode: 'cold',
    unit: '%',
    target: 98,
    higherIsBetter: true,
    sqlTemplate: `
      SELECT
        ROUND(AVG(CASE WHEN NOT s.temp_excursion_flag THEN 100.0 ELSE 0.0 END), 1) AS main_val,
        COUNT(*) AS total_shipments
      FROM demo_pharma_sc_dw.ops.cold_chain_shipments s
      JOIN demo_pharma_sc_dw.mdm.warehouses w ON w.warehouse_id = s.warehouse_id
      WHERE s.required_temp_range = '2-8C' {{WHERE}}
    `,
    desc: '统计 2-8°C 冷链发运记录中未发生超温事件的占比（实时查询 ops.cold_chain_shipments）。',
  },
  {
    id: 'w-kpi-nearexp',
    title: '近效期风险库存货值',
    sub: '低于医院收货门槛批次货值',
    source: 'certified',
    col: 3,
    viewType: 'kpi',
    filterMode: 'inventory',
    unit: '万元',
    target: 150,
    higherIsBetter: false,
    sqlTemplate: `
      SELECT
        ROUND(COALESCE(SUM(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN i.inventory_value ELSE 0 END), 0) / 10000.0, 1) AS main_val,
        COUNT(CASE WHEN i.inv_status = 'NEAR_EXPIRY' THEN 1 END) AS risk_lots
      FROM demo_pharma_sc_dw.scm.inventory_snapshots i
      JOIN demo_pharma_sc_dw.mdm.warehouses w ON w.warehouse_id = i.warehouse_id
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = i.drug_id
      WHERE 1=1 {{WHERE}}
    `,
    desc: '统计当前库存快照中处于 NEAR_EXPIRY 状态的批次总货值（实时查询 scm.inventory_snapshots）。',
  },
  {
    id: 'w-kpi-loss',
    title: '质量与效期异常总损失',
    sub: '超温报废 / 效期报损 / 退货',
    source: 'certified',
    col: 3,
    viewType: 'kpi',
    filterMode: 'quality',
    unit: '万元',
    target: 50,
    higherIsBetter: false,
    sqlTemplate: `
      SELECT
        ROUND(COALESCE(SUM(q.financial_loss), 0) / 10000.0, 1) AS main_val,
        COUNT(*) AS event_count
      FROM demo_pharma_sc_dw.ops.quality_events q
      JOIN demo_pharma_sc_dw.mdm.warehouses w ON w.warehouse_id = q.warehouse_id
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = q.drug_id
      WHERE 1=1 {{WHERE}}
    `,
    desc: '汇总所有医药质量与效期异常事件造成的直接财务损失（实时查询 ops.quality_events）。',
  },
  {
    id: 'w-chart-vbp',
    title: '集采 (VBP) 与非集采分区域 OTIF 诊断',
    sub: '对比各大区履约达成率与 92% 目标红线',
    source: 'certified',
    col: 6,
    viewType: 'grouped_bar',
    filterMode: 'orders',
    unit: '%',
    targetLine: 92,
    sqlTemplate: `
      SELECT
        c.region AS region,
        ROUND(AVG(CASE WHEN d.vbp_flag AND o.is_on_time AND o.is_in_full THEN 100.0 WHEN d.vbp_flag THEN 0.0 END), 1) AS "国家集采 (VBP)",
        ROUND(AVG(CASE WHEN NOT d.vbp_flag AND o.is_on_time AND o.is_in_full THEN 100.0 WHEN NOT d.vbp_flag THEN 0.0 END), 1) AS "非集采品种"
      FROM demo_pharma_sc_dw.ops.sales_orders o
      JOIN demo_pharma_sc_dw.mdm.customers c ON c.customer_id = o.customer_id
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = o.drug_id
      WHERE o.order_status <> 'CANCELLED' {{WHERE}}
      GROUP BY c.region
      ORDER BY c.region
    `,
    desc: '按大区拆解集采与非集采药品的 OTIF 交付率，快速定位区域集采断供瓶颈。',
  },
  {
    id: 'w-chart-cold',
    title: '2-8°C 冷链承运商温控合规率排行',
    sub: '按承运商统计 2-8°C 发运合规率（GSP 考核）',
    source: 'certified',
    col: 6,
    viewType: 'hbar',
    filterMode: 'cold',
    unit: '%',
    sqlTemplate: `
      SELECT
        s.carrier_name AS carrier,
        ROUND(AVG(CASE WHEN NOT s.temp_excursion_flag THEN 100.0 ELSE 0.0 END), 1) AS compliance_pct
      FROM demo_pharma_sc_dw.ops.cold_chain_shipments s
      JOIN demo_pharma_sc_dw.mdm.warehouses w ON w.warehouse_id = s.warehouse_id
      WHERE s.required_temp_range = '2-8C' {{WHERE}}
      GROUP BY s.carrier_name
      ORDER BY compliance_pct ASC
    `,
    desc: '按冷链承运商实时汇总 2-8°C 温控合规率，精准暴露超温高发承运商。',
  },
  {
    id: 'w-chart-forecast',
    title: '需求预测偏差率 (Forecast Bias) 月度趋势',
    sub: '正偏差 > +20% 易引发近效期库存积压',
    source: 'certified',
    col: 5,
    viewType: 'line',
    filterMode: 'forecast',
    unit: '%',
    targetLine: 20,
    sqlTemplate: `
      SELECT
        TO_CHAR(f.forecast_month, 'YYYY-MM') AS month,
        ROUND(SUM(f.forecast_qty - f.actual_demand_qty)::numeric / NULLIF(SUM(f.actual_demand_qty), 0) * 100.0, 1) AS forecast_bias_pct
      FROM demo_pharma_sc_dw.scm.demand_forecasts f
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = f.drug_id
      WHERE 1=1 {{WHERE}}
      GROUP BY 1
      ORDER BY 1
    `,
    desc: '实时跟踪 S&OP 需求计划预测偏差率走势，监控高估需求导致的效期风险。',
  },
  {
    id: 'w-table-alerts',
    title: '仓网近效期与低于安全库存实时预警清单',
    sub: '按货值排序 · 支撑 FEFO 清理与紧急调拨',
    source: 'certified',
    col: 7,
    viewType: 'table',
    filterMode: 'inventory',
    sqlTemplate: `
      SELECT
        w.wh_code AS "仓库",
        d.generic_name AS "药品通用名",
        i.inv_status AS "状态",
        SUM(i.available_qty) AS "可用量",
        SUM(i.safety_stock_qty) AS "安全库存",
        ROUND(SUM(i.inventory_value) / 10000.0, 1) AS "货值(万)"
      FROM demo_pharma_sc_dw.scm.inventory_snapshots i
      JOIN demo_pharma_sc_dw.mdm.warehouses w ON w.warehouse_id = i.warehouse_id
      JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = i.drug_id
      WHERE (i.inv_status IN ('NEAR_EXPIRY', 'QUARANTINED') OR i.available_qty < i.safety_stock_qty) {{WHERE}}
      GROUP BY w.wh_code, d.generic_name, i.inv_status
      ORDER BY "货值(万)" DESC
      LIMIT 15
    `,
    desc: '实时拉取处于近效期、隔离状态或低于安全库存警戒线的仓库药品清单。',
  },
];

// Extra preset business containers for "+ 添加组件"
const PRESET_CATALOG = [
  {
    title: '上游供应商准时到货率 (Supplier OTIF)',
    sub: 'CMO / 原料药供应瓶颈识别',
    viewType: 'hbar',
    col: 6,
    unit: '%',
    source: 'certified',
    meta: '条形图 · scm.purchase_orders',
    desc: '实时评估各上游供应商准时足量到货率，识别 CMO 供应延误风险。',
    sql: `SELECT s.supplier_name AS supplier,
       ROUND(AVG(CASE WHEN po.actual_receipt_date IS NOT NULL AND po.actual_receipt_date <= po.promised_date AND po.received_qty >= po.ordered_qty THEN 100.0 ELSE 0.0 END), 1) AS supplier_otif_pct
FROM demo_pharma_sc_dw.scm.purchase_orders po
JOIN demo_pharma_sc_dw.mdm.suppliers s ON s.supplier_id = po.supplier_id
WHERE po.po_status NOT IN ('IN_TRANSIT', 'CANCELLED')
GROUP BY s.supplier_name
ORDER BY supplier_otif_pct ASC`,
  },
  {
    title: '质量与效期异常财务损失结构',
    sub: '按质量事件类型拆解（万元）',
    viewType: 'donut',
    col: 4,
    unit: '万元',
    source: 'certified',
    meta: '环形图 · ops.quality_events',
    desc: '实时拆解超温报废、效期报损、客户退货等各类质量事件的财务损失占比。',
    sql: `SELECT event_type, ROUND(SUM(financial_loss) / 10000.0, 1) AS loss_wan
FROM demo_pharma_sc_dw.ops.quality_events
GROUP BY event_type
ORDER BY loss_wan DESC`,
  },
  {
    title: '2-8°C 冷链超温异常率月度走势',
    sub: '按月监控冷链温度异常波动',
    viewType: 'line',
    col: 6,
    unit: '%',
    source: 'certified',
    meta: '折线图 · ops.cold_chain_shipments',
    desc: '按月度实时统计 2-8°C 冷链发运超温异常率趋势。',
    sql: `SELECT TO_CHAR(ship_date, 'YYYY-MM') AS month,
       ROUND(AVG(CASE WHEN temp_excursion_flag THEN 100.0 ELSE 0.0 END), 1) AS excursion_pct
FROM demo_pharma_sc_dw.ops.cold_chain_shipments
WHERE required_temp_range = '2-8C'
GROUP BY 1
ORDER BY 1`,
  },
  {
    title: '国家集采 (VBP) 重点品种缺货率 Top 8',
    sub: '高风险断供品种实时监控',
    viewType: 'bar',
    col: 6,
    unit: '%',
    source: 'certified',
    meta: '柱状图 · ops.sales_orders',
    desc: '实时统计国家集采中标药品的订单缺货/欠交率排名。',
    sql: `SELECT d.generic_name AS drug,
       ROUND(AVG(CASE WHEN o.order_status IN ('BACKORDERED', 'PARTIAL_FULFILLED') THEN 100.0 ELSE 0.0 END), 1) AS stockout_pct
FROM demo_pharma_sc_dw.ops.sales_orders o
JOIN demo_pharma_sc_dw.mdm.drugs d ON d.drug_id = o.drug_id
WHERE o.order_status <> 'CANCELLED' AND d.vbp_flag = true
GROUP BY d.generic_name
ORDER BY stockout_pct DESC
LIMIT 8`,
  },
];

// ============================================================
// Application State
// ============================================================
const state = {
  theme: localStorage.getItem(THEME_KEY) || 'light',
  mode: localStorage.getItem(MODE_KEY) || 'standalone',
  region: 'ALL',
  vbp: 'ALL',
  period: 'ALL',
  editMode: false,
  dragSrcId: null,
  conversationId: null,
  streaming: false,
  widgets: loadContainers(),
  aiLibrary: [],
  pendingDeleteAiId: null,
  liveDataCache: new Map(), // widgetId -> { columns, rows, durationMs, executedAt, error }
  chartInstances: new Map(),
  chartObservers: new Map(),
  previewInstances: new Map(),
  aoCatalog: { sqlAttributes: [], customAnalyses: [] },
  activeCatalogTab: 'presets',
};

function loadContainers() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch { /* ignore */ }
  return DEFAULT_CONTAINERS.map((w) => ({ ...w }));
}

function saveContainers() {
  // Strictly persist container definitions ONLY (zero data rows!)
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.widgets));
}

function loadAiLibrary() {
  let list = [];
  try {
    const raw = localStorage.getItem(AI_LIBRARY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch { /* ignore */ }

  // Backfill any AI widgets already on the dashboard if not yet in the library
  let changed = false;
  for (const w of state.widgets) {
    if (w.source === 'ai' && w.sql && !list.some((x) => x.sql === w.sql && x.title === w.title)) {
      list.unshift({
        libId: 'ailib-' + (w.id || Date.now()),
        title: w.title,
        sub: w.sub || '来自 AI 对话 · 实时 SQL 容器',
        source: 'ai',
        col: w.col || 6,
        viewType: w.viewType || 'bar',
        filterMode: 'none',
        sql: w.sql,
        desc: w.desc || '',
        savedAt: new Date().toISOString(),
      });
      changed = true;
    }
  }
  if (changed) localStorage.setItem(AI_LIBRARY_KEY, JSON.stringify(list));
  return list;
}

function saveAiLibrary() {
  localStorage.setItem(AI_LIBRARY_KEY, JSON.stringify(state.aiLibrary));
  updateAiTabLabel();
}

function upsertAiLibraryItem(container) {
  const existingIdx = state.aiLibrary.findIndex((x) => x.sql === container.sql && x.viewType === container.viewType);
  const entry = {
    libId: 'ailib-' + Date.now(),
    title: container.title,
    sub: container.sub,
    source: 'ai',
    col: container.col,
    viewType: container.viewType,
    filterMode: 'none',
    sql: container.sql,
    desc: container.desc,
    savedAt: new Date().toISOString(),
  };
  if (existingIdx > -1) {
    state.aiLibrary[existingIdx] = { ...state.aiLibrary[existingIdx], ...entry, libId: state.aiLibrary[existingIdx].libId };
  } else {
    state.aiLibrary.unshift(entry);
  }
  saveAiLibrary();
}

function updateAiTabLabel() {
  const tab = document.getElementById('tabAiLibrary');
  if (tab) {
    tab.textContent = state.aiLibrary.length > 0 ? `AI 对话组件 (${state.aiLibrary.length})` : 'AI 对话组件';
  }
}

// ============================================================
// Theme Management (Light / Dark)
// ============================================================
function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
  document.getElementById('themeIcon').textContent = theme === 'dark' ? '☀️' : '🌙';
  document.getElementById('themeLabel').textContent = theme === 'dark' ? '浅色' : '深色';

  // Re-render all charts with updated theme tokens
  state.widgets.forEach((w) => {
    const cached = state.liveDataCache.get(w.id);
    if (cached && !cached.error) {
      renderWidgetVisual(w, cached);
    }
  });
}

function getChartThemeTokens() {
  const dark = state.theme === 'dark';
  return {
    text: dark ? '#CBD5E1' : '#334155',
    muted: dark ? '#94A3B8' : '#64748B',
    axisLine: dark ? '#334155' : '#CBD5E1',
    splitLine: dark ? '#1E293B' : '#F1F5F9',
    tooltipBg: dark ? '#0F172A' : '#FFFFFF',
    tooltipBorder: dark ? '#334155' : '#E2E8F0',
    tooltipText: dark ? '#F1F5F9' : '#0F172A',
    palette: dark
      ? ['#14B8A6', '#3B82F6', '#F59E0B', '#EF4444', '#A78BFA', '#38BDF8']
      : ['#0D6E6E', '#2563EB', '#D97706', '#DC2626', '#7C3AED', '#0284C7'],
  };
}

// ============================================================
// Dynamic SQL Filter Builder for Native Containers
// ============================================================
function resolveContainerSql(w) {
  if (!w.sqlTemplate) return w.sql;
  const clauses = [];
  const mode = w.filterMode;

  if (state.region !== 'ALL') {
    if (mode === 'orders') clauses.push(`c.region = '${state.region}'`);
    else if (mode === 'cold' || mode === 'inventory' || mode === 'quality') clauses.push(`w.region = '${state.region}'`);
    else if (mode === 'forecast') clauses.push(`f.region = '${state.region}'`);
  }

  if (state.vbp !== 'ALL') {
    const flag = state.vbp === 'VBP' ? 'true' : 'false';
    if (mode === 'orders' || mode === 'inventory' || mode === 'quality' || mode === 'forecast') {
      clauses.push(`d.vbp_flag = ${flag}`);
    }
  }

  if (state.period !== 'ALL') {
    const startDate = state.period === 'Q4' ? '2026-10-01' : '2026-07-01';
    if (mode === 'orders') clauses.push(`o.order_date >= '${startDate}'`);
    else if (mode === 'cold') clauses.push(`s.ship_date >= '${startDate}'`);
    else if (mode === 'quality') clauses.push(`q.event_date >= '${startDate}'`);
    else if (mode === 'forecast') clauses.push(`f.forecast_month >= '${startDate}'`);
  }

  const whereSql = clauses.length ? `AND ${clauses.join(' AND ')}` : '';
  return w.sqlTemplate.replace('{{WHERE}}', whereSql).trim();
}

// ============================================================
// Live Query Execution Engine
// ============================================================
async function runSqlQuery(sql) {
  const resp = await fetch('/api/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-data-mode': state.mode },
    body: JSON.stringify({ sql, mode: state.mode }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `查询失败 (${resp.status})`);
  return data;
}

async function fetchWidgetData(w) {
  const bodyEl = document.getElementById(`body-${w.id}`);
  const tsEl = document.getElementById(`ts-${w.id}`);
  if (bodyEl && !state.liveDataCache.has(w.id)) {
    bodyEl.innerHTML = `<div class="loading-state">实时查询 demo_pharma_sc_dw…</div>`;
  }
  if (tsEl) tsEl.textContent = '刷新中…';

  const sql = resolveContainerSql(w);
  try {
    const result = await runSqlQuery(sql);
    result.executedSql = sql;
    state.liveDataCache.set(w.id, result);
    if (tsEl) {
      const t = new Date(result.executedAt).toTimeString().slice(0, 8);
      tsEl.textContent = `实时 ${t} · ${result.durationMs}ms`;
    }
    renderWidgetVisual(w, result);
  } catch (err) {
    state.liveDataCache.set(w.id, { error: err.message, executedSql: sql });
    if (tsEl) tsEl.textContent = '查询异常';
    if (bodyEl) {
      bodyEl.innerHTML = `<div class="error-state">实时查询失败：${escapeHtml(err.message)}</div>`;
    }
  }
}

async function refreshAllWidgets() {
  await Promise.all(state.widgets.map((w) => fetchWidgetData(w)));
}

// ============================================================
// Dashboard Grid Rendering
// ============================================================
const gridCanvas = document.getElementById('gridCanvas');

function disposeWidgetChart(id) {
  const obs = state.chartObservers.get(id);
  if (obs) {
    try { obs.disconnect(); } catch { /* ignore */ }
    state.chartObservers.delete(id);
  }
  const inst = state.chartInstances.get(id);
  if (inst) {
    try { inst.dispose(); } catch { /* ignore */ }
    state.chartInstances.delete(id);
  }
}

function renderDashboardShell(newlyPinnedId = null) {
  state.chartObservers.forEach((obs) => { try { obs.disconnect(); } catch {} });
  state.chartObservers.clear();
  state.chartInstances.forEach((inst) => { try { inst.dispose(); } catch {} });
  state.chartInstances.clear();
  gridCanvas.innerHTML = '';
  document.getElementById('widgetCountLabel').textContent = `看板组件：${state.widgets.length}`;

  state.widgets.forEach((w) => {
    const el = document.createElement('section');
    const isKpi = w.viewType === 'kpi';
    const rowSpan = isKpi ? 1 : (w.rowSpan === 3 ? 3 : 2);
    w.rowSpan = rowSpan;
    const kindClass = w.viewType === 'table' ? 'has-table' : isKpi ? 'has-kpi' : 'has-chart';
    el.className = `widget col-${w.col} row-${rowSpan} ${kindClass} ${w.id === newlyPinnedId ? 'newly-pinned' : ''}`;
    el.dataset.id = w.id;
    el.draggable = false;

    const badge = w.source === 'ai'
      ? `<span class="badge-ontology badge-ai">AI 实时容器</span>`
      : `<span class="badge-ontology">本体认证</span>`;

    el.innerHTML = `
      <div class="widget-toolbar">
        <button class="ctrl-btn" data-action="refresh" title="立即刷新实时数据">↻</button>
        <button class="ctrl-btn" data-action="sql" title="查看 SQL 与血缘">&lt;/&gt;</button>
        <button class="ctrl-btn danger" data-action="delete" title="移除组件">✕</button>
      </div>
      <div class="widget-header">
        <div class="widget-title-row">
          <span class="drag-handle" title="按住拖拽调整卡片顺序">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/><circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></svg>
          </span>
          <div class="widget-title" title="${escapeHtml(w.title)}">${escapeHtml(w.title)}</div>
        </div>
        <div class="widget-meta-row">
          ${badge}
          <span class="widget-sub" title="${escapeHtml(w.sub || '')}">${escapeHtml(w.sub || '')}</span>
          <span class="live-ts tabular" id="ts-${w.id}">等待查询</span>
        </div>
      </div>
      <div class="widget-body" id="body-${w.id}">
        <div class="loading-state">实时查询 demo_pharma_sc_dw…</div>
      </div>
      <div class="resize-handle-e" title="左右拖动调整宽度（吸附网格锚点）"></div>
      ${isKpi ? '' : '<div class="resize-handle-s" title="上下拖动切换高度（标准 / 加高）"></div>'}
      <div class="resize-badge tabular" id="rbadge-${w.id}"></div>
    `;

    // Enable HTML5 drag ONLY in Edit Mode when grabbing the drag handle
    const dragHandle = el.querySelector('.drag-handle');
    dragHandle.addEventListener('mousedown', () => {
      if (!state.editMode) return;
      el.draggable = true;
    });
    dragHandle.addEventListener('mouseup', () => { el.draggable = false; });

    // Drag & drop reorder (locked outside Edit Mode)
    el.addEventListener('dragstart', (e) => {
      if (!state.editMode) { e.preventDefault(); return; }
      state.dragSrcId = w.id;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragend', () => {
      el.draggable = false;
      el.classList.remove('dragging');
      document.querySelectorAll('.widget.drag-over').forEach((n) => n.classList.remove('drag-over'));
    });
    el.addEventListener('dragover', (e) => {
      if (!state.editMode) return;
      e.preventDefault();
      if (state.dragSrcId && state.dragSrcId !== w.id) el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', (e) => {
      if (!state.editMode) return;
      e.preventDefault();
      el.classList.remove('drag-over');
      if (!state.dragSrcId || state.dragSrcId === w.id) return;
      const fromIdx = state.widgets.findIndex((x) => x.id === state.dragSrcId);
      const toIdx = state.widgets.findIndex((x) => x.id === w.id);
      if (fromIdx > -1 && toIdx > -1) {
        const [moved] = state.widgets.splice(fromIdx, 1);
        state.widgets.splice(toIdx, 0, moved);
        saveContainers();
        renderDashboardShell();
        rehydrateCachedOrFetch();
        showToast('已保存组件排序');
      }
    });

    // Right-edge drag to resize width (locked outside Edit Mode)
    const handleE = el.querySelector('.resize-handle-e');
    const rBadge = el.querySelector(`#rbadge-${w.id}`);
    handleE.addEventListener('mousedown', (e) => {
      if (!state.editMode) return;
      e.preventDefault();
      e.stopPropagation();
      const anchors = isKpi ? [3, 4, 6] : [4, 5, 6, 7, 8, 12];
      const gridRect = gridCanvas.getBoundingClientRect();
      const singleColW = gridRect.width / 12;
      const cardRect = el.getBoundingClientRect();
      let currentCol = w.col;

      el.classList.add('is-resizing', 'is-resizing-e');
      document.body.classList.add('resizing-widget-e');
      rBadge.textContent = `宽度：${currentCol} / 12 列`;

      const onMove = (ev) => {
        const rawCols = (ev.clientX - cardRect.left) / singleColW;
        let nearest = anchors[0];
        let minDiff = Math.abs(rawCols - nearest);
        for (const a of anchors) {
          const d = Math.abs(rawCols - a);
          if (d < minDiff) { minDiff = d; nearest = a; }
        }
        if (nearest !== currentCol) {
          el.classList.remove(`col-${currentCol}`);
          currentCol = nearest;
          w.col = currentCol;
          el.classList.add(`col-${currentCol}`);
          rBadge.textContent = `宽度：${currentCol} / 12 列`;
          scheduleChartsResize();
        }
      };

      const onUp = () => {
        el.classList.remove('is-resizing', 'is-resizing-e');
        document.body.classList.remove('resizing-widget-e');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        saveContainers();
        scheduleChartsResize();
        showToast(`「${w.title}」宽度已吸附为 ${w.col}/12 列`);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    // Bottom-edge drag to resize height (locked outside Edit Mode)
    const handleS = el.querySelector('.resize-handle-s');
    if (handleS) {
      handleS.addEventListener('mousedown', (e) => {
        if (!state.editMode) return;
        e.preventDefault();
        e.stopPropagation();
        const cardRect = el.getBoundingClientRect();
        let currentRow = w.rowSpan === 3 ? 3 : 2;

        el.classList.add('is-resizing', 'is-resizing-s');
        document.body.classList.add('resizing-widget-s');
        rBadge.textContent = currentRow === 3 ? '高度：加高' : '高度：标准';

        const onMove = (ev) => {
          const rawH = ev.clientY - cardRect.top;
          const nextRow = rawH >= 415 ? 3 : 2;
          if (nextRow !== currentRow) {
            el.classList.remove(`row-${currentRow}`);
            currentRow = nextRow;
            w.rowSpan = currentRow;
            el.classList.add(`row-${currentRow}`);
            rBadge.textContent = currentRow === 3 ? '高度：加高' : '高度：标准';
            scheduleChartsResize();
          }
        };

        const onUp = () => {
          el.classList.remove('is-resizing', 'is-resizing-s');
          document.body.classList.remove('resizing-widget-s');
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          saveContainers();
          scheduleChartsResize();
          showToast(`「${w.title}」高度已切换为${w.rowSpan === 3 ? '加高' : '标准'}`);
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    }

    // Toolbar actions
    el.querySelector('[data-action="refresh"]').addEventListener('click', () => {
      fetchWidgetData(w).then(() => showToast(`已刷新「${w.title}」最新数据`));
    });
    el.querySelector('[data-action="sql"]').addEventListener('click', () => openSqlModal(w));
    el.querySelector('[data-action="delete"]').addEventListener('click', () => {
      state.widgets = state.widgets.filter((x) => x.id !== w.id);
      state.liveDataCache.delete(w.id);
      saveContainers();
      renderDashboardShell();
      rehydrateCachedOrFetch();
      showToast(`已移除「${w.title}」`);
    });

    gridCanvas.appendChild(el);
  });
}

function rehydrateCachedOrFetch() {
  state.widgets.forEach((w) => {
    const cached = state.liveDataCache.get(w.id);
    if (cached && !cached.error) {
      const tsEl = document.getElementById(`ts-${w.id}`);
      if (tsEl && cached.executedAt) {
        tsEl.textContent = `实时 ${new Date(cached.executedAt).toTimeString().slice(0, 8)} · ${cached.durationMs}ms`;
      }
      renderWidgetVisual(w, cached);
    } else {
      fetchWidgetData(w);
    }
  });
}

// ============================================================
// Universal BI Visual Renderer (KPI / Charts / Data Table)
// ============================================================
function renderWidgetVisual(w, result) {
  const container = document.getElementById(`body-${w.id}`);
  if (!container) return;
  disposeWidgetChart(w.id);

  const { columns, rows } = result;
  if (!rows || rows.length === 0) {
    container.innerHTML = `<div class="loading-state">当前筛选条件下暂无匹配数据</div>`;
    return;
  }

  if (w.viewType === 'kpi') {
    renderKpiBody(w, container, columns, rows);
    return;
  }

  if (w.viewType === 'table') {
    renderTableBody(container, columns, rows);
    return;
  }

  container.innerHTML = `<div class="chart-box" id="chart-${w.id}"></div>`;
  const chartBox = document.getElementById(`chart-${w.id}`);
  const chart = echarts.init(chartBox);
  state.chartInstances.set(w.id, chart);
  chart.setOption(buildEChartOption(w.viewType, columns, rows, w));

  // Auto-resize ECharts whenever the card box changes size (initial layout settle, transitions, scrollbars, etc.)
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!chart.isDisposed()) chart.resize();
    });
    ro.observe(chartBox);
    state.chartObservers.set(w.id, ro);
  }
}

function renderKpiBody(w, container, columns, rows) {
  const row = rows[0];
  const numericCols = columns.filter((c) => typeof row[c] === 'number');
  const mainCol = numericCols[0] || columns[0];
  const subCol = numericCols[1] || columns[1];

  let rawVal = row[mainCol];
  let displayVal = '—';
  let numVal = typeof rawVal === 'number' ? rawVal : Number(rawVal);

  // If Auto Ontology certified KPI returns 0..1 ratio (like 0.864) and unit is '%', scale x100
  if (!Number.isNaN(numVal)) {
    if (w.unit === '%' && numVal > 0 && numVal <= 1.0 && !String(mainCol).includes('pct')) {
      numVal = Number((numVal * 100).toFixed(1));
    }
    if (w.unit === '万元') displayVal = `¥${numVal.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}万`;
    else if (w.unit === '%') displayVal = `${numVal.toFixed(1)}%`;
    else displayVal = numVal.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  } else if (rawVal !== null && rawVal !== undefined) {
    displayVal = String(rawVal);
  }

  let deltaHtml = '';
  if (typeof w.target === 'number' && !Number.isNaN(numVal)) {
    const ok = w.higherIsBetter ? numVal >= w.target : numVal <= w.target;
    const diff = Math.abs(numVal - w.target).toFixed(1);
    const cls = ok ? 'good' : (Math.abs(numVal - w.target) > w.target * 0.12 ? 'bad' : 'warn');
    const unitShort = w.unit === '万元' ? '万' : (w.unit || '');
    const lbl = ok
      ? `达标 (${w.higherIsBetter ? '≥' : '≤'}${w.target}${unitShort})`
      : `${w.higherIsBetter ? '低于目标' : '超阈值'} ${diff}${unitShort}`;
    deltaHtml = `<span class="kpi-delta ${cls}">${lbl}</span>`;
  } else {
    deltaHtml = `<span class="kpi-delta good">实时值</span>`;
  }

  const subText = subCol && row[subCol] !== undefined
    ? `${formatColName(subCol)}：${Number(row[subCol]).toLocaleString()}`
    : `字段：${mainCol}`;

  container.innerHTML = `
    <div class="kpi-value-row">
      <div class="kpi-value tabular">${displayVal}</div>
      ${deltaHtml}
    </div>
    <div class="kpi-footer tabular">
      <span>${escapeHtml(subText)}</span>
      <span>${w.target !== undefined ? `基准：${w.target}${w.unit || ''}` : 'demo_pharma_sc_dw'}</span>
    </div>
  `;
}

function renderTableBody(container, columns, rows) {
  const statusMap = {
    NEAR_EXPIRY: ['近效期积压', 'warning'],
    QUARANTINED: ['质量隔离', 'critical'],
    LOW_STOCK: ['低于安全库存', 'critical'],
    AVAILABLE: ['正常可用', 'healthy'],
    HEALTHY: ['健康', 'healthy'],
  };

  container.innerHTML = `
    <div class="bi-table-wrap">
      <table class="bi-table">
        <thead>
          <tr>
            ${columns.map((c) => {
              const isNum = typeof rows[0]?.[c] === 'number';
              return `<th class="${isNum ? 'num' : ''}">${escapeHtml(formatColName(c))}</th>`;
            }).join('')}
          </tr>
        </thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              ${columns.map((c) => {
                const v = r[c];
                if (typeof v === 'string' && statusMap[v]) {
                  const [lbl, cls] = statusMap[v];
                  return `<td><span class="status-pill ${cls}">${lbl}</span></td>`;
                }
                if (typeof v === 'number') {
                  return `<td class="num">${v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}</td>`;
                }
                return `<td>${escapeHtml(v ?? '—')}</td>`;
              }).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function inferAxes(columns, rows) {
  const sample = rows[0] || {};
  const numericCols = columns.filter((c) => typeof sample[c] === 'number');
  const labelCols = columns.filter((c) => typeof sample[c] !== 'number');

  const xKey = labelCols[0] || columns[0];
  const yKeys = numericCols.length > 0 ? numericCols.slice(0, 4) : columns.slice(1, 2);
  return { xKey, yKeys };
}

function buildEChartOption(viewType, columns, rows, meta = {}) {
  const t = getChartThemeTokens();
  const { xKey, yKeys } = inferAxes(columns, rows);
  const unit = meta.unit || '';

  const labels = rows.map((r) => String(r[xKey] ?? '—'));

  // Auto-scale 0..1 ratio columns if unit is '%' or column name looks like rate/ratio
  const getVal = (row, key) => {
    const v = Number(row[key] ?? 0);
    if (unit === '%' && v > 0 && v <= 1 && !/pct|percent/i.test(key)) {
      return Number((v * 100).toFixed(1));
    }
    return v;
  };

  if (viewType === 'donut') {
    const yKey = yKeys[0];
    return {
      tooltip: {
        trigger: 'item',
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        textStyle: { color: t.tooltipText, fontSize: 12 },
        formatter: `{b}: <b>{c}${unit}</b> ({d}%)`,
      },
      legend: { bottom: 0, textStyle: { fontSize: 11, color: t.muted } },
      series: [{
        type: 'pie',
        radius: ['46%', '72%'],
        center: ['50%', '43%'],
        itemStyle: { borderRadius: 4, borderColor: t.tooltipBg, borderWidth: 2 },
        label: { show: false },
        data: rows.map((r, i) => ({
          name: String(r[xKey] ?? '—'),
          value: getVal(r, yKey),
          itemStyle: { color: t.palette[i % t.palette.length] },
        })),
      }],
    };
  }

  if (viewType === 'hbar') {
    const yKey = yKeys[0];
    const vals = rows.map((r) => getVal(r, yKey));
    return {
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        textStyle: { color: t.tooltipText, fontSize: 12 },
        valueFormatter: (v) => `${v}${unit}`,
      },
      grid: { left: 152, right: 44, top: 12, bottom: 24 },
      xAxis: {
        type: 'value',
        axisLabel: { formatter: `{value}${unit}`, fontSize: 11, color: t.muted },
        splitLine: { lineStyle: { color: t.splitLine } },
      },
      yAxis: {
        type: 'category',
        data: labels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { fontSize: 11, color: t.text, width: 142, overflow: 'truncate' },
      },
      series: [{
        name: formatColName(yKey),
        type: 'bar',
        barMaxWidth: 18,
        data: vals.map((v, i) => ({
          value: v,
          itemStyle: {
            color: (unit === '%' && v < 85) ? '#DC2626' : (unit === '%' && v < 95 ? '#D97706' : t.palette[0]),
            borderRadius: [0, 4, 4, 0],
          },
        })),
        label: { show: true, position: 'right', formatter: `{c}${unit}`, fontSize: 11, color: t.text },
      }],
    };
  }

  // Ensure Y-axis always includes targetLine with ~10% headroom above it (e.g. 92% -> 100%)
  const yAxisMax = meta.targetLine !== undefined
    ? (value) => {
        const peak = Math.max(value.max ?? 0, meta.targetLine);
        if (unit === '%' && peak <= 100) {
          return Math.min(100, Math.ceil((peak * 1.1) / 5) * 5);
        }
        return Math.ceil(peak * 1.12);
      }
    : undefined;

  if (viewType === 'line') {
    return {
      tooltip: {
        trigger: 'axis',
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        textStyle: { color: t.tooltipText, fontSize: 12 },
        valueFormatter: (v) => `${v}${unit}`,
      },
      legend: yKeys.length > 1 ? { top: 0, right: 0, textStyle: { fontSize: 11, color: t.muted } } : undefined,
      grid: { left: 46, right: 16, top: yKeys.length > 1 ? 30 : 22, bottom: 26 },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: t.axisLine } },
        axisLabel: { fontSize: 11, color: t.muted },
      },
      yAxis: {
        type: 'value',
        max: yAxisMax,
        axisLabel: { formatter: `{value}${unit}`, fontSize: 11, color: t.muted },
        splitLine: { lineStyle: { color: t.splitLine } },
      },
      series: yKeys.map((yk, idx) => ({
        name: formatColName(yk),
        type: 'line',
        smooth: true,
        data: rows.map((r) => getVal(r, yk)),
        itemStyle: { color: t.palette[idx % t.palette.length] },
        lineStyle: { width: 2.2, color: t.palette[idx % t.palette.length] },
        areaStyle: idx === 0 ? { color: t.palette[idx % t.palette.length] + '22' } : undefined,
        markLine: idx === 0 && meta.targetLine !== undefined ? {
          silent: true,
          symbol: 'none',
          lineStyle: { color: '#DC2626', type: 'dashed', width: 1.4 },
          label: { formatter: `阈值 ${meta.targetLine}${unit}`, color: '#DC2626', fontSize: 10.5, position: 'insideEndTop' },
          data: [{ yAxis: meta.targetLine }],
        } : undefined,
      })),
    };
  }

  // Vertical Bar / Grouped Bar
  return {
    tooltip: {
      trigger: 'axis',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontSize: 12 },
      valueFormatter: (v) => `${v}${unit}`,
    },
    legend: yKeys.length > 1 ? { top: 0, right: 0, textStyle: { fontSize: 11, color: t.muted } } : undefined,
    grid: { left: 46, right: 16, top: yKeys.length > 1 ? 32 : 20, bottom: 32 },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisLabel: { fontSize: 11, color: t.text, interval: 0, rotate: labels.length > 6 ? 22 : 0 },
    },
    yAxis: {
      type: 'value',
      max: yAxisMax,
      axisLabel: { formatter: `{value}${unit}`, fontSize: 11, color: t.muted },
      splitLine: { lineStyle: { color: t.splitLine } },
    },
    series: yKeys.map((yk, idx) => ({
      name: formatColName(yk),
      type: 'bar',
      barMaxWidth: 28,
      itemStyle: { color: t.palette[idx % t.palette.length], borderRadius: [4, 4, 0, 0] },
      data: rows.map((r) => getVal(r, yk)),
      markLine: idx === 0 && meta.targetLine !== undefined ? {
        silent: true,
        symbol: 'none',
        lineStyle: { color: '#DC2626', type: 'dashed', width: 1.4 },
        label: { formatter: `目标 ${meta.targetLine}${unit}`, color: '#DC2626', fontSize: 10.5, position: 'insideEndTop' },
        data: [{ yAxis: meta.targetLine }],
      } : undefined,
    })),
  };
}

// ============================================================
// Real Auto Ontology AI Chat (SSE Stream -> Pin Live Container)
// ============================================================
const chatBody = document.getElementById('chatBody');
const chatInput = document.getElementById('chatInput');

function renderQuickPrompts() {
  const el = document.getElementById('quickPrompts');
  el.innerHTML = COMPLEX_PROMPTS.map((p, i) => `
    <button class="quick-chip" data-idx="${i}">
      <span class="quick-chip-tag">${escapeHtml(p.tag)}</span>
      <span class="quick-chip-text">${escapeHtml(p.q)}</span>
    </button>
  `).join('');

  el.querySelectorAll('.quick-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = COMPLEX_PROMPTS[Number(btn.dataset.idx)];
      sendChat(item.q, item.tag);
    });
  });
}

function inferBestViewType(columns, rows, aoChartSpec) {
  if (aoChartSpec?.type) {
    const m = { kpi: 'kpi', hbar: 'hbar', bar: 'bar', line: 'line', area: 'line', pie: 'donut', donut: 'donut', table: 'table' };
    if (m[aoChartSpec.type]) return m[aoChartSpec.type];
  }
  if (!rows || rows.length === 0) return 'table';
  if (rows.length === 1 && columns.length <= 3) return 'kpi';
  const { xKey, yKeys } = inferAxes(columns, rows);
  if (yKeys.length === 0 || columns.length > 5) return 'table';
  if (/month|date|week|year|月|日/i.test(xKey)) return 'line';
  if (rows.length <= 5 && yKeys.length === 1 && /loss|ratio|share|占比|结构/i.test(yKeys[0])) return 'donut';
  if (rows.length >= 4 && rows.length <= 10 && yKeys.length === 1) return 'hbar';
  return 'bar';
}

function parseAoChartSpecs(chartsContent) {
  if (!chartsContent) return [];
  const specs = [];
  const re = /```chart\s*([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(chartsContent)) !== null) {
    try { specs.push(JSON.parse(match[1].trim())); } catch { /* ignore */ }
  }
  return specs;
}

async function sendChat(questionText, suggestedTitle = null) {
  const q = (questionText || chatInput.value).trim();
  if (!q || state.streaming) return;
  chatInput.value = '';
  // Collapse templates when conversation starts so chart replies have full vertical room
  const qpEl = document.getElementById('quickPrompts');
  const qpBtn = document.getElementById('btnTogglePrompts');
  if (qpEl && !qpEl.classList.contains('collapsed')) {
    qpEl.classList.add('collapsed');
    if (qpBtn) qpBtn.textContent = '展开模板';
  }
  state.streaming = true;
  document.getElementById('btnSendChat').disabled = true;

  // User bubble
  const uMsg = document.createElement('div');
  uMsg.className = 'msg';
  uMsg.innerHTML = `<div class="msg-user">${escapeHtml(q)}</div>`;
  chatBody.appendChild(uMsg);

  // Assistant live bubble
  const aiMsg = document.createElement('div');
  aiMsg.className = 'msg';
  const msgId = 'ai-' + Date.now();
  aiMsg.innerHTML = `
    <div class="msg-ai" id="${msgId}">
      <div class="ai-steps" id="steps-${msgId}">
        <span class="step-chip">正在连接 Auto Ontology…</span>
      </div>
      <div class="ai-summary" id="sum-${msgId}" style="color:var(--ink-muted);">语义本体推理与 Text-to-SQL 执行中…</div>
      <div id="preview-slot-${msgId}"></div>
      <div id="sql-slot-${msgId}"></div>
    </div>
  `;
  chatBody.appendChild(aiMsg);
  chatBody.scrollTop = chatBody.scrollHeight;

  let generatedSql = null;
  let answerText = '';
  let aoChartSpecs = [];
  const completedSteps = new Set();

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-data-mode': state.mode },
      body: JSON.stringify({ question: q, conversationId: state.conversationId, mode: state.mode }),
    });

    if (!resp.ok || !resp.body) {
      throw new Error(`对话服务返回 ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;

        let ev;
        try { ev = JSON.parse(payloadStr); } catch { continue; }

        if (ev.type === 'meta' && ev.conversationId) {
          state.conversationId = ev.conversationId;
        } else if (ev.type === 'step') {
          if (ev.label) completedSteps.add(ev.label);
          const stepsEl = document.getElementById(`steps-${msgId}`);
          if (stepsEl) {
            stepsEl.innerHTML = [...completedSteps].slice(-4).map((lbl) =>
              `<span class="step-chip"><span class="ok">✓</span> ${escapeHtml(lbl)}</span>`
            ).join('');
          }
        } else if (ev.type === 'sql' && ev.sql) {
          generatedSql = ev.sql;
        } else if (ev.type === 'result' && ev.answer) {
          answerText = ev.answer.response || '';
          if (ev.answer.sql_code) generatedSql = ev.answer.sql_code;
          const sumEl = document.getElementById(`sum-${msgId}`);
          if (sumEl) {
            sumEl.style.color = '';
            // Keep chat summary crisp (max 280 chars preview if long)
            const concise = answerText.length > 320 ? answerText.slice(0, 320) + '…' : answerText;
            sumEl.textContent = concise;
          }
        } else if (ev.type === 'charts' && ev.content) {
          aoChartSpecs = parseAoChartSpecs(ev.content);
        } else if (ev.type === 'error') {
          throw new Error(ev.message || 'Auto Ontology 执行失败');
        }
        chatBody.scrollTop = chatBody.scrollHeight;
      }
    }

    // If Auto Ontology produced SQL, execute it via /api/query to render an interactive BI Preview Card!
    if (generatedSql) {
      const sqlSlot = document.getElementById(`sql-slot-${msgId}`);
      if (sqlSlot) {
        sqlSlot.innerHTML = `
          <div class="sql-toggle" id="sqltog-${msgId}">▸ 查看 Auto Ontology 生成的实时 SQL</div>
          <pre class="sql-code" id="sqlcode-${msgId}">${escapeHtml(generatedSql)}</pre>
        `;
        document.getElementById(`sqltog-${msgId}`).addEventListener('click', () => {
          document.getElementById(`sqlcode-${msgId}`).classList.toggle('open');
        });
      }

      try {
        const liveRes = await runSqlQuery(generatedSql);
        if (liveRes.rows && liveRes.rows.length > 0) {
          const aoSpec = aoChartSpecs[0] || null;
          const title = aoSpec?.title || suggestedTitle || (q.length > 22 ? q.slice(0, 22) + '…' : q);
          let activeView = inferBestViewType(liveRes.columns, liveRes.rows, aoSpec);

          const previewSlot = document.getElementById(`preview-slot-${msgId}`);
          const chartDomId = `prev-chart-${msgId}`;
          previewSlot.innerHTML = `
            <div class="ai-preview-card">
              <div class="ai-preview-head">
                <span class="ai-preview-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
                <div class="chart-type-pills" id="pills-${msgId}">
                  <button class="type-pill ${activeView === 'bar' ? 'active' : ''}" data-t="bar">柱状</button>
                  <button class="type-pill ${activeView === 'hbar' ? 'active' : ''}" data-t="hbar">条形</button>
                  <button class="type-pill ${activeView === 'line' ? 'active' : ''}" data-t="line">折线</button>
                  <button class="type-pill ${activeView === 'donut' ? 'active' : ''}" data-t="donut">环形</button>
                  <button class="type-pill ${activeView === 'table' ? 'active' : ''}" data-t="table">表格</button>
                </div>
              </div>
              <div class="ai-preview-chart" id="${chartDomId}"></div>
              <div class="ai-preview-actions">
                <span style="font-size:11px;color:var(--ink-muted);">实时容器 · ${liveRes.rowCount} 行 · ${liveRes.durationMs}ms</span>
                <button class="btn btn-sm btn-primary" id="pin-${msgId}">📌 添加到看板</button>
              </div>
            </div>
          `;

          const renderPreview = (vType) => {
            const old = state.previewInstances.get(msgId);
            if (old) { try { old.dispose(); } catch {} state.previewInstances.delete(msgId); }
            const box = document.getElementById(chartDomId);
            if (!box) return;
            if (vType === 'table') {
              renderTableBody(box, liveRes.columns, liveRes.rows.slice(0, 8));
            } else {
              box.innerHTML = '';
              const ch = echarts.init(box);
              state.previewInstances.set(msgId, ch);
              ch.setOption(buildEChartOption(vType, liveRes.columns, liveRes.rows));
            }
          };

          renderPreview(activeView);

          document.querySelectorAll(`#pills-${msgId} .type-pill`).forEach((btn) => {
            btn.addEventListener('click', () => {
              document.querySelectorAll(`#pills-${msgId} .type-pill`).forEach((b) => b.classList.remove('active'));
              btn.classList.add('active');
              activeView = btn.dataset.t;
              renderPreview(activeView);
            });
          });

          // Pin as a PURE LIVE CONTAINER (stores SQL + visual spec ONLY, re-queries Postgres live!)
          const pinBtn = document.getElementById(`pin-${msgId}`);
          pinBtn.addEventListener('click', () => {
            const newId = 'w-ai-' + Date.now();
            const newContainer = {
              id: newId,
              title,
              sub: '来自 Auto Ontology 对话 · 实时 SQL 容器',
              source: 'ai',
              col: activeView === 'donut' ? 4 : activeView === 'kpi' ? 3 : 6,
              viewType: activeView,
              filterMode: 'none',
              sql: generatedSql,
              desc: `由 Auto Ontology 根据问题「${q}」生成的实时查询容器，每次刷新均实时拉取数据库最新数据。`,
            };
            state.widgets.push(newContainer);
            upsertAiLibraryItem(newContainer);
            saveContainers();
            renderDashboardShell(newId);
            rehydrateCachedOrFetch();
            pinBtn.textContent = '✓ 已固定为实时容器';
            pinBtn.disabled = true;
            pinBtn.classList.remove('btn-primary');
            showToast(`已将「${title}」添加为实时看板容器`);
            const scroller = document.getElementById('canvasScroll');
            setTimeout(() => scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }), 100);
          });
        }
      } catch (qErr) {
        console.warn('Preview SQL execution failed:', qErr);
      }
    }
  } catch (err) {
    const sumEl = document.getElementById(`sum-${msgId}`);
    if (sumEl) {
      sumEl.innerHTML = `<div class="error-state">${escapeHtml(err.message)}</div>`;
    }
  } finally {
    state.streaming = false;
    document.getElementById('btnSendChat').disabled = false;
    chatBody.scrollTop = chatBody.scrollHeight;
  }
}

// ============================================================
// Catalog Modal (Presets + Live Auto Ontology KPIs & Analyses)
// ============================================================
async function loadAoCatalog() {
  try {
    const r = await fetch(`/api/ontology/catalog?mode=${encodeURIComponent(state.mode)}`);
    if (r.ok) state.aoCatalog = await r.json();
  } catch { /* ignore */ }
}

function renderCatalogModal() {
  const grid = document.getElementById('catalogGrid');
  let items = [];

  if (state.activeCatalogTab === 'presets') {
    items = PRESET_CATALOG.map((c) => ({ ...c, badge: c.meta }));
  } else if (state.activeCatalogTab === 'analyses') {
    items = (state.aoCatalog.customAnalyses || []).map((a) => ({
      title: a.name,
      sub: 'Auto Ontology 已保存分析',
      viewType: 'table',
      col: 6,
      source: 'certified',
      sql: a.sql,
      desc: a.description || '来自 Auto Ontology Custom Analyses 的实时 SQL 容器。',
      badge: '数据表 · Custom Analysis',
    }));
  } else if (state.activeCatalogTab === 'ai') {
    const viewLabels = { bar: '柱状图', hbar: '条形图', line: '折线图', donut: '环形图', table: '数据表', kpi: 'KPI 卡片' };
    items = state.aiLibrary.map((a) => ({
      ...a,
      deletable: true,
      badge: `${viewLabels[a.viewType] || a.viewType} · AI 实时容器`,
    }));
  } else {
    items = (state.aoCatalog.sqlAttributes || []).map((k) => ({
      title: k.name,
      sub: k.term_name ? `Term: ${k.term_name}` : '已认证 SQL KPI',
      viewType: 'kpi',
      col: 3,
      unit: /rate|ratio|wape|bias/i.test(k.name) ? '%' : '',
      source: 'certified',
      sql: k.expression,
      desc: k.description || '来自 Auto Ontology 已认证 SQL Attribute。',
      badge: k.certified ? 'KPI 卡片 · 已认证' : 'KPI 卡片',
    }));
  }

  if (items.length === 0) {
    const emptyMsg = state.activeCatalogTab === 'ai'
      ? '暂无已保存的 AI 对话组件。在右侧 AI 语义助手提问并点击「添加到看板」后，组件会自动归档到这里。'
      : '暂无可添加条目';
    grid.innerHTML = `<div class="loading-state" style="grid-column:span 2;text-align:center;padding:24px 12px;">${emptyMsg}</div>`;
    return;
  }

  grid.innerHTML = items.map((c, idx) => `
    <div class="catalog-card" data-idx="${idx}">
      <div class="catalog-card-head">
        <div class="catalog-card-title">${escapeHtml(c.title)}</div>
        ${c.deletable ? `<button class="catalog-card-del" data-del-id="${escapeHtml(c.libId)}" title="从 AI 组件库中删除">✕</button>` : ''}
      </div>
      <div class="catalog-card-desc">${escapeHtml((c.desc || '').slice(0, 90))}</div>
      <div class="catalog-card-meta">${escapeHtml(c.badge)}</div>
    </div>
  `).join('');

  grid.querySelectorAll('.catalog-card-del').forEach((delBtn) => {
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const libId = delBtn.dataset.delId;
      const target = state.aiLibrary.find((x) => x.libId === libId);
      if (!target) return;
      state.pendingDeleteAiId = libId;
      document.getElementById('confirmModalText').textContent =
        `确认从「AI 对话组件」库中永久删除「${target.title}」吗？删除后将无法再从此处重新添加（当前已在看板上展示的副本不受影响）。`;
      document.getElementById('confirmModal').classList.add('open');
    });
  });

  grid.querySelectorAll('.catalog-card').forEach((card) => {
    card.addEventListener('click', () => {
      const item = items[Number(card.dataset.idx)];
      const newId = (item.source === 'ai' ? 'w-ai-' : 'w-cat-') + Date.now();
      state.widgets.push({
        id: newId,
        title: item.title,
        sub: item.sub,
        source: item.source || 'certified',
        col: item.col,
        viewType: item.viewType,
        filterMode: 'none',
        unit: item.unit || '',
        sql: item.sql,
        desc: item.desc,
      });
      saveContainers();
      document.getElementById('addModal').classList.remove('open');
      renderDashboardShell(newId);
      rehydrateCachedOrFetch();
      showToast(`已添加实时容器「${item.title}」`);
      const scroller = document.getElementById('canvasScroll');
      setTimeout(() => scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }), 100);
    });
  });
}

// ============================================================
// Health Check, Modals & Helpers
// ============================================================
function syncModeButtons() {
  document.querySelectorAll('#modeSwitch .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
  });
  const engineLbl = document.getElementById('welcomeEngineLabel');
  if (engineLbl) {
    engineLbl.textContent = state.mode === 'standalone'
      ? '本地 SQLite · 编译态本体'
      : '实时连接 Auto Ontology';
  }
}

async function switchMode(nextMode, silent = false) {
  state.mode = nextMode;
  localStorage.setItem(MODE_KEY, nextMode);
  syncModeButtons();
  try {
    await fetch('/api/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: nextMode }),
    });
  } catch { /* ignore */ }
  state.conversationId = null;
  await checkHealth();
  await loadAoCatalog();
  await refreshAllWidgets();
  if (!silent) {
    showToast(nextMode === 'standalone'
      ? '已切换为「独立 SQLite 模式」（零 Docker 依赖，实时查询本地库）'
      : '已切换为「Auto Ontology 模式」（直连 Postgres 与完整本体引擎）');
  }
}

async function checkHealth() {
  const pill = document.getElementById('connPill');
  const txt = document.getElementById('connText');
  try {
    const r = await fetch(`/api/health?mode=${encodeURIComponent(state.mode)}`);
    const data = await r.json();
    if (data.autoFallback && state.mode !== 'standalone') {
      state.mode = 'standalone';
      localStorage.setItem(MODE_KEY, 'standalone');
      syncModeButtons();
    }
    if (state.mode === 'standalone') {
      if (data.standalone?.ready) {
        pill.classList.remove('offline');
        txt.textContent = `SQLite · ${data.standalone.termsCount} Terms 就绪`;
      } else {
        pill.classList.add('offline');
        txt.textContent = 'SQLite 未就绪';
      }
    } else if (data.postgres?.connected && data.autoOntology?.connected) {
      pill.classList.remove('offline');
      txt.textContent = `${data.targetDb} · 实时直连`;
    } else if (data.postgres?.connected) {
      pill.classList.remove('offline');
      txt.textContent = `${data.targetDb} · 仅数仓在线`;
    } else {
      pill.classList.add('offline');
      txt.textContent = 'Auto Ontology 离线';
    }
  } catch {
    pill.classList.add('offline');
    txt.textContent = '服务未连接';
  }
}

function openSqlModal(w) {
  const cached = state.liveDataCache.get(w.id);
  const sql = cached?.executedSql || resolveContainerSql(w);
  document.getElementById('sqlModalTitle').textContent = `${w.title} · 实时容器血缘`;
  document.getElementById('sqlModalMeta').innerHTML = `
    <span class="step-chip">来源：${w.source === 'ai' ? 'Auto Ontology AI 对话' : '已认证语义指标'}</span>
    <span class="step-chip">视图类型：${w.viewType}</span>
    ${cached?.durationMs ? `<span class="step-chip">最近耗时：${cached.durationMs}ms</span>` : ''}
    ${cached?.rowCount !== undefined ? `<span class="step-chip">返回行数：${cached.rowCount}</span>` : ''}
  `;
  document.getElementById('sqlModalDesc').textContent = w.desc || '该组件仅存储 SQL 与可视化配置，每次加载均实时查询数据库。';
  document.getElementById('sqlModalCode').textContent = sql;
  document.getElementById('sqlModal').classList.add('open');
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatColName(col) {
  const map = {
    total_orders: '有效订单数',
    total_shipments: '2-8°C 发运车次',
    risk_lots: '风险批次数',
    event_count: '质量事件数',
    compliance_pct: '温控合规率',
    forecast_bias_pct: '预测偏差率',
    supplier_otif_pct: '供应商 OTIF',
    excursion_pct: '超温异常率',
    stockout_pct: '缺货率',
    loss_wan: '财务损失(万)',
  };
  return map[col] || col;
}

// ============================================================
// Event Bindings & Boot
// ============================================================
document.getElementById('btnThemeToggle').addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

document.getElementById('btnRefreshAll').addEventListener('click', async () => {
  await refreshAllWidgets();
  showToast('已实时刷新全部看板组件数据');
});

document.getElementById('btnResetLayout').addEventListener('click', () => {
  localStorage.removeItem(STORAGE_KEY);
  state.widgets = DEFAULT_CONTAINERS.map((w) => ({ ...w }));
  state.liveDataCache.clear();
  renderDashboardShell();
  refreshAllWidgets();
  showToast('已恢复默认看板布局并重新拉取实时数据');
});

document.getElementById('filterRegion').addEventListener('change', (e) => {
  state.region = e.target.value;
  refreshAllWidgets();
});

document.getElementById('filterPeriod').addEventListener('change', (e) => {
  state.period = e.target.value;
  refreshAllWidgets();
});

document.querySelectorAll('#filterVbp .segment-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#filterVbp .segment-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.vbp = btn.dataset.val;
    refreshAllWidgets();
  });
});

const toggleEdit = () => {
  state.editMode = !state.editMode;
  document.body.classList.toggle('edit-mode', state.editMode);
  document.getElementById('btnEditMode').classList.toggle('btn-active', state.editMode);
};
document.getElementById('btnEditMode').addEventListener('click', toggleEdit);
document.getElementById('btnDoneEdit').addEventListener('click', toggleEdit);

const drawer = document.getElementById('copilotDrawer');
const resizer = document.getElementById('copilotResizer');

function applyCopilotWidth(widthPx, persist = false) {
  const maxW = Math.min(820, Math.floor(window.innerWidth * 0.65));
  const clamped = Math.max(320, Math.min(maxW, Math.round(widthPx)));
  document.documentElement.style.setProperty('--copilot-w', `${clamped}px`);
  if (persist) localStorage.setItem(COPILOT_W_KEY, String(clamped));
}

// Restore saved width on load WITHOUT triggering a 200ms width transition
const savedW = Number(localStorage.getItem(COPILOT_W_KEY));
if (savedW >= 320) {
  drawer.style.transition = 'none';
  applyCopilotWidth(savedW, false);
  drawer.offsetHeight; // force reflow
  drawer.style.transition = '';
}

let resizeRaf = null;
function scheduleChartsResize() {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = null;
    state.chartInstances.forEach((c) => c.resize());
    state.previewInstances.forEach((c) => c.resize());
  });
}

resizer.addEventListener('mousedown', (e) => {
  if (drawer.classList.contains('collapsed')) return;
  e.preventDefault();
  document.body.classList.add('resizing-copilot');

  const onMove = (ev) => {
    const newWidth = window.innerWidth - ev.clientX;
    applyCopilotWidth(newWidth, false);
    scheduleChartsResize();
  };

  const onUp = (ev) => {
    document.body.classList.remove('resizing-copilot');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    const finalW = window.innerWidth - ev.clientX;
    applyCopilotWidth(finalW, true);
    scheduleChartsResize();
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
});

resizer.addEventListener('dblclick', () => {
  applyCopilotWidth(DEFAULT_COPILOT_W, true);
  scheduleChartsResize();
  showToast('已恢复 AI 助手默认宽度');
});

const toggleCopilot = () => {
  const collapsed = drawer.classList.toggle('collapsed');
  resizer.classList.toggle('hidden', collapsed);
  setTimeout(() => {
    state.chartInstances.forEach((c) => c.resize());
    state.previewInstances.forEach((c) => c.resize());
  }, 230);
};
document.getElementById('btnToggleCopilot').addEventListener('click', toggleCopilot);
document.getElementById('btnCloseCopilot').addEventListener('click', toggleCopilot);

document.getElementById('btnNewChat').addEventListener('click', () => {
  state.conversationId = null;
  const qpEl = document.getElementById('quickPrompts');
  const qpBtn = document.getElementById('btnTogglePrompts');
  if (qpEl) qpEl.classList.remove('collapsed');
  if (qpBtn) qpBtn.textContent = '收起';
  const engineText = state.mode === 'standalone' ? '本地 SQLite · 编译态本体' : '实时连接 Auto Ontology';
  chatBody.innerHTML = `
    <div class="msg" id="welcomeMsg">
      <div class="msg-ai">
        <div class="ai-steps">
          <span class="step-chip"><span class="ok">✓</span> <span id="welcomeEngineLabel">${engineText}</span></span>
          <span class="step-chip"><span class="ok">✓</span> 语义本体 Text-to-SQL</span>
        </div>
        <div class="ai-summary" style="white-space:normal;margin-bottom:0;">提问生成 BI 图表，点击「添加到看板」即以实时查询容器展示。</div>
      </div>
    </div>
  `;
});

document.getElementById('btnTogglePrompts').addEventListener('click', (e) => {
  const el = document.getElementById('quickPrompts');
  el.classList.toggle('collapsed');
  e.target.textContent = el.classList.contains('collapsed') ? '展开模板' : '收起';
});

document.getElementById('btnAddWidget').addEventListener('click', async () => {
  document.getElementById('addModal').classList.add('open');
  if (state.aoCatalog.sqlAttributes.length === 0) await loadAoCatalog();
  renderCatalogModal();
});
document.getElementById('btnCloseAddModal').addEventListener('click', () => document.getElementById('addModal').classList.remove('open'));
document.getElementById('btnCloseSqlModal').addEventListener('click', () => document.getElementById('sqlModal').classList.remove('open'));

const closeConfirmModal = () => {
  state.pendingDeleteAiId = null;
  document.getElementById('confirmModal').classList.remove('open');
};
document.getElementById('btnCloseConfirmModal').addEventListener('click', closeConfirmModal);
document.getElementById('btnCancelDelete').addEventListener('click', closeConfirmModal);
document.getElementById('btnConfirmDelete').addEventListener('click', () => {
  if (!state.pendingDeleteAiId) return;
  const target = state.aiLibrary.find((x) => x.libId === state.pendingDeleteAiId);
  state.aiLibrary = state.aiLibrary.filter((x) => x.libId !== state.pendingDeleteAiId);
  saveAiLibrary();
  closeConfirmModal();
  renderCatalogModal();
  if (target) showToast(`已从 AI 组件库删除「${target.title}」`);
});

document.querySelectorAll('#catalogTabs .tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#catalogTabs .tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeCatalogTab = btn.dataset.tab;
    renderCatalogModal();
  });
});

document.getElementById('btnSendChat').addEventListener('click', () => sendChat());
chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

window.addEventListener('resize', () => {
  state.chartInstances.forEach((c) => c.resize());
  state.previewInstances.forEach((c) => c.resize());
});

document.querySelectorAll('#modeSwitch .mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.mode !== state.mode) switchMode(btn.dataset.mode);
  });
});

// Boot Sequence
state.aiLibrary = loadAiLibrary();
updateAiTabLabel();
applyTheme(state.theme);
syncModeButtons();
renderQuickPrompts();
renderDashboardShell();
checkHealth();
loadAoCatalog();
refreshAllWidgets();

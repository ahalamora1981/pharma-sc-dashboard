/**
 * Export Postgres `demo_pharma_sc_dw` + Compiled Semantic Ontology Pack
 * into standalone zero-dependency local artifacts:
 *   - data/pharma_sc.sqlite
 *   - ontology/pharma_ontology.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const ONTOLOGY_DIR = path.join(ROOT, 'ontology');
const SQLITE_PATH = path.join(DATA_DIR, 'pharma_sc.sqlite');
const ONTOLOGY_PATH = path.join(ONTOLOGY_DIR, 'pharma_ontology.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(ONTOLOGY_DIR, { recursive: true });

const TABLES = [
  { schema: 'mdm', table: 'drugs', term: 'Drug Master', desc: '药品主数据：包含通用名、商品名、治疗领域、药品分类（含 Biologics 生物制剂）、温控存储条件、国家集采标识（vbp_flag）、医保目录（nrdl_flag）、单价与成本。' },
  { schema: 'mdm', table: 'suppliers', term: 'Supplier', desc: '上游供应商主数据：包含原料药厂与 CMO 代工厂、GMP 认证状态、所在大区与标准交期。' },
  { schema: 'mdm', table: 'warehouses', term: 'Warehouse', desc: '医药仓网主数据：CDC/RDC 仓库编码、大区、是否具备冷链能力、GSP 认证有效性。' },
  { schema: 'mdm', table: 'customers', term: 'Customer', desc: '下游客户主数据：三甲医院（TIER3_HOSPITAL）、商业分销商、连锁药店、所在大区、信用等级及最低可接受剩余效期。' },
  { schema: 'scm', table: 'batches', term: 'Production Batch', desc: '药品生产批次：批号、生产日期、有效期、产量、QA 放行状态（RELEASED / QUARANTINED 等）与单位制造成本。' },
  { schema: 'scm', table: 'purchase_orders', term: 'Purchase Order', desc: '上游采购订单：供应商、药品、目标仓、下单日、承诺交期、实际到货日、订购与实收数量、采购状态与金额。' },
  { schema: 'scm', table: 'inventory_snapshots', term: 'Inventory Snapshot', desc: '仓网批次库存快照：在手量、已分配量、可用量、安全库存、库存状态（AVAILABLE / NEAR_EXPIRY / QUARANTINED）与库存货值。' },
  { schema: 'scm', table: 'demand_forecasts', term: 'Demand Forecast', desc: 'S&OP 月度需求预测：按月份、大区、药品记录预测销量（forecast_qty）与实际需求量（actual_demand_qty）。' },
  { schema: 'ops', table: 'sales_orders', term: 'Sales Order', desc: '医药销售履约订单：客户、发货仓、药品、批次、订购/发货/实收数量、订单状态（FULFILLED / PARTIAL_FULFILLED / BACKORDERED / CANCELLED）、是否准时（is_on_time）与足量（is_in_full）。' },
  { schema: 'ops', table: 'cold_chain_shipments', term: 'Cold Chain Shipment', desc: '冷链发运与温控记录：关联销售订单与发货仓、承运商、要求温区（如 2-8C）、最低/最高温、是否超温（temp_excursion_flag）、超温时长（分钟）与运费。' },
  { schema: 'ops', table: 'quality_events', term: 'Quality Event', desc: '医药质量与效期异常事件：超温报废、效期报损、退货与召回，记录受影响数量、直接财务损失（financial_loss）与根因。' },
];

const ENUM_SAMPLES = [
  ['mdm', 'drugs', 'drug_class'],
  ['mdm', 'drugs', 'therapeutic_area'],
  ['mdm', 'drugs', 'storage_cond'],
  ['mdm', 'suppliers', 'supplier_type'],
  ['mdm', 'suppliers', 'gmp_cert_status'],
  ['mdm', 'customers', 'cust_type'],
  ['mdm', 'customers', 'region'],
  ['scm', 'batches', 'qa_status'],
  ['scm', 'purchase_orders', 'po_status'],
  ['scm', 'inventory_snapshots', 'inv_status'],
  ['ops', 'sales_orders', 'order_status'],
  ['ops', 'cold_chain_shipments', 'required_temp_range'],
  ['ops', 'cold_chain_shipments', 'carrier_name'],
  ['ops', 'quality_events', 'event_type'],
];

function pgTypeToSqlite(dataType) {
  const t = String(dataType || '').toLowerCase();
  if (t.includes('int') || t === 'boolean') return 'INTEGER';
  if (t.includes('numeric') || t.includes('double') || t.includes('real') || t.includes('decimal')) return 'REAL';
  return 'TEXT';
}

function toSqliteVal(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 18) return Number(v);
  return v;
}

const pool = new pg.Pool({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'AutoOntologyPg2026x',
  database: 'demo_pharma_sc_dw',
});

async function main() {
  if (fs.existsSync(SQLITE_PATH)) fs.unlinkSync(SQLITE_PATH);
  const sqlite = new DatabaseSync(SQLITE_PATH);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');

  const ontologyTables = [];

  for (const item of TABLES) {
    const sqliteTable = `${item.schema}_${item.table}`;
    const colRes = await pool.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [item.schema, item.table]
    );

    const cols = colRes.rows;
    const ddlCols = cols.map((c) => `"${c.column_name}" ${pgTypeToSqlite(c.data_type)}`).join(', ');
    sqlite.exec(`CREATE TABLE "${sqliteTable}" (${ddlCols});`);

    const dataRes = await pool.query(`SELECT * FROM ${item.schema}.${item.table}`);
    const placeholders = cols.map(() => '?').join(', ');
    const insertStmt = sqlite.prepare(
      `INSERT INTO "${sqliteTable}" (${cols.map((c) => `"${c.column_name}"`).join(', ')}) VALUES (${placeholders})`
    );

    sqlite.exec('BEGIN');
    for (const row of dataRes.rows) {
      insertStmt.run(...cols.map((c) => toSqliteVal(row[c.column_name])));
    }
    sqlite.exec('COMMIT');

    ontologyTables.push({
      term: item.term,
      pgTable: `${item.schema}.${item.table}`,
      sqliteTable,
      description: item.desc,
      rowCount: dataRes.rows.length,
      columns: cols.map((c) => ({
        name: c.column_name,
        type: pgTypeToSqlite(c.data_type),
        pgType: c.data_type,
      })),
    });

    console.log(`[EXPORTED] ${item.schema}.${item.table} -> ${sqliteTable} (${dataRes.rows.length} rows)`);
  }

  // Sample distinct enum values for grounded LLM SQL generation
  const enums = {};
  for (const [schema, table, col] of ENUM_SAMPLES) {
    const r = await pool.query(`SELECT DISTINCT ${col} AS v FROM ${schema}.${table} WHERE ${col} IS NOT NULL ORDER BY 1 LIMIT 20`);
    enums[`${schema}_${table}.${col}`] = r.rows.map((x) => x.v);
  }

  const ontologyPack = {
    version: '1.0.0',
    compiledFrom: 'NVIDIA Auto Ontology · demo_pharma_sc_dw',
    exportedAt: new Date().toISOString(),
    dialect: 'sqlite',
    notes: [
      'SQLite 表名由 Postgres schema_table 展平而来（如 ops_sales_orders, mdm_drugs, scm_inventory_snapshots）。',
      '布尔字段在 SQLite 中存储为 1 (true) / 0 (false)，例如 d.vbp_flag = 1, o.is_on_time = 1, s.temp_excursion_flag = 1。',
      '日期字段为 ISO 字符串 YYYY-MM-DD，按月聚合请使用 strftime(\'%Y-%m\', date_col)，计算天数差请使用 julianday(d1) - julianday(d2)。',
      '计算比率时请使用 100.0 * ... 或 CAST(... AS REAL) 防止整数除法截断。',
    ],
    tables: ontologyTables,
    relationships: [
      'ops_sales_orders.customer_id = mdm_customers.customer_id',
      'ops_sales_orders.drug_id = mdm_drugs.drug_id',
      'ops_sales_orders.warehouse_id = mdm_warehouses.warehouse_id',
      'ops_sales_orders.batch_id = scm_batches.batch_id',
      'ops_cold_chain_shipments.order_id = ops_sales_orders.order_id',
      'ops_cold_chain_shipments.warehouse_id = mdm_warehouses.warehouse_id',
      'ops_quality_events.batch_id = scm_batches.batch_id',
      'ops_quality_events.drug_id = mdm_drugs.drug_id',
      'ops_quality_events.warehouse_id = mdm_warehouses.warehouse_id',
      'ops_quality_events.customer_id = mdm_customers.customer_id',
      'scm_batches.drug_id = mdm_drugs.drug_id',
      'scm_batches.supplier_id = mdm_suppliers.supplier_id',
      'scm_purchase_orders.supplier_id = mdm_suppliers.supplier_id',
      'scm_purchase_orders.drug_id = mdm_drugs.drug_id',
      'scm_purchase_orders.dest_warehouse_id = mdm_warehouses.warehouse_id',
      'scm_inventory_snapshots.warehouse_id = mdm_warehouses.warehouse_id',
      'scm_inventory_snapshots.drug_id = mdm_drugs.drug_id',
      'scm_inventory_snapshots.batch_id = scm_batches.batch_id',
      'scm_demand_forecasts.drug_id = mdm_drugs.drug_id',
    ],
    enums,
    certifiedKpis: [
      {
        name: 'Pharma Order OTIF Rate',
        term_name: 'Sales Order',
        certified: true,
        description: '医药订单准时足量交付率（%）。剔除 CANCELLED 取消订单后，同时满足 is_on_time=1 且 is_in_full=1 的订单占比。',
        expression: "SELECT ROUND(AVG(CASE WHEN is_on_time = 1 AND is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS otif_pct FROM ops_sales_orders WHERE order_status <> 'CANCELLED'",
      },
      {
        name: 'Pharma Order Quantity Fill Rate',
        term_name: 'Sales Order',
        certified: true,
        description: '医药订单数量满足率（%）。剔除 CANCELLED 订单后，实际交付数量占客户订购总数量的比例。',
        expression: "SELECT ROUND(100.0 * SUM(delivered_qty) / NULLIF(SUM(ordered_qty), 0), 1) AS fill_rate_pct FROM ops_sales_orders WHERE order_status <> 'CANCELLED'",
      },
      {
        name: 'Pharma Order Stockout and Backorder Rate',
        term_name: 'Sales Order',
        certified: true,
        description: '医药订单缺货/欠交率（%）。剔除 CANCELLED 订单后，状态为 BACKORDERED 或 PARTIAL_FULFILLED 的订单占比。',
        expression: "SELECT ROUND(AVG(CASE WHEN order_status IN ('BACKORDERED', 'PARTIAL_FULFILLED') THEN 100.0 ELSE 0.0 END), 1) AS stockout_pct FROM ops_sales_orders WHERE order_status <> 'CANCELLED'",
      },
      {
        name: 'Cold Chain 2-8C Compliance Rate',
        term_name: 'Cold Chain Shipment',
        certified: true,
        description: '2-8°C 冷链温控合规率（%）。统计 required_temp_range = \'2-8C\' 中未发生超温事件（temp_excursion_flag = 0）的比例。',
        expression: "SELECT ROUND(AVG(CASE WHEN temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS cold_compliance_pct FROM ops_cold_chain_shipments WHERE required_temp_range = '2-8C'",
      },
      {
        name: 'Near-Expiry Inventory Value',
        term_name: 'Inventory Snapshot',
        certified: true,
        description: '近效期风险库存总金额（万元）。统计 inv_status = \'NEAR_EXPIRY\' 的库存货值。',
        expression: "SELECT ROUND(SUM(CASE WHEN inv_status = 'NEAR_EXPIRY' THEN inventory_value ELSE 0 END) / 10000.0, 1) AS near_expiry_wan FROM scm_inventory_snapshots",
      },
      {
        name: 'Below Safety Stock Lot Count',
        term_name: 'Inventory Snapshot',
        certified: true,
        description: '低于安全库存警戒线的非隔离批次库存记录数。',
        expression: "SELECT COUNT(*) AS below_safety_lots FROM scm_inventory_snapshots WHERE available_qty < safety_stock_qty AND inv_status <> 'QUARANTINED'",
      },
      {
        name: 'Supplier On-Time In-Full Receipt Rate',
        term_name: 'Purchase Order',
        certified: true,
        description: '上游供应商准时足量到货率（Supplier OTIF，%）。剔除 IN_TRANSIT 与 CANCELLED 采购单后，actual_receipt_date <= promised_date 且 received_qty >= ordered_qty 的占比。',
        expression: "SELECT ROUND(AVG(CASE WHEN actual_receipt_date IS NOT NULL AND actual_receipt_date <= promised_date AND received_qty >= ordered_qty THEN 100.0 ELSE 0.0 END), 1) AS supplier_otif_pct FROM scm_purchase_orders WHERE po_status NOT IN ('IN_TRANSIT', 'CANCELLED')",
      },
      {
        name: 'Demand Forecast Bias Rate',
        term_name: 'Demand Forecast',
        certified: true,
        description: '需求预测偏差率（Forecast Bias，%）。SUM(forecast_qty - actual_demand_qty) / SUM(actual_demand_qty) * 100。',
        expression: 'SELECT ROUND(100.0 * SUM(forecast_qty - actual_demand_qty) / NULLIF(SUM(actual_demand_qty), 0), 1) AS forecast_bias_pct FROM scm_demand_forecasts',
      },
      {
        name: 'Total Quality Financial Loss',
        term_name: 'Quality Event',
        certified: true,
        description: '医药质量与效期异常总损失金额（万元）。',
        expression: 'SELECT ROUND(SUM(financial_loss) / 10000.0, 1) AS total_loss_wan FROM ops_quality_events',
      },
    ],
    customAnalyses: [
      {
        name: '集采与非集采药品分区域履约诊断（OTIF与满足率）',
        description: '按销售大区、集采属性和药品通用名统计有效订单数、数量满足率与 OTIF。',
        sql: `SELECT c.region AS "大区", CASE WHEN d.vbp_flag = 1 THEN '集采' ELSE '非集采' END AS "集采属性", d.generic_name AS "药品通用名",
       COUNT(*) AS "有效订单",
       ROUND(100.0 * SUM(o.delivered_qty) / NULLIF(SUM(o.ordered_qty), 0), 1) AS "满足率(%)",
       ROUND(AVG(CASE WHEN o.is_on_time = 1 AND o.is_in_full = 1 THEN 100.0 ELSE 0.0 END), 1) AS "OTIF(%)"
FROM ops_sales_orders o
JOIN mdm_customers c ON c.customer_id = o.customer_id
JOIN mdm_drugs d ON d.drug_id = o.drug_id
WHERE o.order_status <> 'CANCELLED'
GROUP BY c.region, d.vbp_flag, d.generic_name
ORDER BY "OTIF(%)" ASC LIMIT 20`,
      },
      {
        name: '2-8°C冷链承运商温控合规与超温时长看板',
        description: '按承运商和仓库统计 2-8°C 冷链发运次数、超温次数、合规率及平均超温时长。',
        sql: `SELECT s.carrier_name AS "承运商", w.wh_code AS "仓库", w.region AS "大区",
       COUNT(*) AS "冷链车次",
       SUM(CASE WHEN s.temp_excursion_flag = 1 THEN 1 ELSE 0 END) AS "超温次数",
       ROUND(AVG(CASE WHEN s.temp_excursion_flag = 0 THEN 100.0 ELSE 0.0 END), 1) AS "合规率(%)",
       ROUND(AVG(CASE WHEN s.temp_excursion_flag = 1 THEN s.excursion_duration_min END), 1) AS "平均超温(分)"
FROM ops_cold_chain_shipments s
JOIN mdm_warehouses w ON w.warehouse_id = s.warehouse_id
WHERE s.required_temp_range = '2-8C'
GROUP BY s.carrier_name, w.wh_code, w.region
ORDER BY "合规率(%)" ASC`,
      },
      {
        name: '仓网近效期积压与安全库存预警清单',
        description: '按仓库、药品与库存状态汇总可用量、安全库存与近效期/隔离货值。',
        sql: `SELECT w.wh_code AS "仓库", w.region AS "大区", d.generic_name AS "药品通用名", i.inv_status AS "状态",
       SUM(i.available_qty) AS "可用量", SUM(i.safety_stock_qty) AS "安全库存",
       ROUND(SUM(i.inventory_value) / 10000.0, 1) AS "货值(万)"
FROM scm_inventory_snapshots i
JOIN mdm_warehouses w ON w.warehouse_id = i.warehouse_id
JOIN mdm_drugs d ON d.drug_id = i.drug_id
GROUP BY w.wh_code, w.region, d.generic_name, i.inv_status
ORDER BY "货值(万)" DESC LIMIT 25`,
      },
    ],
  };

  fs.writeFileSync(ONTOLOGY_PATH, JSON.stringify(ontologyPack, null, 2), 'utf-8');
  sqlite.close();
  await pool.end();
  console.log(`\nDone! Exported:\n  SQLite:   ${SQLITE_PATH} (${(fs.statSync(SQLITE_PATH).size / 1024).toFixed(1)} KB)\n  Ontology: ${ONTOLOGY_PATH}`);
}

main().catch((err) => {
  console.error('Export failed:', err);
  process.exit(1);
});

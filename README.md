# RxPulse BI — 医药供应链智能决策驾驶舱

基于语义本体（Semantic Ontology）驱动的医药行业供应链 BI 工作台与 AI 分析助手。支持 **双运行模式一键切换**：

- **独立 SQLite 模式（默认）**：内置本地医药供应链数据库（`data/pharma_sc.sqlite`）与编译态语义本体包（`ontology/pharma_ontology.json`，11 Terms · 9 Certified KPIs），零 Docker 依赖，单机开箱即用。
- **Auto Ontology 模式**：直连本地 NVIDIA Auto Ontology 服务与 PostgreSQL `demo_pharma_sc_dw` 数仓，支持静默自动登录与实时 SSE 推理流代理。

## 核心特性

- **专业 BI 驾驶舱**：12 列响应式网格、全局联动筛选（大区 / 集采属性 / 统计周期）、浅色与深色主题一键切换、Apache ECharts 交互图表。
- **可控布局编辑**：默认锁定防误触；激活顶部「编辑布局」后，支持按住手柄拖拽排序、拖动卡片右边缘吸附调宽（`3/4/5/6/7/8/12` 列）、拖动图表/表格下边缘切换「标准 / 加高」两档高度。
- **纯实时数据容器**：看板组件及 AI 固定组件仅保存 SQL 与可视化规格，不缓存死数据，每次加载与刷新均实时查询底层数据库，并支持查看完整 SQL 血缘。
- **AI 语义助手 & 组件库归档**：右侧可拖拽调宽的 AI 助手内置 6 个复杂医药业务场景模板，支持自修复 Text-to-SQL 生成图表预览并一键「添加到看板」；已添加的 AI 组件自动归档至「添加组件 → AI 对话组件」标签页，支持随时重新加回或确认删除。

## 快速开始

### 环境要求
- Node.js `>= 22.5`（推荐 Node.js `24+`，内置 `node:sqlite`）

### 启动步骤

```bash
# 1. 安装依赖
npm install

# 2. 创建本地环境变量配置
cp .env.example .env
# 编辑 .env，填入你的 OpenAI 兼容大模型 LLM_API_KEY / LLM_ENDPOINT / LLM_MODEL

# 3. 启动服务（默认独立 SQLite 模式）
npm start
```

启动后在浏览器访问：**http://localhost:3080**

## 目录结构

```text
pharma-sc-dashboard/
├── server.mjs                        # Node.js 双模式 BFF 代理与自修复 Text-to-SQL 引擎
├── data/pharma_sc.sqlite             # 本地医药供应链演示数据库（11 张表）
├── ontology/pharma_ontology.json     # 编译态语义本体包（Terms / Join Graph / Certified KPIs）
├── public/                           # 前端 BI 工作台（index.html / styles.css / app.js）
├── scripts/export_standalone_pack.mjs# 从 Postgres 导出 SQLite 与本体包的脚本
├── .env.example                      # 环境变量配置模板
└── package.json
```

/** 共享字面量：抽取器、服务、MCP 工具必须用同一串（唯一真源） */

export const ELEMENT_STATES = ['draft', 'active', 'offline', 'missing', 'dead'] as const;
export type ElementState = (typeof ELEMENT_STATES)[number];

export const FIELD_STATES = ['empty', 'ai_draft', 'human_edit', 'ai_confirm', 'aligned', 'stale'] as const;
export type FieldState = (typeof FIELD_STATES)[number];

export const ORIGINS = ['extract', 'ai', 'human'] as const;
export type Origin = (typeof ORIGINS)[number];

export const AUTHOR_KINDS = ['human', 'agent'] as const;
export type AuthorKind = (typeof AUTHOR_KINDS)[number];

export const ATTENTION = ['watch', 'normal', 'muted', 'hidden'] as const;
export type Attention = (typeof ATTENTION)[number];

export const RELATION_KINDS = [
  'contains', 'imports', 'calls', 'implements', 'references',
  'invokes', 'provides', 'documents', 'configures', 'depends_on',
  'discusses', 'supersedes',
  // 事件注册：addEventListener/on<evt> 的回调是"被触发"，AST 上不是调用（2026-10-23 链模型 v3 加）
  'triggers',
  // 语义 kind（只允许 provenance=manual，代码推不出来；设计档 §11.5）
  'serves', 'injects', 'guards', 'stores',
  // 分组 kind（R19 包住式合并：父 --groups--> 子；与代码 contains 分开）
  'groups',
] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

export const PROVENANCE = ['auto', 'manual', 'import'] as const;
export type Provenance = (typeof PROVENANCE)[number];

export interface Evidence {
  kind: 'file' | 'eid' | 'url' | 'commit' | 'text';
  path?: string;
  lines?: string;
  hash?: string;
  eid?: number;
  url?: string;
  sha?: string;
  note?: string;
}

export interface ElementTypeDef {
  type: string;
  label: string;
  icon?: string;
  color?: string;
  fields?: Array<{ key: string; label: string; kind: 'text' | 'list' | 'json'; required?: boolean; ai_fillable?: boolean }>;
}

/** 内置类型（可在库里继续扩展；这里只给最小字段定义） */
export const BUILTIN_TYPES: ElementTypeDef[] = [
  { type: 'agent', label: '智能体', icon: 'sphere', color: '#7c9cff', fields: [{ key: 'model', label: '模型', kind: 'text' }] },
  { type: 'llm', label: '模型', icon: 'sphere', color: '#9d7bff', fields: [{ key: 'provider', label: '提供方', kind: 'text' }] },
  { type: 'mcp_server', label: 'MCP 服务', icon: 'cube', color: '#33b3a6', fields: [{ key: 'transport', label: '传输', kind: 'text' }] },
  { type: 'tool', label: '工具', icon: 'cube', color: '#2f9e6f', fields: [{ key: 'input_schema', label: '入参', kind: 'json' }] },
  { type: 'skill', label: '技能', icon: 'prism', color: '#d99a2b', fields: [{ key: 'trigger', label: '触发', kind: 'text' }] },
  { type: 'doc', label: '文档', icon: 'plate', color: '#8a8f98', fields: [{ key: 'path', label: '路径', kind: 'text' }] },
  { type: 'code_module', label: '代码模块', icon: 'cube', color: '#4a90d9', fields: [
    { key: 'interface', label: '接口', kind: 'json' },
    { key: 'internals', label: '内部逻辑', kind: 'json' },
    { key: 'deps', label: '依赖', kind: 'json' },
  ] },
  { type: 'code_symbol', label: '代码符号', icon: 'dot', color: '#4a90d9' },
  { type: 'api', label: '接口', icon: 'plug', color: '#d96a4a' },
  { type: 'db_table', label: '数据表', icon: 'cylinder', color: '#39a0a0' },
  { type: 'algorithm', label: '算法', icon: 'gear', color: '#c47f2a' },
  { type: 'variable', label: '配置/变量', icon: 'dot', color: '#a07fc4' },
  { type: 'view', label: '视角', icon: 'plate', color: '#6b7280' },
  { type: 'thread', label: '讨论串', icon: 'dot', color: '#6b7280' },
  { type: 'concept', label: '系统概念', icon: 'sphere', color: '#b07fd0', fields: [{ key: 'role', label: '在链中的角色', kind: 'text' }] },
  // 约束点（v5 P0）：代码里"不能破的东西"——顺序/上限/互斥/版本/幂等；由抽取器落 candidate，人确认后才上图
  // L1（tier=bugfix，2026-10-24）：真实 bug 修复→最高级事故约束；L2（tier=auto）：自动扫描的二级建议
  { type: 'constraint', label: '约束', icon: 'prism', color: '#c2543a', fields: [
    { key: 'kind', label: '类别', kind: 'text' },
    { key: 'statement', label: '约束原文', kind: 'text' },
    { key: 'site', label: '落点', kind: 'text' },
    { key: 'tier', label: '等级', kind: 'text' },
    { key: 'confidence', label: '置信', kind: 'text' },
    { key: 'basis', label: '来源', kind: 'text' },
    { key: 'symptom', label: '事故症状', kind: 'text' },
    { key: 'attention', label: '改前注意', kind: 'text' },
    { key: 'commit', label: '修复提交', kind: 'text' },
    { key: 'fix', label: '修法', kind: 'text' },
    { key: 'repro', label: '复现方式', kind: 'text' },
    { key: 'test', label: '回归测试', kind: 'text' },
    { key: 'protects', label: '保护对象', kind: 'text' },
    { key: 'verification', label: '验证等级', kind: 'text' },
  ] },
  { type: 'plugin', label: '插件', icon: 'cube', color: '#8a6fd0', fields: [{ key: 'entry', label: '入口', kind: 'text' }] },
  { type: 'project', label: '项目', icon: 'cube', color: '#3d7ea6', fields: [{ key: 'root', label: '根目录', kind: 'text' }] },
  { type: 'scope', label: '范围', icon: 'plate', color: '#5b6b7d', fields: [{ key: 'roots', label: '根', kind: 'json' }] },
];

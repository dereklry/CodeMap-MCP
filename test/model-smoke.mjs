/**
 * 模型扫描 v0 冒烟：M01 状态机/互斥 + M16 JS↔CSS。
 *
 * 反向验收（用户 2026-10-24 的思路）：不给它 L1，只给一段像 E-6634 的代码，
 * 它必须自己推出"三个 flag 是一组互斥状态 + 锚点守卫 + anchor-mode 跨语言"。
 * 这三条正是事故约束 E-6634 的内容——但这里没有 L1 记录，全靠代码结构。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { codeMapData } from '../dist/core/where.js';
import { impactData } from '../dist/core/impact.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture-model');
const dir = mkdtempSync(join(tmpdir(), 'codemap-model-'));
const src = join(dir, 'src');
cpSync(fixture, src, { recursive: true });
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

try {
  db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run(
    'fixture-model',
    src,
    new Date().toISOString(),
  );
  const st = extractProject(svc, db, 'fixture-model', src, {});
  ok(st.modelZones >= 2, `至少 2 个模型范围（得到 ${st.modelZones}）`);

  const sym = (name) => svc.get(`fixture-model:symbol:modes.html#${name}`).data;
  const zonesOf = (name) => {
    const f = sym(name).fields.find((x) => x.key === 'model_zones');
    return Array.isArray(f?.value) ? f.value : [];
  };

  // M01：三个 flag 必须被识别成同一组；写者 setMode；两个读者各带一个守卫
  const setZones = zonesOf('setMode');
  const m01 = setZones.find((z) => z.model === 'M01');
  ok(!!m01, `setMode 有 M01 范围（得到 ${setZones.map((z) => z.model).join(',')}）`);
  ok(
    ['MOVE_MODE', 'MOVE_ANCHOR', 'EDIT_MODE'].every((f) => m01.value.includes(f)),
    `M01 绑定三个 flag：${m01.value.join(',')}`,
  );
  ok(m01.invariant === 'exactly-one', `M01 不变量是 exactly-one（得到 ${m01.invariant}）`);
  ok(m01.sites.some((s) => s.role === 'writer' && s.symbol === 'setMode'), '写者＝setMode');
  ok(m01.sites.some((s) => s.role === 'reader' && s.symbol === 'bindDrag'), '读者含 bindDrag');
  const bindSite = m01.sites.find((s) => s.symbol === 'bindDrag');
  ok(/MOVE_ANCHOR/.test(bindSite?.note ?? ''), `bindDrag 的守卫被记下：${bindSite?.note}`);
  ok(m01.sites.some((s) => s.role === 'reader' && s.symbol === 'onClick'), '读者含 onClick');

  // M02：锚点层先接管（stopPropagation），卡片拖动让位
  const m02 = zonesOf('bindDrag').find((z) => z.model === 'M02');
  ok(!!m02, `bindDrag 有 M02 范围（得到 ${zonesOf('bindDrag').map((z) => z.model).join(',')}）`);
  ok(m02.value.includes('pointerdown') && m02.value.includes('MOVE_ANCHOR'), `M02 绑定事件+flag：${m02.value.join(' / ')}`);
  ok(/先接管/.test(m02.statement) && /让位/.test(m02.statement), `M02 原文写出优先级：${m02.statement}`);
  ok(m02.sites.some((s) => s.role === 'step' && /stopPropagation/.test(s.note ?? '')), 'M02 记下 stopPropagation');
  ok(m02.sites.some((s) => s.role === 'css' && s.line === 6), `M02 带 pointer-events CSS（得到 ${JSON.stringify(m02.sites)}）`);
  ok(!!zonesOf('bindAnchorDrag').find((z) => z.model === 'M02'), '先接管的一侧也带 M02');

  // M04：guard 保护后面的 use；guard 后不用则不报
  const m04 = zonesOf('guardUse').find((z) => z.model === 'M04');
  ok(!!m04, `guardUse 有 M04（得到 ${zonesOf('guardUse').map((z) => z.model).join(',')}）`);
  ok(m04.value.includes('xs'), `M04 绑定 xs：${m04.value.join(',')}`);
  ok(m04.sites.some((s) => s.role === 'writer' && /guard/.test(s.note ?? '')), 'M04 有 guard 站');
  ok(m04.sites.some((s) => s.role === 'step' && /用 xs/.test(s.note ?? '')), 'M04 有被保护的 use');
  ok(!zonesOf('guardNoUse').some((z) => z.model === 'M04'), 'guard 后不用 x 不应报 M04');
  const fzM04 = zonesOf('freezeLayout').find((z) => z.model === 'M04');
  ok(!!fzM04, 'freezeLayout 的 !bandsCards.length + bandsCards.map 出 M04');

  // M05：sort 后消费才报；sortOnly / sliceOnly 不报
  const m05 = zonesOf('sortSlice').find((z) => z.model === 'M05');
  ok(!!m05, `sortSlice 有 M05（得到 ${zonesOf('sortSlice').map((z) => z.model).join(',')}）`);
  ok(m05.sites.some((s) => s.role === 'writer' && /sort/.test(s.note ?? '')), 'M05 有 sort 站');
  ok(m05.sites.some((s) => s.role === 'step' && /slice\(0,/.test(s.note ?? '')), 'M05 有 slice(0, 消费点');
  ok(!zonesOf('sortOnly').some((z) => z.model === 'M05'), 'sort 后无消费不报');
  ok(!zonesOf('sliceOnly').some((z) => z.model === 'M05'), '没有 sort 不报');
  ok(!zonesOf('renderList').some((z) => z.model === 'M05'), 'render* 的展示排序不报 M05');

  // M08：cache.get + guard 字段 vs cache.set 字段
  const m08 = zonesOf('readCached').find((z) => z.model === 'M08');
  ok(!!m08, `readCached 有 M08（得到 ${zonesOf('readCached').map((z) => z.model).join(',')}）`);
  ok(m08.value.includes('cache'), `M08 绑定 cache：${m08.value.join(',')}`);
  ok(m08.sites.some((s) => s.role === 'writer' && /写缓存/.test(s.note ?? '')), 'M08 有缓存写点');
  ok(m08.sites.some((s) => s.role === 'step' && /guard/.test(s.note ?? '')), 'M08 有失效 guard');
  ok(!/缺/.test(m08.statement), `readCached 不应缺字段：${m08.statement}`);
  const m08bad = zonesOf('readMtimeOnly').find((z) => z.model === 'M08');
  ok(!!m08bad && /缺 size/.test(m08bad.statement), `readMtimeOnly 应报缺 size：${m08bad?.statement}`);

  // M15：storageKey 读写同键；badKey 只有写
  const m15 = zonesOf('readKey').find((z) => z.model === 'M15');
  ok(!!m15, `readKey 有 M15（得到 ${zonesOf('readKey').map((z) => z.model).join(',')}）`);
  ok(m15.value.includes('storageKey()'), `M15 绑定键表达式：${m15.value.join(',')}`);
  ok(m15.sites.some((s) => /write storageKey/.test(s.note ?? '')), 'M15 有写点');
  ok(m15.sites.some((s) => /构造 storageKey/.test(s.note ?? '')), 'M15 有键构造器');
  const m15bad = zonesOf('writeBad').find((z) => z.model === 'M15');
  ok(!!m15bad && /只有写|没有对端/.test(m15bad.statement), `badKey 应报缺对端：${m15bad?.statement}`);
  const m11bad = zonesOf('installBad').find((z) => z.model === 'M11');
  ok(!!m11bad && /未收集|裸调用/.test(m11bad.statement), `installBad 应报未收集：${m11bad?.statement}`);
  const m11good = zonesOf('installGood').find((z) => z.model === 'M11');
  ok(!!m11good && /已收集/.test(m11good.statement), `installGood 应报已收集：${m11good?.statement}`);
  ok(m11good.sites.some((s) => /收集 push/.test(s.note ?? '')), 'M11 记下 push 收集');
  ok(m11good.sites.some((s) => s.note === '调用 disposer'), 'M11 记下 return disposers');
  const m11assign = zonesOf('installAssigned').find((z) => z.model === 'M11');
  ok(!!m11assign && m11assign.sites.some((s) => s.note === '调用 disposer'), 'M11 记下 assign + dispose()');

  // 整体可见：code_map 与 impact 都要带 zone（不拦截，只提示）
  const cm = codeMapData(db, 'bindDrag', { project: 'fixture-model', limit: 3 });
  const cmZones = cm.candidates.flatMap((c) => c.zones ?? []);
  ok(cmZones.some((z) => z.model === 'M01'), `code_map 带 M01 整体（得到 ${cmZones.map((z) => z.model).join(',')}）`);
  const bind = sym('bindDrag');
  const imp = impactData(db, bind.eid, { depth: 2 });
  ok(
    imp.zones?.some((z) => z.model === 'M01' && z.siblings.some((s) => s.name === 'setMode' || s.name === 'bindAnchorDrag')),
    `impact 带同值耦合（得到 ${JSON.stringify(imp.zones?.map((z) => z.model))}）`,
  );

  // 读者卡片上也挂同一份范围（改 bindDrag 时能看到另一端是 setMode）
  const bindM01 = zonesOf('bindDrag').find((z) => z.model === 'M01');
  ok(!!bindM01, 'bindDrag 卡片也带 M01');
  ok(bindM01.sites.some((s) => s.symbol === 'setMode'), 'bindDrag 的 M01 里能看到写者 setMode');

  // M16：anchor-mode 必须同时有 JS 写点与 CSS 读点
  const m16 = setZones.find((z) => z.model === 'M16' && z.value[0] === 'anchor-mode');
  ok(!!m16, `setMode 有 anchor-mode 的 M16 范围（得到 ${setZones.map((z) => `${z.model}:${z.value}`).join(' ')}）`);
  ok(m16.sites.some((s) => s.role === 'writer' && /modes\.html/.test(s.file)), 'M16 有 JS 写点');
  ok(m16.sites.some((s) => s.role === 'css' && s.line === 6), `M16 有 CSS 读点（得到 ${JSON.stringify(m16.sites)}）`);

  // M03：残影样本——源层取卡 / 搬前清目标层 / 源层空早退 / 搬入
  const fzZones = zonesOf('freezeLayout');
  const m03 = fzZones.find((z) => z.model === 'M03');
  ok(!!m03, `freezeLayout 有 M03 范围（得到 ${fzZones.map((z) => z.model).join(',')}）`);
  ok(m03.invariant === 'cardinality', `M03 不变量是 cardinality（得到 ${m03.invariant}）`);
  ok(m03.sites.some((s) => s.role === 'writer' && /querySelectorAll/.test(s.note ?? '')), 'M03 写者＝取卡点');
  ok(m03.sites.some((s) => s.role === 'step' && /清层/.test(s.note ?? '')), 'M03 记下"搬前清层"');
  ok(m03.sites.some((s) => s.role === 'step' && /早退/.test(s.note ?? '')), 'M03 记下"源层空早退"');
  ok(m03.sites.some((s) => s.role === 'step' && /搬入/.test(s.note ?? '')), 'M03 记下"搬入"');
  ok(/残影|一个节点/.test(m03.statement), `M03 原文点出后果：${m03.statement}`);

  // M10：POS / style.transform / localStorage 三处镜像
  const m10a = zonesOf('onMove').find((z) => z.model === 'M10' && z.value.includes('nx') && z.value.includes('ny'));
  ok(!!m10a, `onMove 有 M10 范围（得到 ${zonesOf('onMove').map((z) => `${z.model}:${z.value}`).join(' ')}）`);
  ok(m10a.invariant === 'consistency', `M10 不变量是 consistency（得到 ${m10a.invariant}）`);
  ok(m10a.sites.some((s) => s.role === 'step' && /style\.transform/.test(s.note ?? '')), 'M10a 记下 DOM 那一处');
  const m10b = zonesOf('savePos').find((z) => z.model === 'M10' && z.value.includes('POS'));
  ok(!!m10b, `savePos 有 M10 持久镜像（得到 ${zonesOf('savePos').map((z) => `${z.model}:${z.value}`).join(' ')}）`);
  ok(/localStorage|持久/.test(m10b.statement), `M10b 原文点出持久镜像：${m10b.statement}`);
  ok(m10b.sites.some((s) => s.role === 'step' && /写 POS/.test(s.note ?? '')), 'M10b 能回指 POS 的内存写点');
  ok(
    !!zonesOf('onMove').find((z) => z.model === 'M10' && z.value.includes('localStorage')),
    `M10b 应挂到调用 savePos 的 onMove（得到 ${zonesOf('onMove').map((z) => `${z.model}:${z.value}`).join(' ')}）`,
  );

  // 幂等：重跑不新增模型字段版本噪声
  const before = JSON.stringify(zonesOf('setMode'));
  extractProject(svc, db, 'fixture-model', src, { force: true });
  ok(JSON.stringify(zonesOf('setMode')) === before, '重跑 model_zones 值不变');

  console.log(`model-smoke: ${passed} 项通过`);
} finally {
  db.close?.();
  rmSync(dir, { recursive: true, force: true });
}

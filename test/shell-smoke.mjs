/**
 * 壳冒烟（v3-a 起；2026-10-27 两改：登记表制 v2 → 标注语法 v3）。
 *
 * v3 = 一行四件＋结束标记：`@ctl <Mxx> <E号|-> <这一行的角色> · <命令> @ctl-end`，**正文不进注释**。
 *
 * 验收（设计-约束闭环v3 §9，按 v3 口径）：
 *   1. mount 只在项目根 codemap.shell.json 加一条 entry，**业务代码文件一个字节都不动**；重复 mount 幂等；
 *   2. 标注 ↔ 形态：M05 sort→slice 判 ok；M16 无 CSS 对端判 drift；缺 @ctl-end／v2 旧语法判 bad-syntax；
 *   3. 未注册模型 M99 → unknown-model；未登记文件的 @ctl 按示例处理（不核验、不入库）；
 *   4. 同 E 号多行＝一条约束的多个落点；import 按 E 号认领、落点表＝那几行标注；幂等；@ctl 不被 POLICY 双记；
 *   5. 登记条目 models 收窄后，管理外的 ok 标注改判 drift；
 *   6. FRAMEWORK：20 模型、⊇ MODEL_META、哈希稳定；
 *   7. v1 残留的头部壳块注释：不参与判定，只如实提示残留；
 *   8. sync/unmount 只重写登记表；坏 JSON 不静默覆盖；
 *   9. shellChangedFiles 必须是项目根相对路径；
 *  10. strip（还原为无 shell）：只删"整行一条完整标注"，行内嵌/旧 v2/缺 @ctl-end 一律不代删。
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { declareConstraint, restateDeclaredConstraint } from '../dist/core/declared.js';
import { FRAMEWORK, ALL_MODEL_IDS, frameworkHash } from '../dist/code/framework.js';
import { MODEL_META } from '../dist/code/models.js';
import {
  shellMountFile,
  shellUnmountFile,
  shellCheckFile,
  shellImportFile,
  shellSyncFile,
  shellStatusFor,
  shellWhy,
  renderShellWhy,
  shellWhyEid,
  renderShellWhyEid,
  stripAnnotations,
  renderStrip,
  stampFile,
  renderStamp,
  findOrphanDeclared,
  applyOrphanFixes,
  renderOrphans,
  shellRegisteredFiles,
  readRegistryAt,
  parseShellBlock,
  renderShellCheck,
  renderShellImport,
  SHELL_REGISTRY_FILE,
  SHELL_PROTOCOL_VERSION,
  CTL_END,
  collectFile,
  digestFacts,
  shellChangedFiles,
} from '../dist/core/shell.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture-shell');
const dir = mkdtempSync(join(tmpdir(), 'codemap-shell-'));
const src = join(dir, 'src');
cpSync(fixture, src, { recursive: true });

let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

const live = join(src, 'live.js');
const bare = join(src, 'bare.js');
const regPath = join(src, SHELL_REGISTRY_FILE);
let db = null;

const bytes = (f) => readFileSync(f, 'utf8');

try {
  // ---------- 6. 框架表一致性 ----------
  ok(Object.keys(FRAMEWORK).length === 20, `框架表 20 模型（实际 ${Object.keys(FRAMEWORK).length}）`);
  for (const id of Object.keys(MODEL_META)) {
    ok(id in FRAMEWORK, `FRAMEWORK 覆盖已实现模型 ${id}`);
  }
  ok(ALL_MODEL_IDS.every((id) => FRAMEWORK[id] && FRAMEWORK[id].trigger.length >= 1), '每个模型都有触发特征');
  const h1 = frameworkHash();
  ok(/^[0-9a-f]{7}$/.test(h1), `frameworkHash 是 7 位十六进制：${h1}`);
  ok(frameworkHash() === h1, 'frameworkHash 稳定（同库两次一致）');
  ok(SHELL_PROTOCOL_VERSION === 3, `协议版本 v${SHELL_PROTOCOL_VERSION}（v3＝一行四件＋@ctl-end）`);

  // ---------- 1. mount：只写登记表、幂等、代码文件零改动 ----------
  const liveBefore = bytes(live);
  const bareBefore = bytes(bare);
  ok(!existsSync(regPath), '动手前项目根没有登记表');
  const m1 = shellMountFile(src, live);
  ok(m1.action === 'registered', `首次 mount＝registered（${m1.action}）`);
  ok(existsSync(regPath), `登记表落在项目根：${SHELL_REGISTRY_FILE}`);
  ok(bytes(live) === liveBefore, 'mount **没碰业务代码文件一个字节**（v2 的核心：不侵入）');
  const reg1 = readRegistryAt(src);
  ok(!!reg1 && reg1.entries.length === 1 && reg1.entries[0].path === 'live.js', `表里就一条 entry 且 path 相对本目录（${reg1?.entries.map((e) => e.path).join(',')}）`);
  ok(reg1.version === SHELL_PROTOCOL_VERSION && reg1.framework === h1, '表头记着协议版本＋框架哈希');
  ok(reg1.entries[0].models === 'auto', '新登记条目默认 models:auto');
  ok(m1.line !== null && bytes(regPath).split(/\r?\n/)[m1.line - 1].includes('live.js'), `mount 报的 L${m1.line} 真是那条 entry 所在行`);
  const m2 = shellMountFile(src, live);
  ok(m2.action === 'unchanged', `重复 mount 幂等（${m2.action}）`);
  ok(bytes(live) === liveBefore && bytes(bare) === bareBefore, '重复 mount 依然一个代码文件都没动');
  ok(shellStatusFor(live).mounted && shellStatusFor(bare).mounted === false, '状态判定只看这张表：在表里＝纳管，不在＝未纳管');

  // ---------- 2+3. check：ok / drift / unknown-model ----------
  const rep = shellCheckFile(src, live);
  ok(rep.mounted && !rep.hashStale, 'live.js 已纳管且表头最新');
  ok(rep.registry === regPath, 'check 报出的是登记表路径（不是"文件头那一行"）');
  const ann = (model, rolePart) => rep.annotations.find((a) => a.model === model && (!rolePart || (a.role ?? '').includes(rolePart)));
  const aM05 = ann('M05', '入选排序');
  ok(aM05 && aM05.status === 'ok', `M05 标注↔sort→slice 形态判 ok（实际 ${aM05?.status}｜${aM05?.detail ?? ''}）`);
  ok(aM05?.cmd === 'codemap shell why live.js' && !('statement' in aM05), '四件解析齐：命令原样留着；注释里**没有**正文（正文在库里）');
  const aM16 = ann('M16');
  ok(aM16 && aM16.status === 'drift' && (aM16.detail ?? '').includes('对端'), `M16 无 CSS 对端判 drift（${aM16?.detail ?? ''}）`);
  const aM12 = ann('M12');
  ok(aM12 && aM12.status === 'drift', `M12 本文件没有单飞形态 → drift（${aM12?.status}｜${aM12?.detail ?? ''}）`);
  const aM99 = ann('M99');
  ok(aM99 && aM99.status === 'unknown-model', '框架外模型 M99 → unknown-model');
  ok(rep.annotations.length === 7, `标注全解析（7 条，实际 ${rep.annotations.length}）`);
  const noEnd = rep.annotations.find((a) => (a.detail ?? '').includes('@ctl-end'));
  ok(noEnd && noEnd.status === 'bad-syntax', `缺结束标记 → bad-syntax（${noEnd?.detail?.slice(0, 40) ?? '无'}）`);
  const v2 = rep.annotations.find((a) => (a.detail ?? '').includes('v2 旧语法'));
  ok(v2 && v2.status === 'bad-syntax', `v2 旧语法 → bad-syntax（重写或 strip）（${v2?.detail?.slice(0, 30) ?? '无'}）`);
  ok(rep.undeclaredTotal >= 1 && rep.undeclared.some((d) => d.model === 'M01'), 'M01 组+读者无标注 → undeclared 列出');
  ok(rep.undeclared.every((d) => d.values.length >= 1), 'undeclared 每条带值名（可下钻）');

  const repBare = shellCheckFile(src, bare);
  ok(!repBare.mounted, 'bare.js 未登记（mounted=false）');
  ok(repBare.annotations.length === 0 && repBare.factsCount >= 1, `未登记也照样算得出结构事实（${repBare.factsCount}）`);
  ok(repBare.undeclaredTotal >= 1, 'bare 的未标注事实照列（只列不代写）');

  // ---------- 3b. 未登记文件不收申报（文档/示例里的 @ctl 行＝散文） ----------
  const proseF = join(src, 'prose.js');
  // 散文：注释里先写了别的话，@ctl 不是第一个字 → 连"一条标注"都不算（不是 bad-syntax，更不是申报）
  writeFileSync(proseF, '// 例：@ctl M05 - 文档示例 · codemap shell why prose.js @ctl-end\nexport const x = 1;\n');
  const repProse = shellCheckFile(src, proseF);
  ok(repProse.annotations.length === 0, '注释里 @ctl 不是第一个字 → 不认成标注（散文/示例不冒充申报）');
  const exampleF = join(src, 'example.js');
  writeFileSync(exampleF, 'export const y = 1;\n// @ctl M05 - 示例 · codemap shell why example.js @ctl-end\n');
  const repEx = shellCheckFile(src, exampleF);
  ok(repEx.annotations.length === 0 && repEx.notes.some((n) => n.includes('示例文字不算申报')), '未登记的文件里有真标注也不收：不核验、不入库（先 mount）');
  ok(shellRegisteredFiles(src).paths.length === 1, '登记表只记已纳管文件（就 1 条），不是全量代码清单');

  // ---------- 5. 登记条目收窄 → 管理外 ok 改判 drift ----------
  const narrow = join(src, 'narrow.js');
  cpSync(live, narrow);
  shellMountFile(src, narrow);
  const narrowBefore = bytes(narrow);
  const mN = shellMountFile(src, narrow, { models: 'M01', keepModels: false });
  ok(mN.action === 'updated', `改窄 models 走同一条 entry（${mN.action}），不新增行`);
  ok(bytes(narrow) === narrowBefore, '收窄也没碰代码文件');
  const repN = shellCheckFile(src, narrow);
  ok(JSON.stringify(readRegistryAt(src).entries.find((e) => e.path === 'narrow.js').models) === '["M01"]', '表里存的是数组形式 models');
  const aM05N = repN.annotations.find((a) => a.model === 'M05' && (a.role ?? '').includes('入选排序'));
  ok(aM05N && aM05N.status === 'drift' && (aM05N.detail ?? '').includes('未管理'), `表外模型标注改判 drift（${aM05N?.detail ?? ''}）`);

  // ---------- 8. sync：表头过期只刷那张表 ----------
  writeFileSync(regPath, bytes(regPath).replace(`"framework": "${h1}"`, '"framework": "dead007"'), 'utf8');
  const repStale = shellCheckFile(src, narrow);
  ok(repStale.hashStale, '表头哈希过期 → 这张表下所有文件都标 stale');
  const liveBytesNow = bytes(live);
  const syncR = shellSyncFile(src, narrow);
  ok(syncR.hashStaleBefore, 'sync 报刷新前 stale');
  ok(bytes(live) === liveBytesNow && bytes(narrow) === narrowBefore, 'sync 只重写登记表，代码文件不动');
  ok(!shellCheckFile(src, narrow).hashStale, 'sync 后哈希对齐');
  ok(syncR.unknownModels.includes('M99'), 'sync 列出框架外模型');

  // ---------- 7. v1 残留的头部壳块注释：不参与判定 ----------
  const oldf = join(src, 'old.js');
  writeFileSync(oldf, `// codemap-shell v1 · models:auto · framework:${h1}\nexport const o = 1;\n`);
  const repOld = shellCheckFile(src, oldf);
  ok(!repOld.mounted, '残留 v1 壳块注释≠纳管');
  ok(repOld.legacyHeader === 1 && shellStatusFor(oldf).legacyHeader === 1, '但如实说出"这里还有一行旧壳块（第 1 行）"');
  shellMountFile(src, oldf);
  const repOld2 = shellCheckFile(src, oldf);
  ok(repOld2.mounted && repOld2.legacyHeader === 1 && repOld2.notes.some((n) => n.includes('纳管以登记表为准')), '登记之后就生效；旧注释留着不碍事，只提一句（用户 2026-10-27 定：不代删）');

  // ---------- 3c. 非 JS 文件同样只登记（v1 那些"插哪一行"的坑整段消失） ----------
  const pyf = join(src, 'p.py');
  writeFileSync(pyf, '# -*- coding: utf-8 -*-\r\nX = 1\r\n');
  const pyBefore = bytes(pyf);
  shellMountFile(src, pyf);
  ok(bytes(pyf) === pyBefore, 'CRLF 的 py 文件不会被插行／换行（v1 的两条回归自动成立）');
  const htmlf = join(src, 'a.html');
  writeFileSync(htmlf, '<!DOCTYPE html>\n<html><body></body></html>\n');
  const htmlBefore = bytes(htmlf);
  shellMountFile(src, htmlf);
  ok(bytes(htmlf) === htmlBefore && bytes(htmlf).split('\n')[0] === '<!DOCTYPE html>', 'HTML 不再需要"doctype 之后插一行"——quirks mode 风险消失');

  // ---------- 8b. unmount：删条目，代码文件与已入库约束都不动 ----------
  const um = shellUnmountFile(src, pyf);
  ok(um.action === 'unregistered', `unmount＝从表里删一条（${um.action}）`);
  ok(bytes(pyf) === pyBefore, 'unmount 不碰代码文件');
  ok(!shellRegisteredFiles(src).paths.includes('p.py'), '表里确实没这一条了');
  ok(shellUnmountFile(src, pyf).action === 'no-entry', 'unmount 无条目时如实报（幂等）');
  const outSide = join(dir, 'outside.js');
  writeFileSync(outSide, 'export const y = 2;\n');
  let threw = '';
  try {
    shellMountFile(src, outSide);
  } catch (e) {
    threw = String(e.message);
  }
  ok(/之外/.test(threw), `表目录之外的文件拒绝登记、不写 "../outside.js"（实得：${threw.slice(0, 44)}）`);

  // ---------- 5b. v3 一行四件：类别 / E 号 / 行角色 / 命令＋@ctl-end；同 E 号多行＝一条约束的落点表 ----------
  {
    const NL = String.fromCharCode(10);
    const grpLines = (eid, model2 = 'M05') => [
      "'use strict';",
      `// @ctl M05 ${eid} 入选排序 · codemap shell why ${eid} @ctl-end`,
      'export function pickTop(items) {',
      '  items.sort((a, b) => a.k.localeCompare(b.k));',
      '  return items.slice(0, 3);',
      '}',
      `// @ctl ${model2} ${eid} 消费方 · codemap shell why ${eid} @ctl-end`,
      'export function pickSecond(items) {',
      '  items.sort((a, b) => a.k.localeCompare(b.k));',
      '  return items.slice(0, 2);',
      '}',
    ].join(NL) + NL;
    const grp = join(src, 'group.js');
    writeFileSync(grp, grpLines('E-9991'));
    shellMountFile(src, grp);
    const repG = shellCheckFile(src, grp);
    ok(repG.annotations.length === 2 && repG.annotations.every((a) => a.id === 'E-9991'), `①E 号解析：两行同一个 E 号＝同一条约束（实得 ${repG.annotations.map((a) => a.id).join(',')}）`);
    ok(repG.annotations.every((a) => a.role === '入选排序' || a.role === '消费方'), `②行角色解析：这一行在约束里演什么（实得 ${repG.annotations.map((a) => a.role).join('/')}）`);
    ok(repG.annotations.every((a) => a.cmd === 'codemap shell why E-9991'), '③命令原样留着：复制就能跑，读者不必先懂协议');
    ok(repG.groups.length === 1 && repG.groups[0].lines.length === 2, `④按 E 号归组：1 条约束 / 2 个落点行（实得 ${repG.groups.length} 组 ${repG.groups[0]?.lines.join('/')}）`);
    ok(repG.annotations.every((a) => a.status === 'ok'), `两行各自核过形态（实得 ${repG.annotations.map((a) => a.status).join('/')}）`);
    const whyG = shellWhy(src, grp, null);
    const txtG = renderShellWhy(whyG, 4000);
    ok(txtG.includes('①类别 M05') && txtG.includes('E-9991') && txtG.includes('入选排序'), 'shell why 卡把类别／E 号／行角色分开报');
    ok(txtG.includes('同一条约束的其它落点'), 'why 卡报"同一条的其它落点行"（落点表就是那几行标注）');
    ok(!txtG.includes('at:') && !txtG.includes('参与者落点'), 'v3 没有 at: 了——落点由标注行自己表达，不再写会漂的行号');
    const whyOne = shellWhy(src, grp, null, 2);
    ok(whyOne.cards.length === 1 && whyOne.cards[0].others.length === 1, 'why <文件>:<行> 只翻这一行，并带出同组另一行');
    // 同 E 号但类别不一致 → drift（不然 E 号认领会认到别的规矩上）
    const mixed = join(src, 'mixed.js');
    writeFileSync(mixed, grpLines('E-9992', 'M10'));
    shellMountFile(src, mixed);
    const repMixed = shellCheckFile(src, mixed);
    ok(repMixed.annotations.some((a) => a.status === 'drift' && (a.detail ?? '').includes('类别不一致')), `同 E 号类别不一致 → drift（实得 ${repMixed.annotations.map((a) => a.status).join('/')}）`);
    // id 指不到库里那条：挪到 import 段测（要有库才能验"绝不另建第二条"）
  }

  // ---------- 4. import：按 E 号认领 / 落点表＝标注行 / 幂等 / POLICY 不双记 ----------
  db = openDb(dir);
  const svc = new ElementService(db);
  db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run('fixture-shell', src, new Date().toISOString());
  extractProject(svc, db, 'fixture-shell', src, { maxFiles: 50 });
  const imp = shellImportFile(src, db, svc, live);
  ok(!imp.error, `import 有登记可跑（${imp.error ?? ''}）`);
  ok(shellImportFile(src, db, svc, pyf).error?.includes('未纳管'), '退登记后的文件 import 拒绝（未纳管）——入库口只认现役登记表');
  const imported = imp.results.filter((r) => r.status === 'imported');
  ok(imported.length >= 1, `至少 1 条 ok 标注入库（实际 ${imported.length}：${imported.map((r) => r.model).join(',')}）`);
  ok(imp.results.length === 7, `一条结论一个落点组（live.js 7 组，实际 ${imp.results.length}）`);
  ok(imp.results.filter((r) => r.status.startsWith('skip-')).every((r) => r.status === 'skip-unknown-model' || (r.detail ?? '').length > 0), '跳过的都给原因');
  const imp2 = shellImportFile(src, db, svc, live);
  ok(
    imp2.results.filter((r) => r.status === 'imported').length === 0 &&
      imp2.results.filter((r) => r.status === 'exists').length >= imported.length,
    '重跑 import 幂等（全部 exists/跳过，0 新建）',
  );
  // v3 注释不带正文 → 新建约束的正文只能是**自动合成**的占位，必须自报（别让人以为是手写的规矩）
  {
    const eid = imported.find((r) => r.model === 'M05')?.eid;
    const row = db.prepare(`SELECT (SELECT json_extract(value,'$') FROM element_fields WHERE eid=? AND key='statement') s, (SELECT value FROM element_fields WHERE eid=? AND key='sites') sites`).get(eid, eid);
    ok(String(row?.s ?? '').includes('正文待在库里补'), `新建约束的正文标成"自动合成"（实得 ${String(row?.s ?? '').slice(0, 44)}）`);
    const one = JSON.parse(row?.sites ?? '[]');
    ok(one.length === 1 && one[0].role === '入选排序' && one[0].line >= 1, `落点表＝那条标注行本身（${JSON.stringify(one[0] ?? null)}）`);
  }
  // ---- E 号认领：同一条约束的多行**不再各建一条**；E 号指不到就拒绝入库（宁可不写，也不留重复） ----
  {
    const NL = String.fromCharCode(10);
    const grpAbs = join(src, 'group.js');
    const writeGrp = (id) =>
      writeFileSync(grpAbs, [
        "'use strict';",
        'export function pickTop(items) {',
        `  // @ctl M05 ${id} 入选排序 · codemap shell why ${id} @ctl-end`,
        '  items.sort((a, b) => a.k.localeCompare(b.k));',
        '  return items.slice(0, 3);',
        '}',
        'export function pickSecond(items) {',
        `  // @ctl M05 ${id} 消费方 · codemap shell why ${id} @ctl-end`,
        '  items.sort((a, b) => a.k.localeCompare(b.k));',
        '  return items.slice(0, 2);',
        '}',
      ].join(NL) + NL);
    // 病：没写 E 号（`-`）时两行各自成组 → 库里两条
    writeGrp('-');
    extractProject(svc, db, 'fixture-shell', src, { maxFiles: 80 }); // group.js 进 code_locations
    const c0 = db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
    const impNoId = shellImportFile(src, db, svc, grpAbs);
    const c1 = db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
    ok(impNoId.results.filter((r) => r.status === 'imported').length === 2, `没 E 号：两行各建一条（病，实得新建 ${impNoId.results.filter((r) => r.status === 'imported').length}）`);
    ok(c1 - c0 === 2, `库里确实多 2 条（Δ${c1 - c0}）`);
    // 药：两行写同一个 E 号 → 都归到那条，一条都不新建
    const theEid = impNoId.results.find((r) => r.status === 'imported')?.eid;
    ok(!!theEid, `拿到第一条 E-${theEid}`);
    if (theEid) {
      writeGrp(`E-${theEid}`);
      const claim = shellImportFile(src, db, svc, grpAbs);
      const c2 = db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
      ok(claim.results.length === 1 && claim.results[0].status === 'exists' && claim.results[0].eid === theEid, `同 E 号两行归成一条结论并认领 E-${theEid}（实得 ${claim.results.map((r) => `${r.status}:${r.eid}`).join('/')}）`);
      ok(c2 === c1, `认领不新建（Δ${c2 - c1}）`);
      const arr = JSON.parse(db.prepare(`SELECT value FROM element_fields WHERE eid=? AND key='sites'`).get(theEid)?.value ?? '[]');
      ok(arr.length === 2 && arr.some((s) => s.role === '入选排序') && arr.some((s) => s.role === '消费方'), `落点表＝同 E 号的两行标注（${arr.map((s) => `${s.role}@L${s.line}`).join(' ')}）`);
      ok(arr.every((s) => s.file), '每个落点都带文件（跨文件才追得动）');
      const anchors = db.prepare(`SELECT (SELECT json_extract(value,'$') FROM element_fields WHERE eid=? AND key='symbol') nm`).get(theEid);
      ok(anchors?.nm && anchors.nm !== '@top', `锚点落在解析出的符号上、不是整文件 @top（实得 ${anchors?.nm ?? '—'}）`);
      const edges = db.prepare(`SELECT COUNT(*) c FROM relations WHERE src=? AND kind='references'`).get(theEid).c;
      ok(edges >= 2, `每个落点各自连上符号边（${edges} 条）——改到那一行时 preflight 才认得出"这条规矩管着我"`);
      // why 按 E 号查：正文从库里取、落点＝那几行、回代码现核准不准
      const whyEid = shellWhyEid(src, db, theEid);
      const txtE = renderShellWhyEid(whyEid, 4000);
      ok(!whyEid.error && whyEid.sites.length === 2, `why E-${theEid}：库里 sites 两个落点（${whyEid.sites.length}）`);
      ok(txtE.includes(`壳详情 · E-${theEid}`) && txtE.includes('正文（注释里不写'), 'why E 号：正文从库里取（注释不再携带正文）');
      ok(whyEid.live.length === 2 && whyEid.live.every((x) => x.status === 'ok'), `why E 号回代码现核对上那两行（${whyEid.live.map((x) => x.status).join('/')}）`);
      // E 号指错（库里没有）→ 拒绝入库，不另建
      writeGrp('E-999999');
      const badClaim = shellImportFile(src, db, svc, grpAbs);
      const c3 = db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
      ok(badClaim.results.every((r) => r.status === 'skip-bad-id'), `E 号指不到 → skip-bad-id（${badClaim.results.map((r) => r.status).join('/')}）`);
      ok(c3 === c2, '指错也绝不新建（Δ' + (c3 - c2) + '）');
    }
  }
  // ---------- 4b. E 号是**身份**，正文是**属性**：改正文不换号（restate），再 declare 同措辞也不分叉 ----------
  {
    const eid = imported.find((r) => r.model === 'M10')?.eid;
    ok(!!eid, `拿到 M10 那条 E-${eid}`);
    const kind = db.prepare(`SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='kind'`).get(eid)?.v;
    const symEid = Number(db.prepare(`SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='symbol_eid'`).get(eid)?.v);
    const count = () => db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
    const c0 = count();
    const newStmt = '双写镜像：同一值同时写 state 与 DOM（改写后的正文）';
    const r1 = restateDeclaredConstraint(svc, db, eid, newStmt);
    ok(r1.ok && r1.changed === true && r1.eid === eid, `restate 原地改正文：**E-${eid} 不变**（${r1.hint.slice(0, 60)}）`);
    const refNow = db.prepare('SELECT ref FROM elements WHERE eid=?').get(eid).ref;
    ok(refNow !== r1.oldRef && refNow.endsWith(String(r1.ref).split(':').pop()), `ref 跟着新 slot 走（${String(r1.oldRef).split(':').pop()} → ${String(refNow).split(':').pop()}）`);
    ok(count() === c0, `restate 不新建元素（Δ${count() - c0}）`);
    const stmtNow = db.prepare(`SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='statement'`).get(eid)?.v;
    ok(stmtNow === newStmt, '正文确实换成了新的');
    ok(restateDeclaredConstraint(svc, db, eid, newStmt).changed === false, '同正文再 restate：幂等，不写');
    // 改完正文后再 declare 同措辞：命中同一条（slot 已对齐），不会分叉出新 E 号
    const d2 = declareConstraint(svc, db, { eid: symEid, kind, statement: newStmt });
    ok(d2 && d2.eid === eid && d2.created === false, `再 declare 同措辞 → 命中 E-${eid}、不新建（${d2?.eid}/${d2?.created}）`);
    ok(count() === c0, '两条路径都不新建');
    // retired 的不许 restate 续命
    const dead = db.prepare(`SELECT eid FROM elements WHERE type='constraint' AND ref LIKE '%:declared:%' AND eid != ? LIMIT 1`).get(eid).eid;
    const oldStatus = db.prepare(`SELECT value FROM element_fields WHERE eid=? AND key='status'`).get(dead)?.value;
    svc.upsert({ eid: dead, authorKind: 'agent', origin: 'ai', fields: { status: { value: 'retired' } } });
    const rDead = restateDeclaredConstraint(svc, db, dead, '想给退场的规矩续命');
    ok(!rDead.ok && /retired/.test(rDead.hint), `retired 的拒绝 restate（${rDead.hint.slice(0, 40)}）`);
    // 还原（这条是别的断言的样本，别把现场改脏）
    if (oldStatus === undefined) db.prepare(`DELETE FROM element_fields WHERE eid=? AND key='status'`).run(dead);
    else db.prepare(`UPDATE element_fields SET value=? WHERE eid=? AND key='status'`).run(oldStatus, dead);
  }

  // ---------- 4c. **另一半**：标注没了，库里那条要能被发现并退场（不是靠人记得 supersede） ----------
  {
    const NL = String.fromCharCode(10);
    const f2 = join(src, 'orphanme.js');
    const withAnn = (pad, id = '-') =>
      [
        "'use strict';",
        ...(pad ? ['// pad 一行：让标注行号往下漂'] : []),
        'export function a(items) {',
        `  // @ctl M05 ${id} 入选排序 · codemap shell why ${id} @ctl-end`,
        '  items.sort((x, y) => x.k.localeCompare(y.k));',
        '  return items.slice(0, 2);',
        '}',
      ].join(NL) + NL;
    writeFileSync(f2, withAnn(false));
    shellMountFile(src, f2);
    extractProject(svc, db, 'fixture-shell', src, { maxFiles: 90 });
    const oeid = shellImportFile(src, db, svc, f2).results.find((r) => r.status === 'imported')?.eid;
    ok(!!oeid, `建了一条（E-${oeid}）`);
    const scan = () => findOrphanDeclared(src, db).find((r) => r.eid === oeid);
    // **关键安全**:import 刚建完、注释里 ② 还是「-」时，绝不能被判成"没人认领"去退场
    ok(scan()?.verdict === 'unbackfilled', `没回填 ② → unbackfilled，不当 orphan（${scan()?.verdict}）`);
    ok(applyOrphanFixes(src, db, svc, [scan()]).retired.length === 0, 'unbackfilled 时 --apply 一条都不退（不会误杀刚建的那条）');
    writeFileSync(f2, withAnn(false, `E-${oeid}`));
    ok(scan()?.verdict === 'alive', `回填 ② 后 → alive（${scan()?.verdict}）`);
    // 行漂：在上面插一行
    writeFileSync(f2, withAnn(true, `E-${oeid}`));
    ok(scan()?.verdict === 'moved', `标注行号漂了 → moved（${scan()?.detail.slice(0, 50)}）`);
    const fix1 = applyOrphanFixes(src, db, svc, [scan()]);
    ok(fix1.resited.length === 1 && fix1.retired.length === 0, '--apply 先修行漂：重写 sites，不动约束');
    const site1 = JSON.parse(db.prepare(`SELECT value FROM element_fields WHERE eid=? AND key='sites'`).get(oeid).value);
    ok(site1.length === 1 && site1[0].line === 4, `sites 指到标注的新行（L${site1[0]?.line}）`);
    ok(scan()?.verdict === 'alive', '修完回到 alive（不再报漂）');
    // 删掉标注（＝用户 strip / 手删）→ orphan → 退场
    writeFileSync(f2, withAnn(true, `E-${oeid}`).replace(/^.*@ctl M05.*$/m, ''));
    ok(scan()?.verdict === 'orphan', `标注被删 → orphan（${scan()?.verdict}）`);
    const fix2 = applyOrphanFixes(src, db, svc, [scan()]);
    ok(fix2.retired.length === 1 && fix2.retired[0].eid === oeid, `--apply：orphan 退场（${fix2.retired.map((r) => `E-${r.eid}`).join(',')}）`);
    const st2 = db.prepare(`SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='status'`).get(oeid)?.v;
    const why2 = db.prepare(`SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='supersede_reason'`).get(oeid)?.v;
    ok(st2 === 'retired' && String(why2).includes('annotation-missing'), `置 retired **并留 reason**（${String(why2).slice(0, 46)}）`);
    ok(scan()?.verdict === 'retired', '退场后不再冒充（verdict=retired，不重复报）');
    const rtxt = renderOrphans(findOrphanDeclared(src, db), null, 4000);
    ok(rtxt.includes('声明↔标注对账') && rtxt.includes('已退场'), 'orphans 报告给得出对账头（在位/行漂/没人认领/已退场）');
    // 退场的那条不许再被 import 续命
    writeFileSync(f2, withAnn(true, `E-${oeid}`));
    const imBack = shellImportFile(src, db, svc, f2);
    ok(imBack.results.some((r) => r.status === 'skip-retired'), `retired 的 E 号不许 import 续命（${imBack.results.map((r) => r.status).join('/')}）`);
  }

  // ---------- 4d. 号不换：改动一行不拆散约束（多数没变化的行＝基准；stamp 写回；import 不另建） ----------
  {
    const NL = String.fromCharCode(10);
    const f3 = join(src, 'stampme.js');
    // 先只标一行（规矩只有一处），import 建出 E 号；之后**再加/改**一行且没写 ② —— 这才是真实场景
    const oneLine = (idA) =>
      [
        "'use strict';",
        'export function s1(items) {',
        `  // @ctl M05 ${idA} 入选排序 · codemap shell why ${idA} @ctl-end`,
        '  items.sort((a, b) => a.k.localeCompare(b.k));',
        '  return items.slice(0, 2);',
        '}',
      ].join(NL) + NL;
    const twoLines = (idA, idB) =>
      [
        "'use strict';",
        'export function s1(items) {',
        `  // @ctl M05 ${idA} 入选排序 · codemap shell why ${idA} @ctl-end`,
        '  items.sort((a, b) => a.k.localeCompare(b.k));',
        '  return items.slice(0, 2);',
        '}',
        'export function s2(items) {',
        `  // @ctl M05 ${idB} 消费方 · codemap shell why ${idB} @ctl-end`,
        '  const x = items.slice(0, 1);',
        '  return x;',
        '}',
      ].join(NL) + NL;
    writeFileSync(f3, oneLine('-'));
    shellMountFile(src, f3);
    extractProject(svc, db, 'fixture-shell', src, { maxFiles: 95 });
    const im3 = shellImportFile(src, db, svc, f3);
    const sid = im3.results.find((r) => r.status === 'imported')?.eid;
    ok(!!sid, `先建一条 E-${sid}`);
    // 回填 ①，再"多改一行、把 ② 弄丢了"——号还在第一行
    writeFileSync(f3, twoLines(`E-${sid}`, '-'));
    extractProject(svc, db, 'fixture-shell', src, { maxFiles: 95 }); // 让 s2 进 code_locations（tie 用例要用它的符号）
    const dryS = stampFile(src, db, f3, { dryRun: true });
    ok(dryS.changes.length === 1 && dryS.changes[0].to === `E-${sid}`, `stamp 预演：新那行该沿用 E-${sid}（${dryS.changes[0]?.how ?? '—'}）`);
    ok(bytes(f3) === twoLines(`E-${sid}`, '-'), 'stamp 预演一个字节都不写');
    const countC = () => db.prepare(`SELECT COUNT(*) c FROM elements WHERE type='constraint' AND deleted_at IS NULL`).get().c;
    const c0s = countC();
    const im4 = shellImportFile(src, db, svc, f3);
    ok(
      im4.results.some((r) => r.status === 'exists' && r.eid === sid && /沿用/.test(r.detail ?? '')),
      `import 按基准沿用 E-${sid}、不新建（${im4.results.map((r) => `${r.status}:${r.eid ?? '-'}`).join('/')}）`,
    );
    ok(countC() === c0s, `没多出约束（Δ${countC() - c0s}）——改一行不该把一条规矩拆成两条`);
    const realS = stampFile(src, db, f3);
    ok(realS.written && realS.changes.length === 1, 'stamp 真写：把 ② 与命令里的号写回');
    ok(bytes(f3).includes(`@ctl M05 E-${sid} 消费方 · codemap shell why E-${sid} @ctl-end`), '写回同一个号，角色与缩进原样保留');
    const repS = shellCheckFile(src, f3);
    ok(repS.groups.length === 1 && repS.groups[0].lines.length === 2, `两行重新归成一条约束（${repS.groups.map((g) => g.lines.join('/')).join(' ')}）`);
    ok(stampFile(src, db, f3).changes.length === 0, '再跑 stamp：已是基准，幂等不写');
    // 同文件里两个不同号、距离打平 → 不许猜
    const s2eid = db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND name='s2' LIMIT 1`).get()?.eid;
    const other = s2eid ? declareConstraint(svc, db, { eid: s2eid, kind: 'POLICY', statement: '第二处 M05 消费（用来构成打平候选）', model: 'M05', status: 'candidate' }) : null;
    ok(!!other?.eid, `造出第二条同文件同类的约束 E-${other?.eid}`);
    const f4 = join(src, 'tie.js');
    writeFileSync(
      f4,
      [
        "'use strict';",
        'export function t1(items) {',
        `  // @ctl M05 E-${sid} 入选排序 · codemap shell why E-${sid} @ctl-end`,
        '  return items.slice(0, 2);',
        '}',
        '  // @ctl M05 - 中间那行 · codemap shell why tie.js @ctl-end',
        'export function t2(items) {',
        '  const y = items;',
        `  // @ctl M05 E-${other?.eid} 消费方 · codemap shell why E-${other?.eid} @ctl-end`,
        '  return y;',
        '}',
      ].join(NL) + NL,
    );
    shellMountFile(src, f4);
    const tieStamp = stampFile(src, db, f4, { dryRun: true });
    ok(tieStamp.changes.length === 0, '左右候选打平（两个不同号）时 stamp 不猜（0 改写）');
    ok(tieStamp.skipped.some((s) => /唯一基准/.test(s.reason)), `并说明为什么跳过（${tieStamp.skipped[0]?.reason ?? '—'}）`);
    const repTxt = renderStamp([tieStamp], true);
    ok(repTxt.includes('编号覆盖') && repTxt.includes('跳过'), 'stamp 渲染有头与跳过理由');
  }

  const declaredRows = db
    .prepare(`SELECT e.eid, e.ref FROM elements e WHERE e.type='constraint' AND e.ref LIKE '%:declared:%' AND e.deleted_at IS NULL`)
    .all();
  ok(declaredRows.length >= 1, `库里有 declared 约束（${declaredRows.length}）`);
  const fields = db.prepare('SELECT key, value FROM element_fields WHERE eid = ?').all(declaredRows[0].eid);
  const f = Object.fromEntries(fields.map((x) => [x.key, x.value]));
  ok(f.model && /^M\d{2}$/.test(JSON.parse(f.model)), 'declared 带 model 字段');
  ok(JSON.parse(f.status) === 'candidate', 'import 的约束默认 candidate');
  ok(JSON.parse(f.basis) === 'declared', 'basis=declared 不变');
  const ctlAsPolicy = db.prepare(`SELECT COUNT(*) c FROM element_fields WHERE key='statement' AND value LIKE '%@ctl%'`).get();
  ok(ctlAsPolicy.c === 0, `@ctl 标注行没被 POLICY 通道双记（抓到 ${ctlAsPolicy.c} 条）`);

  // ---------- 10b. strip：还原为无 shell（只删整行完整标注，不碰业务代码） ----------
  {
    const NL = String.fromCharCode(10);
    const f2 = join(src, 'stripme.js');
    const srcTxt =
      [
        'export function a(items) {',
        '  items.sort((x, y) => x.k.localeCompare(y.k));',
        '  // @ctl M05 - 入选排序 · codemap shell why stripme.js @ctl-end',
        '  return items.slice(0, 2);',
        '}',
        'const b = 1; // @ctl M05 - 行内嵌的 · codemap shell why stripme.js @ctl-end',
        '// @ctl:M05 v2 旧语法 · bind:items',
        '// @ctl M05 - 缺结束 · codemap shell why stripme.js',
        'export function c() { return b; }',
      ].join(NL) + NL;
    writeFileSync(f2, srcTxt);
    shellMountFile(src, f2);
    const dry2 = stripAnnotations(src, f2, { dryRun: true });
    ok(dry2.removed.length === 1 && dry2.removed[0].line === 3, `strip 预演：只认那一条整行标注（删 ${dry2.removed.map((r) => 'L' + r.line).join(',') || '无'}）`);
    ok(bytes(f2) === srcTxt, 'strip 预演一个字节都不写');
    ok(
      dry2.manual.length === 3 && dry2.manual.some((m) => m.why.includes('行内嵌')) && dry2.manual.some((m) => m.why.includes('v2')) && dry2.manual.some((m) => m.why.includes(CTL_END)),
      `行内嵌／v2 旧语法／缺 ${CTL_END} 各报一处、不代删（实得 ${dry2.manual.length}：${dry2.manual.map((m) => 'L' + m.line).join(',')}）`,
    );
    const done2 = stripAnnotations(src, f2);
    ok(done2.written && done2.removed.length === 1, 'strip 真删：只写掉那一行');
    const after = bytes(f2);
    ok(!after.includes('入选排序'), '那行标注没了');
    ok(after.includes('return items.slice(0, 2);') && after.includes('const b = 1; // @ctl M05'), '业务代码一行没动（行内嵌那条也还在）');
    ok(after.split(NL).length === srcTxt.split(NL).length - 1, '只是少了一行，没有别的重排/改缩进');
    const rtxt2 = renderStrip([done2], false);
    ok(rtxt2.includes('壳还原') && rtxt2.includes('orphans --apply') && rtxt2.includes('unmount'), 'strip 渲染把"库里那条怎么退场／怎么退登记"两条出口都指出来');
  }

  // ---------- 渲染（D24 紧凑文本）＋坏 JSON 不静默覆盖 ----------
  const rtxt = renderShellCheck([rep], 4000);
  ok(rtxt.includes('壳核验') && rtxt.includes('汇总：') && rtxt.includes('next '), 'check 渲染有头/汇总/next');
  ok(rtxt.includes('已纳管') && rtxt.includes(SHELL_REGISTRY_FILE), '渲染说的是"已纳管＋登记表路径"，不再提壳块在第几行');
  const itxt = renderShellImport(imp.results, 'live.js');
  ok(itxt.includes('壳入库') && itxt.includes('constraint_verify'), 'import 渲染带下一步指路');
  writeFileSync(regPath, '{ this is not json', 'utf8');
  const badRep = shellCheckFile(src, live);
  ok(!badRep.mounted && badRep.notes.some((n) => n.includes('登记表')), '登记表 JSON 坏了：不崩，如实报读不了并判未纳管');
  let mountThrew = '';
  try {
    shellMountFile(src, live);
  } catch (e) {
    mountThrew = String(e.message);
  }
  ok(/JSON 解析失败|登记表/.test(mountThrew), '坏表上 mount 拒绝覆盖（绝不静默丢掉人写的表）');
  rmSync(regPath, { force: true });
  shellMountFile(src, live);
  ok(shellCheckFile(src, live).mounted, '人把坏表删掉后，mount 重新建表即可（不必手修 JSON）');

  // ---------- 9. shellChangedFiles：路径必须是「项目根相对」 ----------
  // 2026-10-26 实测过的 bug：git 报仓根相对（本仓把项目套在子目录里）→ 直接 join(root, p) 全部 existsSync 失败
  // → `shell check --changed` 静默返回空，收尾闸等于没跑。这里钉住不变量。
  {
    const projRoot = join(here, '..');
    const changed = shellChangedFiles(projRoot);
    ok(Array.isArray(changed), 'shellChangedFiles 有返回');
    ok(
      changed.every((p) => !p.startsWith('..') && !p.startsWith('/') && existsSync(join(projRoot, p))),
      'shellChangedFiles 全部是项目根相对且真实存在（' + changed.length + ' 个）',
    );
  }

  // ---------- 10. M12 重入/抑制 + M19 开关扇出（2026-10-26 由"半"补成"完整"） ----------
  // 纪律（V3-b）：生产绿＋selftest 必红——绿样本必须出"finally 清除 ✓"，红样本必须出"缺 finally 清除"。
  {
    const green = [
      'let inflight = false;',
      'export async function load() {',
      '  if (inflight) return;',
      '  inflight = true;',
      "  try { await fetch('/x'); } finally { inflight = false; }",
      '}',
    ].join(String.fromCharCode(10));
    const red = [
      'let busy = false;',
      'export async function save() {',
      '  busy = true;',
      "  await fetch('/y');",
      '}',
    ].join(String.fromCharCode(10));
    const m12 = (s) => digestFacts('t/m12.ts', collectFile('t/m12.ts', s).facts, s).filter((d) => d.model === 'M12');
    const g = m12(green);
    const r = m12(red);
    ok(g.length === 1 && g[0].hint.includes('finally 清除 ✓'), `M12 绿样本：置位→异步→finally 清除（实得 ${g[0]?.hint ?? '无'}）`);
    ok(r.length === 1 && r[0].hint.includes('缺 finally 清除'), `M12 红样本：漏清除必须报出来（实得 ${r[0]?.hint ?? '无'}）`);
    ok(g[0].values.includes('inflight') && r[0].values.includes('busy'), 'M12 事实的 bind 值就是那个 flag');

    // M19：同一个项目级开关被 ≥3 处读才出事实；2 处不出（宁漏不误）
    const three = ['let MODE = 1;', 'export function a() { return MODE === 1; }', 'export function b() { return MODE > 0; }', 'export function c() { if (MODE) return 1; return 0; }'].join(
      String.fromCharCode(10),
    );
    const m19 = (s) => digestFacts('t/m19.ts', collectFile('t/m19.ts', s).facts, s).filter((d) => d.model === 'M19');
    ok(m19(three).length === 1 && m19(three)[0].values.includes('MODE'), 'M19：3 处读同一开关 → 出扇出事实');
    ok(m19('let MODE = 1;' + String.fromCharCode(10) + 'export function a() { return MODE; }').length === 0, 'M19：只 1 处读 → 不出事实（单点配置不算全局开关）');
  }

  // ---------- 11. CLI：目录参数 + --dry-run + list + unmount 目录（只动登记表） ----------
  // 这个缺口是实测出来的：`shell mount docs` 曾直接 EISDIR 崩、还带退出码 0（假成功）。
  {
    const cli = join(here, '..', 'dist', 'cli.js');
    const run = (...args) =>
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], {
        cwd: dir,
        env: { ...process.env, CODEMAP_PROJECT: dir },
        encoding: 'utf8',
      });
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'note.md'), '# 文档，不是代码\n');

    const liveBytesCli = bytes(live);
    const dry = run('shell', 'mount', 'src', '--dry-run');
    ok(dry.status === 0, `dry-run 正常退出（status=${dry.status}；stderr=${(dry.stderr || '').slice(0, 160)}）`);
    ok(dry.stdout.includes('live.js') && dry.stdout.includes('未写任何文件'), 'dry-run 展开目录并列文件，且自报"未写任何文件"');
    ok(bytes(live) === liveBytesCli, 'dry-run **真的没写代码文件**');

    const mdir = run('shell', 'mount', 'src');
    ok(mdir.status === 0, `mount <dir> 退出码 0（status=${mdir.status}；stderr=${(mdir.stderr || '').slice(0, 200)}）`);
    const mlines = mdir.stdout.split(String.fromCharCode(10)).filter((l) => l.startsWith('mount '));
    ok(
      mlines.length >= 2 && mlines.some((l) => l.includes('bare.js')) && mlines.some((l) => l.includes('live.js')),
      `mount <dir> 覆盖目录下**全部**已抽取文件（${mlines.length} 个，含 bare/live）`,
    );
    ok(bytes(bare) === bareBefore && bytes(live) === liveBytesCli, '批量登记后，两个代码文件字节级不变');

    // ---- 12. 真实登记表形状（人要看要改，格式必须稳）----
    const txt = bytes(regPath);
    ok(txt.includes(`"codemap-shell": ${SHELL_PROTOCOL_VERSION}`) && txt.includes('"framework"') && txt.includes('"files"'), '表头三件齐（协议版本/框架哈希/files）');
    ok(/"path":\s*"bare\.js"/.test(txt), 'entry 用相对路径（人一眼看得懂）');
    ok(parseShellBlock(bytes(bare)) === null, '代码文件头**没有**任何 codemap-shell 注释——v2 的取消项');
    ok(/"note":/.test(txt), '表里带一句人读的说明（防"这是谁写的、干什么用"失忆）');

    const listed = run('shell', 'list', 'src');
    ok(listed.status === 0 && listed.stdout.includes(SHELL_REGISTRY_FILE) && /纳管 \d+ 个文件/.test(listed.stdout), `shell list 报得出这张表管了几个文件（实得 ${(listed.stdout || listed.stderr).slice(0, 120)}）`);

    // strip：还原为无 shell 的 CLI 入口（--all＝登记表里的文件；--dry-run 一个字节都不写）
    const stripDry = run('shell', 'strip', '--all', '--dry-run');
    ok(stripDry.status === 0 && stripDry.stdout.includes('壳还原') && stripDry.stdout.includes('预演'), `CLI shell strip --all --dry-run 走得通（${(stripDry.stdout || stripDry.stderr).slice(0, 90)}）`);
    ok(bytes(live) === liveBytesCli && bytes(bare) === bareBefore, 'strip 预演后代码文件同样一字未改');

    // close：收尾一条命令（壳核验＋约束闸＋编号预演＋库↔码对账，只读）
    const closeOut = run('close', 'src/live.js');
    ok(closeOut.status === 0 && /收尾 · \d+ 文件/.test(closeOut.stdout), `close 一条命令能跑（${(closeOut.stdout || closeOut.stderr).slice(0, 90)}）`);
    ok(/壳：ok \d+/.test(closeOut.stdout) && /闸：进闸 \d+/.test(closeOut.stdout) && /编号：待改 \d+/.test(closeOut.stdout) && /库↔码：/.test(closeOut.stdout), 'close 印出四行：壳／闸／编号／库↔码');
    ok(/收口干净|next /.test(closeOut.stdout), 'close 给结论或下一步');
    // 「备注」行（2026-10-27 深夜）：正文待补不为 0 就不算收口干净——这一行是 C1 第三源「备注齐」的工具化
    ok(/备注：正文待补 \d+\/\d+ 条/.test(closeOut.stdout), `close 印出「备注：正文待补 N/M」（${(closeOut.stdout.match(/备注：[^\n]*/) ?? ['无'])[0].slice(0, 60)}）`);
    const bodiesOut = run('shell', 'bodies');
    ok(bodiesOut.status === 0 && /正文待补 · \d+\/\d+ 条申报约束没有正文/.test(bodiesOut.stdout), `shell bodies 列待补清单（${(bodiesOut.stdout || bodiesOut.stderr).slice(0, 70)}）`);
    ok(/restate/.test(bodiesOut.stdout), 'bodies 给出"怎么补"的命令（constraints restate）');
    ok(bytes(live) === liveBytesCli, 'close 只读：代码文件没被动过');

    // hotspots：覆盖率该往哪儿补（只列不写）
    const hot = run('shell', 'hotspots', '--limit', '3');
    ok(hot.status === 0 && /标注热点/.test(hot.stdout), `hotspots 列得出热点（${(hot.stdout || hot.stderr).slice(0, 80)}）`);
    ok(/不追全量|别为数字刷标注/.test(hot.stdout), 'hotspots 明确"只补热点、不追全量"');

    const um2 = run('shell', 'unmount', 'src');
    ok(um2.status === 0 && um2.stdout.includes('unregistered'), 'unmount <dir> 也可逆（只删条目）');
    ok(bytes(bare) === bareBefore, 'unmount 后 bare.js 仍然一字未改');
    ok(shellRegisteredFiles(src).paths.length === 0, 'unmount <dir> 把表清空（不剩幽灵条目）');

    const empty = run('shell', 'mount', 'docs');
    ok(empty.status === 1, `非代码目录退出码 1（实际 ${empty.status}）`);
    ok(/目录里没有已抽取的代码文件/.test(empty.stderr) && !/EISDIR/.test(empty.stderr + empty.stdout), '非代码目录：一句人话，不再 EISDIR stack');
  }
} finally {
  // K511：临时 sqlite 的 WAL 句柄在 Windows 释放有延迟——先 close 再带重试地删，裸 rmSync 会撞 EBUSY 并盖掉 try 里的真错
  db?.close?.();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    console.error(`⚠ 清理临时目录失败（不影响断言结果）：${e?.message ?? e}`);
  }
}

console.log(`✔ shell smoke: ${passed} assertions · 框架表/登记表 mount-check-收窄-sync-import 幂等/v1 残留/坏 JSON/CLI 全通`);

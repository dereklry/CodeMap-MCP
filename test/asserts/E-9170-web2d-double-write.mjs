// 断言 E-9170 · M10(web2d/index.html:1101)：双写镜像——同一坐标(nx,ny)同时写 DOM（看到的）
// 与 POS（存下的），漏一处＝看到与存到不一致（L1 事故 E-6633 同源）。
// 判据（文本级，不用浏览器）：bindDrag 体内 `el.style.transform = …nx…ny…` 与
// `POS[… ] = { x: nx, y: ny }` 必须同时在场，且用的是同一对变量。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAssert } from './_h.mjs';

const bindDragBody = (html) => {
  const m = /\nfunction bindDrag\s*\(/.exec(html);
  if (!m) return '';
  const start = m.index;
  const end = html.indexOf('\n}\n', start);
  return html.slice(start, end < 0 ? start + 4000 : end);
};

const check = (body) => {
  const domWrite = /style\.transform\s*=\s*[`'"][^`'"]*\$\{nx\}px,\s*\$\{ny\}px/.test(body);
  const posWrite = /POS\[[^\]]+\]\s*=\s*\{\s*x:\s*nx,\s*y:\s*ny\s*\}/.test(body);
  return [body.length > 100, domWrite, posWrite];
};

runAssert(
  'E-9170 双写两处同步',
  () => check(bindDragBody(readFileSync(join(process.cwd(), 'web2d', 'index.html'), 'utf8'))),
  () => {
    // 违例样本：只写了 DOM，漏了 POS（看到的动了、存下的没动）
    const broken = `
function bindDrag(el){
  const move = (e2) => {
    const nx = 1, ny = 2;
    el.style.transform = \`translate(\${nx}px, \${ny}px)\`;
  };
}`;
    return check(broken);
  },
);

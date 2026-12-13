// 断言 E-9171 · M16(web2d/index.html:1136)：模式类名协议——body.move-mode/anchor-mode/edit-mode
// 与 CSS 选择器成对，改名必须两边同步（跨语言，编译器不检查）。
// 判据（文本级，不用浏览器）：JS 里 toggle 的每一个 `*-mode` 类，CSS 里都有一条 `body.<类>` 规则；
// 反向也查——CSS 里出现 `body.*-mode` 却没有任何 JS 在开关它，同样是"只改了一边"。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAssert } from './_h.mjs';

const jsModes = (html) => new Set([...html.matchAll(/classList\.toggle\(\s*'([\w-]+-mode)'/g)].map((m) => m[1]));
const cssModes = (html) => new Set([...html.matchAll(/body\.([\w-]+-mode)\b/g)].map((m) => m[1]));

const check = (html) => {
  const js = jsModes(html);
  const css = cssModes(html);
  const missingCss = [...js].filter((c) => !css.has(c));
  const missingJs = [...css].filter((c) => !js.has(c));
  return [js.size >= 3, missingCss.length === 0, missingJs.length === 0];
};

runAssert(
  'E-9171 模式类名两侧成对',
  () => check(readFileSync(join(process.cwd(), 'web2d', 'index.html'), 'utf8')),
  () => {
    // 违例样本：JS 多了一个 ghost-mode，CSS 没跟上（改名只改一边）
    const broken = `
      document.body.classList.toggle('move-mode', a);
      document.body.classList.toggle('ghost-mode', a);
      body.move-mode .card{cursor:grab}
    `;
    return check(broken);
  },
);

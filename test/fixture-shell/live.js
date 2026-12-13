'use strict';
// 壳冒烟夹具：故意埋了 @ctl 标注行（bare.js 同结构但无标注）
// v3 语法：// @ctl <类别> <E号|-> <这一行的角色> · <命令> @ctl-end
let POS = { x: 0, y: 0 };
let EDIT_ON = false;
let EDIT_OFF = false;

export function pickTop(items) {
  items.sort((a, b) => a.score - b.score);
  // @ctl M05 - 入选排序 · codemap shell why live.js @ctl-end
  return items.slice(0, 3);
}

export function setMode(d) {
  EDIT_ON = d === 'on';
  EDIT_OFF = d === 'off';
}

export function guardA() {
  if (EDIT_ON) return 1;
  return 0;
}

export function move(nx, ny) {
  POS.x = nx;
  // @ctl M10 - 双写 · codemap shell why live.js @ctl-end
  const el = getEl();
  el.style.left = nx + 'px';
}

// @ctl M99 - 框架外 · codemap shell why live.js @ctl-end

// @ctl M16 - JS类名 · codemap shell why live.js @ctl-end
export function ghost() {
  const el = getEl();
  el.classList = { add: () => {} };
  el.classList.add('ghost-mode');
}

// @ctl M12 - 单飞 · codemap shell why live.js @ctl-end
function getEl() {
  return { style: {} };
}

// @ctl M05 - 缺结束 · codemap shell why live.js
// @ctl:M05 旧 v2 语法示例 · bind:items

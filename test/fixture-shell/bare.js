'use strict';
// 无标注的同构夹具：check 应只报"结构事实"，一条标注都没有
let POS = { x: 0, y: 0 };
let EDIT_ON = false;
let EDIT_OFF = false;

export function pickTop(items) {
  items.sort((a, b) => a.score - b.score);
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
  const el = getEl();
  el.style.left = nx + 'px';
}

function getEl() {
  return { style: {} };
}

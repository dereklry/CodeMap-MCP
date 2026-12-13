/**
 * 链模型样本（extract smoke 用）。
 * 形状照本仓 web2d 的锚点链：一个符号写终点，另一个符号调它，第三个符号在事件回调里触发它。
 */
export const CACHE = {};

export function saveCache(): void {
  try {
    localStorage.setItem('fixture:key', JSON.stringify(CACHE));
  } catch {
    /* 忽略：测试只看形状 */
  }
}

export function touchCache(): void {
  saveCache();
}

export function bindCache(): void {
  document.addEventListener('click', () => {
    touchCache();
  });
}

/** 只有一个点、没人走它：不该成链（单点不成链） */
export function shoutOnce(): void {
  console.log('standalone');
}

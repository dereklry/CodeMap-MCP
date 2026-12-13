// 抽取测试夹具：a.ts 与 sub/b.ts 跨目录 import
export function alpha(x: number): number {
  return x * 2;
}

export interface AlphaOptions {
  retries: number;
}

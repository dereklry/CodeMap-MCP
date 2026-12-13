import { pickTop as top } from './sort';

/** 别名导入：本地名 top 指向 pickTop；名字解析按声明解析，不靠名字猜 */
export function useAlias(xs: string[], n: number): string[] {
  return top(xs, n);
}

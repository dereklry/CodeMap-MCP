import * as sort from './sort';

/** namespace 导入：词法只看到 sort，连不上 pickTop；名字解析补边 */
export function useNs(xs: string[], n: number): string[] {
  return sort.pickTop(xs, n);
}

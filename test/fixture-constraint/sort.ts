/** 必须先排序再截断：截断取的是排序后的前 N 条，顺序错了入选集合会变 */
export function pickTop(xs: string[], n: number): string[] {
  const sorted = [...xs].sort((a, b) => a.localeCompare(b));
  return sorted.slice(0, n);
}

export interface Opts {
  maxFiles?: number;
  expectedVersion?: number;
}

export function bump(db: { prepare: (sql: string) => { run: (v: unknown) => void } }, ver: number, expectedVersion: number): void {
  if (ver !== expectedVersion) throw new Error('version_conflict');
  db.prepare('INSERT OR IGNORE INTO t (a) VALUES (?)').run(ver);
}

/** 返回值必须保持顺序：下面按第一个元素展示，顺序错了展示就错 */
export function useTop(xs: string[], n: number): { first: string | null; rest: string[] } {
  const top = pickTop(xs, n);
  return { first: top[0] ?? null, rest: top.slice(1) };
}

function firstOf(xs: string[]): string | null {
  return xs[0] ?? null;
}

/** 经 helper 取首项：间接依赖 pickTop 的顺序 */
export function useTopIndirect(xs: string[], n: number): string | null {
  const top = pickTop(xs, n);
  return firstOf(top);
}

function viaOne(xs: string[]): string | null {
  return firstOf(xs);
}

/** 两跳：pickTop → viaOne → firstOf → xs[0] */
export function useTopDeep(xs: string[], n: number): string | null {
  const top = pickTop(xs, n);
  return viaOne(top);
}

/** 调用方必须先保证 xs 非空，否则这里返回空串（跨文件契约示例） */
export function headOf(xs: string[]): string {
  return xs.length ? xs[0]! : '';
}

export function useHead(xs: string[]): string {
  return headOf(xs);
}

/** 违反契约：传空数组 */
export function useHeadEmpty(): string {
  return headOf([]);
}

/** 满足契约：传非空字面量 */
export function useHeadOk(): string {
  return headOf(['a']);
}

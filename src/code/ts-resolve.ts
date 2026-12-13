/**
 * 名字解析（TS）：用 TypeScript 的 **type checker** 把调用点解析到"声明在哪个文件哪一行"，
 * 再映射回元素 key（`file#name`）。补的是词法抽取做不到的三类：
 *
 *   1. namespace 导入：`import * as m from './x'; m.foo()`（词法只看到 `m`）
 *   2. 方法调用：`svc.upsert(...)` / `this.foo()`（词法只认裸标识符）
 *   3. 别名与再导出：`import { foo as bar }`、`export { x } from './y'`（词法只按本地名猜）
 *
 * 只产出"确实解析到本项目符号"的边；解析不到（第三方包、动态属性）一律不猜。
 */

import path from 'node:path';
import ts from 'typescript';

export interface ResolvedCall {
  /** 调用方符号 key（`file#name`） */
  fromKey: string;
  /** 目标符号 key（`file#name`） */
  toKey: string;
  /** 调用点行号（1-based，便于人工复核） */
  line: number;
}

export interface ResolveResult {
  calls: ResolvedCall[];
  /** 解析器看到的调用点数（含解析失败的），用来算召回 */
  seen: number;
}

/**
 * @param root 项目绝对根
 * @param files 相对根的文件列表（只解析这些源文件里出现的调用）
 * @param keyByFileLine `文件:行` → 元素 key（抽取侧建好的符号位置表）
 */
export function resolveCalls(root: string, files: string[], keyByFileLine: Map<string, string>): ResolveResult {
  const abs = files.map((f) => path.resolve(root, f));
  const fileSet = new Set(files.map((f) => f.replace(/\\/g, '/')));
  const absSet = new Set(abs);
  const options: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.Preserve,
    esModuleInterop: true,
    types: [],
    lib: ['lib.es2022.d.ts'],
  };
  const host = ts.createCompilerHost(options);
  // 关键：只解析**相对源码导入**，不去 node_modules 里找类型（那会把 @mcp sdk 的 .d.ts 全编译进来，300 文件就要 2 分钟）
  host.resolveModuleNames = (names, containingFile) =>
    names.map((n) => {
      if (!n.startsWith('.')) return undefined;
      const base = path.resolve(path.dirname(containingFile), n);
      const cands = [
        base,
        base.replace(/\.(m?js|jsx)$/, '.ts'),
        base.replace(/\.(m?js|jsx)$/, '.tsx'),
        base + '.ts',
        base + '.tsx',
        base + '.js',
        base + '.mjs',
        base + '/index.ts',
        base + '/index.tsx',
        base + '/index.js',
      ];
      const hit = cands.find((c) => absSet.has(c));
      return hit ? { resolvedFileName: hit, extension: path.extname(hit) } : undefined;
    });
  const program = ts.createProgram(abs, options, host);
  const checker = program.getTypeChecker();
  const relOf = (fileName: string): string => path.relative(root, fileName).replace(/\\/g, '/');
  const lineOf = (sf: ts.SourceFile, pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const out: ResolvedCall[] = [];
  const seenEdges = new Set<string>();
  let seen = 0;

  const enclosingKey = (node: ts.Node, sf: ts.SourceFile, rel: string): string | null => {
    let cur: ts.Node | undefined = node;
    while (cur) {
      const k = keyByFileLine.get(`${rel}:${lineOf(sf, cur.getStart(sf))}`);
      if (k) return k;
      cur = cur.parent;
    }
    return null;
  };

  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf.fileName);
    if (!fileSet.has(rel)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        seen++;
        const expr = node.expression;
        let sym = checker.getSymbolAtLocation(expr);
        if (sym && sym.flags & ts.SymbolFlags.Alias) {
          try {
            sym = checker.getAliasedSymbol(sym);
          } catch {
            /* 解析失败就放弃这条 */
          }
        }
        const decl = sym?.declarations?.[0];
        if (decl) {
          const dsf = decl.getSourceFile();
          const drel = relOf(dsf.fileName);
          const dline = lineOf(dsf, decl.getStart(dsf));
          const toKey = keyByFileLine.get(`${drel}:${dline}`);
          const fromKey = enclosingKey(node, sf, rel);
          if (toKey && fromKey && toKey !== fromKey) {
            const id = `${fromKey}|${toKey}`;
            if (!seenEdges.has(id)) {
              seenEdges.add(id);
              out.push({ fromKey, toKey, line: lineOf(sf, node.getStart(sf)) });
            }
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(sf);
  }
  return { calls: out, seen };
}

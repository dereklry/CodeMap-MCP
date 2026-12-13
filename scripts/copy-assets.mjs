/** 构建后把 schema.sql 拷进 dist（照 codegraph 的 copy-assets 纪律：新 SQL 不拷就不发布） */
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const from = join(root, '..', 'src', 'store', 'schema.sql');
const to = join(root, '..', 'dist', 'store', 'schema.sql');
mkdirSync(dirname(to), { recursive: true });
cpSync(from, to);
console.log(`[copy-assets] schema.sql -> ${to}`);

import assert from 'node:assert/strict';

// 顺序断言：pickTop 返回按字典序
assert.deepEqual(pickTop(['b', 'a'], 2), ['a', 'b']);

// 仅引用（不断言）：这条不算断言级覆盖
void pickTop;

// 契约断言：空入参时返回空串（覆盖 useHeadEmpty 这个违反契约的调用点）
assert.equal(useHeadEmpty(), '');

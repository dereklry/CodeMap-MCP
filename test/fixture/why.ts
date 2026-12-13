/**
 * 注释入库与编号回链的样本（extract smoke 用）。
 * 六种形态来自 2026-10-23 真库实测：宽匹配 6 连 4 假，这里把假形态钉成回归闸。
 */

/** 事件批次（P3）：一次抽取＝一条摘要 */
export function realRef(): void {}

/** 编号回链：注释里写出的约束编号（`D5`／`P4`／`R16`…）只认标注式 */
export function backtickEnum(): void {}

/** 边界用 \b（中文不算 word，「见 D5」这类写法能命中） */
export function quotedInBrackets(): void {}

/** 表格里的编号是示例：| **D5** | 决策 | 选项 | 建议 | */
export function markdownTable(): void {}

/** 同一段里两个编号（D5、P3）＝枚举，不认 */
export function twoTokens(): void {}

/** Scope：范围先于抽取（R99）。库里查无此号，只该进 anchor_miss */
export function missingAnchor(): void {}

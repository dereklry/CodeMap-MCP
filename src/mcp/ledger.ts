/**
 * 会话级预算账本（E-2472）。
 *
 * MCP 进程内累计每次工具返回的字数（≈ 一个 DSH 会话的取数量），
 * 达到 60% 起在返回尾追加一行提示，并按比例**自动降档**后续调用的默认预算：
 *   <60%  → 1×
 *   <80%  → 0.6×
 *   <95%  → 0.35×
 *   ≥95%  → 0.2×（并提示停手）
 *
 * 边界：MCP 子进程由 DSH 拉起/重连，进程重启即清零；多 DSH 会话共享同一进程时会合并计数
 *（比"每会话一份"更保守，不会漏报超支）。
 */

export class BudgetLedger {
  private used = 0;
  private calls = 0;
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = Math.max(1000, Math.floor(cap));
  }

  charge(chars: number): void {
    this.used += Math.max(0, Math.floor(chars));
    this.calls++;
  }

  get spent(): number {
    return this.used;
  }

  get budgetCap(): number {
    return this.cap;
  }

  ratio(): number {
    return this.used / this.cap;
  }

  /** 后续调用的默认预算乘数（单调不增） */
  factor(): number {
    const r = this.ratio();
    if (r < 0.6) return 1;
    if (r < 0.8) return 0.6;
    if (r < 0.95) return 0.35;
    return 0.2;
  }

  /** 60% 起每次返回追加一行；未到阈值返回 null */
  note(): string | null {
    const r = this.ratio();
    if (r < 0.6) return null;
    const pct = Math.round(r * 100);
    const advice =
      r < 0.8 ? '已降档 0.6×' : r < 0.95 ? '已降档 0.35×' : '已降到 0.2×：缩小 include / 停手';
    return `会话预算 ${this.used}/${this.cap}（${pct}%）· ${advice}`;
  }

  /** 一行状态（self_check 用） */
  line(): string {
    return `session ${this.used}/${this.cap}（${Math.round(this.ratio() * 100)}%）· calls ${this.calls}`;
  }
}

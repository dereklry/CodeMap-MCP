import { alpha, type AlphaOptions } from '../a.js';

export class Beta {
  constructor(private readonly opts: AlphaOptions) {}

  run(): number {
    return alpha(this.opts.retries);
  }
}

export const betaName = 'beta';

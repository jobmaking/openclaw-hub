/* Estimate text growth, without disclosing its content. No gateway changes, token IDs, network calls or
 * retention of message content. Start at the first fragment; it is not timed. */
(function (root) {
  'use strict';
  const WINDOW_MS = 4000, STALL_MS = 4000, MIN_MS = 300;
  const east = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const letter = /[\p{L}\p{N}\p{M}]/u;
  const space = /\s/u;
  const estimate = text => {
    // Approximation across tokenizers: roughly four alphanumeric characters per
    // token for Latin prose, more for punctuation, and ~one per CJK character.
    let total = 0;
    for (const c of text) total += space.test(c) ? 0.13 : east.test(c) ? 1 : letter.test(c) ? 0.27 : 0.78;
    return total;
  };
  class StreamPace {
    constructor(clock = () => performance.now()) { this.clock = clock; this.clear(); }
    clear() { this.run = null; this.first = this.last = null; this.points = []; this.units = 0; this.totalMs = 0; this.totalUnits = 0; }
    sample() {
      const a = this.points[0], b = this.points.at(-1);
      if (!a || b.at - a.at < MIN_MS || b.units - a.units < 3) return null;
      return (b.units - a.units) * 1000 / (b.at - a.at);
    }
    live() { return this.last === null || this.clock() - this.last > STALL_MS ? null : this.sample(); }
    boundary(run) {
      if (!this.run || run !== this.run) return;
      const elapsed = this.last - this.first;
      if (elapsed >= MIN_MS && this.units >= 3) { this.totalMs += elapsed; this.totalUnits += this.units; }
      this.first = this.last = null; this.points = []; this.units = 0;
    }
    push(run, added, rewrite) {
      const units = typeof added === 'string' && added.trim() ? estimate(added) : 0;
      return this.pushUnits(run, units, rewrite);
    }
    pushUnits(run, units, rewrite = false) {
      if (!run) return false;
      if (run !== this.run) { this.clear(); this.run = run; }
      if (rewrite) { this.first = this.last = null; this.points = []; this.units = 0; }
      if (!Number.isFinite(units) || units <= 0 || units > 65536 || rewrite) return false;
      const at = this.clock();
      if (this.last !== null && at - this.last > STALL_MS) this.boundary(run);
      if (this.first === null) this.first = at;
      else this.units += units;
      this.last = at;
      this.points.push({at, units:this.units});
      while (this.points.length > 1 && (this.points[1].at <= at - WINDOW_MS || this.points.length > 240)) this.points.shift();
      return true;
    }
    finish(run) {
      if (!this.run || run !== this.run) return null;
      this.boundary(run);
      const value = this.totalMs ? this.totalUnits * 1000 / this.totalMs : null;
      this.clear();
      return value;
    }
  }
  if (typeof module !== 'undefined') module.exports = { StreamPace, estimate };
  else root.HubStreamPace = StreamPace;
})(globalThis);

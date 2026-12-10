/* ==========================================================================
   GAMBIT · Stockfish 10 bridge (asm.js worker, plain UCI)
   Single-threaded, no SharedArrayBuffer, so it also runs on static hosting.
   Ten levels map onto Skill Level + search depth.
   ========================================================================== */

const WORKER_URL = new URL('../vendor/sf-lite/stockfish.js', import.meta.url);

/** Ten levels, from casual to grandmaster. */
export const LEVELS = [
  { level: 1, name: '新手', tag: '刚学会规则', skill: 0, depth: 1 },
  { level: 2, name: '入门', tag: '只看眼前一步', skill: 2, depth: 2 },
  { level: 3, name: '业余', tag: '约 1200 Elo', skill: 4, depth: 3 },
  { level: 4, name: '熟练', tag: '约 1500 Elo', skill: 7, depth: 4 },
  { level: 5, name: '中级', tag: '约 1750 Elo', skill: 10, depth: 4 },
  { level: 6, name: '高级', tag: '约 2000 Elo', skill: 13, depth: 5 },
  { level: 7, name: '专家', tag: '约 2200 Elo', skill: 16, depth: 6 },
  { level: 8, name: '大师', tag: '约 2400 Elo', skill: 18, depth: 8 },
  { level: 9, name: '特级大师', tag: '约 2650 Elo', skill: 19, depth: 10 },
  { level: 10, name: '特技大师', tag: '满血 Stockfish', skill: 20, depth: 12 },
];

export function levelInfo(level) {
  return LEVELS.find((item) => item.level === Number(level)) || LEVELS[4];
}

export function clampLevel(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.min(10, Math.max(1, Math.round(n)));
}

function parseInfo(line) {
  const depth = line.match(/\bdepth\s+(\d+)/);
  const cp = line.match(/\bscore\s+cp\s+(-?\d+)/);
  const mate = line.match(/\bscore\s+mate\s+(-?\d+)/);
  const pv = line.match(/\bpv\s+(.+)$/);
  const multipv = line.match(/\bmultipv\s+(\d+)/);
  if (!cp && !mate) return null;
  return {
    depth: depth ? Number(depth[1]) : 0,
    multipv: multipv ? Number(multipv[1]) : 1,
    cp: cp ? Number(cp[1]) : null,
    mate: mate ? Number(mate[1]) : null,
    pv: pv ? pv[1].trim().split(/\s+/) : [],
  };
}

class StockfishBridge {
  constructor() {
    this.worker = null;
    this.readyPromise = null;
    this.broken = false;
    this.searching = null;
    this.seq = 0;
    this.skill = null;
    this.multiPv = null;
  }

  init() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        this.broken = true;
        if (!settled) {
          settled = true;
          reject(new Error('引擎加载超时'));
        }
      }, 30000);
      try {
        this.worker = new Worker(WORKER_URL);
      } catch (error) {
        clearTimeout(timer);
        this.broken = true;
        reject(error);
        return;
      }
      this.worker.onmessage = (event) => {
        const line = String(event.data || '');
        if (!settled && line.includes('uciok')) {
          settled = true;
          clearTimeout(timer);
          resolve(this);
        }
        this._handleLine(line);
      };
      this.worker.onerror = (event) => {
        this.broken = true;
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error(event?.message || '引擎线程异常'));
        }
        if (this.searching) {
          this.searching.resolve({ bestmove: null, lines: [] });
          this.searching = null;
        }
      };
      this.worker.postMessage('uci');
    });
    return this.readyPromise;
  }

  _handleLine(line) {
    const search = this.searching;
    if (!search) return;
    // Lines from a stopped search must never leak into the next one.
    if (search.token !== this.seq) return;
    if (line.startsWith('info ') && line.includes(' score ')) {
      const parsed = parseInfo(line);
      if (parsed) search.lines.push(parsed);
      return;
    }
    if (line.startsWith('bestmove')) {
      const parts = line.split(/\s+/);
      const bestmove = parts[1] && parts[1] !== '(none)' ? parts[1] : null;
      this.searching = null;
      search.resolve({ bestmove, ponder: parts[3] || null, lines: dedupe(search.lines) });
    }
  }

  async _ensure() {
    if (this.broken) throw new Error('引擎不可用');
    return this.init();
  }

  async search(fen, { level = 5, depth = 0, multiPv = 1, fresh = false } = {}) {
    await this._ensure();
    // Finish the previous search first, otherwise its bestmove would resolve
    // this promise with the wrong position's move.
    if (this.searching) {
      this.stop();
      for (let i = 0; i < 16 && this.searching; i += 1) {
        await new Promise((r) => setTimeout(r, 40));
      }
      this.searching = null;
    }
    const info = levelInfo(level);
    const targetDepth = depth || info.depth;
    const worker = this.worker;

    if (this.multiPv !== multiPv) {
      this.multiPv = multiPv;
      worker.postMessage(`setoption name MultiPV value ${multiPv}`);
    }
    if (this.skill !== info.skill) {
      this.skill = info.skill;
      worker.postMessage(`setoption name Skill Level value ${info.skill}`);
    }
    // A clean hash makes analysis reproducible. In a live game it only costs
    // time, so we clear it for review analysis and skip it while playing.
    if (fresh) worker.postMessage('ucinewgame');
    worker.postMessage(`position fen ${fen}`);

    return new Promise((resolve) => {
      const budget = Math.min(8000, Math.max(4000, targetDepth * 500));
      const timer = setTimeout(() => {
        if (!this.searching) return;
        const current = this.searching;
        this.searching = null;
        this.stop();
        current.resolve({ bestmove: null, lines: dedupe(current.lines) });
      }, budget);
      this.seq += 1;
      this.searching = {
        token: this.seq,
        lines: [],
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
      };
      worker.postMessage(`go depth ${targetDepth}`);
    });
  }

  stop() {
    try {
      this.worker?.postMessage('stop');
    } catch {
      // Ignore.
    }
  }

  quit() {
    try {
      this.worker?.postMessage('quit');
      this.worker?.terminate();
    } catch {
      // Ignore.
    }
    this.worker = null;
    this.readyPromise = null;
  }
}

function dedupe(lines) {
  const best = new Map();
  for (const line of lines) {
    const key = line.multipv || 1;
    const prev = best.get(key);
    if (!prev || line.depth >= prev.depth) best.set(key, line);
  }
  return [...best.values()].sort((a, b) => (a.multipv || 1) - (b.multipv || 1));
}

export const stockfish = new StockfishBridge();

/** Warm the worker up in the background; failures are non-fatal. */
export function warmUpStockfish() {
  return stockfish.init().catch(() => null);
}

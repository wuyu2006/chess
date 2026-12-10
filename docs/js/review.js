/* ==========================================================================
   GAMBIT · review studio
   Post-game board, PGN/FEN, Stockfish replay analysis and video export.
   Everything is drawn into one canvas so the recording is pixel-identical to
   what the player sees.
   ========================================================================== */

import { Chess } from '../vendor/chess.js';
import { stockfish } from './engine-sf.js';

const PIECE_GLYPH = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};
const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RATIOS = {
  square: { w: 880, h: 880 },
  vertical: { w: 720, h: 1280 },
  wide: { w: 1280, h: 720 },
};
const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function fmtEval(cp, mate) {
  if (mate !== null && mate !== undefined) return `#${mate > 0 ? '' : '-'}${Math.abs(mate)}`;
  if (cp === null || cp === undefined) return '0.00';
  const pawns = cp / 100;
  return `${pawns > 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

export class ReviewStudio {
  constructor({ onToast } = {}) {
    this.onToast = onToast || (() => {});
    this.root = document.getElementById('reviewOverlay');
    if (!this.root) return;
    this.canvas = document.getElementById('reviewCanvas');
    this.ctx = this.canvas.getContext('2d');
    this.game = new Chess();
    this.startFen = new Chess().fen();
    this.frames = [{ fen: this.startFen, san: null, from: null, to: null, color: null }];
    this.index = 0;
    this.evals = [];
    this.playing = false;
    this.playTimer = null;
    this.speed = 950;
    this.ratio = 'square';
    this.cinema = true;
    this.captions = true;
    this.camera = { scale: 1, x: 0.5, y: 0.5 };
    this.cameraTarget = { scale: 1, x: 0.5, y: 0.5 };
    this.recorder = null;
    this.recording = false;
    this.recordMode = 'full';
    this._raf = 0;
    this.sprites = {};
    this._loadSprites();
    this._bind();
  }

  _loadSprites() {
    const base = new URL('../assets/pieces/', import.meta.url);
    for (const color of ['w', 'b']) {
      for (const type of ['k', 'q', 'r', 'b', 'n', 'p']) {
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (this.isOpen()) this._draw();
        };
        img.src = `${base}${color}_${type}.webp`;
        this.sprites[`${color}_${type}`] = img;
      }
    }
  }

  /* ---------------------------------------------------------------- setup */

  _bind() {
    const $ = (id) => document.getElementById(id);
    this.els = {
      badge: $('rvTurnBadge'),
      progress: $('rvProgress')?.querySelector('i'),
      evalFill: $('rvEvalFill'),
      evalText: $('rvEvalText'),
      moveList: $('rvMoveList'),
      fen: $('rvFen'),
      pgn: $('rvPgn'),
      stats: $('rvStats'),
      recStatus: $('rvRecStatus'),
      preview: $('rvPreview'),
      download: $('rvDownload'),
      videoMode: $('rvVideoMode'),
      videoRatio: $('rvVideoRatio'),
      cinema: $('rvCinema'),
      captions: $('rvCaptions'),
      playBtn: $('rvPlay'),
    };

    $('rvCloseBtn')?.addEventListener('click', () => this.close());
    $('rvFirst')?.addEventListener('click', () => this.goTo(0));
    $('rvPrev')?.addEventListener('click', () => this.goTo(this.index - 1));
    $('rvNext')?.addEventListener('click', () => this.goTo(this.index + 1));
    $('rvLast')?.addEventListener('click', () => this.goTo(this.frames.length - 1));
    $('rvPlay')?.addEventListener('click', () => this.togglePlay());
    $('rvSpeed')?.addEventListener('change', (event) => {
      this.speed = Number(event.target.value) || 950;
      if (this.playing) this._restartPlayback();
    });
    $('rvAnalyzeBtn')?.addEventListener('click', () => this.analyzeAll());
    $('rvCopyFen')?.addEventListener('click', () => this._copy(this.els.fen?.value || '', 'FEN 已复制'));
    $('rvCopyPgn')?.addEventListener('click', () => this._copy(this.els.pgn?.value || '', 'PGN 已复制'));
    $('rvLoadFen')?.addEventListener('click', () => this.loadFen(this.els.fen?.value || ''));
    $('rvLoadPgn')?.addEventListener('click', () => this.loadPgn(this.els.pgn?.value || ''));
    $('rvRecordBtn')?.addEventListener('click', () => this._openVideoTab());
    $('rvStartRecord')?.addEventListener('click', () => this.startRecording());

    this.root.querySelectorAll('[data-rvtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.root.querySelectorAll('[data-rvtab]').forEach((b) => b.classList.toggle('active', b === btn));
        this.root.querySelectorAll('[data-rvpanel]').forEach((panel) => {
          panel.classList.toggle('hidden', panel.dataset.rvpanel !== btn.dataset.rvtab);
        });
      });
    });

    this.els.videoRatio?.addEventListener('change', () => {
      this.ratio = this.els.videoRatio.value;
      this._resizeCanvas();
    });
    this.els.cinema?.addEventListener('change', () => {
      this.cinema = this.els.cinema.checked;
      this._draw();
    });
    this.els.captions?.addEventListener('change', () => {
      this.captions = this.els.captions.checked;
      this._draw();
    });

    window.addEventListener('keydown', (event) => {
      if (!this.isOpen()) return;
      if (event.key === 'ArrowLeft') this.goTo(this.index - 1);
      if (event.key === 'ArrowRight') this.goTo(this.index + 1);
      if (event.key === 'Escape') this.close();
    });

    this._resizeCanvas();
    this._loop();
  }

  _resizeCanvas() {
    const size = RATIOS[this.ratio] || RATIOS.square;
    this.canvas.width = size.w;
    this.canvas.height = size.h;
    this._draw();
  }

  isOpen() {
    return this.root?.classList.contains('open');
  }

  /** Jump to one of the side tabs: moves / data / video. */
  showTab(name) {
    this.root?.querySelectorAll('[data-rvtab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.rvtab === name);
    });
    this.root?.querySelectorAll('[data-rvpanel]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.rvpanel !== name);
    });
  }

  /** Open the data tab and put the cursor in the FEN box. */
  promptImport() {
    this.showTab('data');
    const field = this.els.fen;
    if (field) {
      field.focus();
      field.select?.();
    }
  }

  /* ---------------------------------------------------------------- data */

  open({ startFen, history } = {}) {
    this.startFen = startFen || new Chess().fen();
    this.frames = [{ fen: this.startFen, san: null, from: null, to: null, color: null }];
    this.evals = [];
    try {
      const walker = new Chess(this.startFen);
      for (const entry of history || []) {
        const san = typeof entry === 'string' ? entry : entry.san;
        const applied = walker.move(san);
        if (!applied) break;
        this.frames.push({
          fen: walker.fen(),
          san: applied.san,
          from: applied.from,
          to: applied.to,
          color: applied.color,
          captured: applied.captured || null,
        });
      }
    } catch (error) {
      console.warn('review: bad history', error);
    }
    this.index = this.frames.length - 1;
    this.stopPlayback();
    this.root.classList.add('open');
    this.root.setAttribute('aria-hidden', 'false');
    this.renderMoveList();
    this.syncData();
    this._draw();
  }

  close() {
    this.stopPlayback();
    this.root?.classList.remove('open');
    this.root?.setAttribute('aria-hidden', 'true');
  }

  goTo(index) {
    const next = Math.max(0, Math.min(this.frames.length - 1, index));
    this.index = next;
    this._updateCamera(true);
    this._draw();
    this._syncControls();
  }

  _syncControls() {
    const frame = this.frames[this.index];
    if (this.els.badge) {
      this.els.badge.textContent = frame?.san
        ? `${Math.ceil(this.index / 2)}. ${frame.san}`
        : '开局';
    }
    if (this.els.progress) {
      const pct = this.frames.length > 1 ? (this.index / (this.frames.length - 1)) * 100 : 0;
      this.els.progress.style.width = `${pct}%`;
    }
    const value = this.evals[this.index];
    if (value) {
      const white = this._whiteEval(value) ?? 0;
      const pct = Math.max(2, Math.min(98, 50 + (white / 800) * 48));
      if (this.els.evalFill) this.els.evalFill.style.width = `${pct}%`;
      if (this.els.evalText) this.els.evalText.textContent = fmtEval(Math.round(white), null);
    } else if (this.els.evalText) {
      this.els.evalText.textContent = '—';
    }
    this.els.moveList?.querySelectorAll('.rv-move').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.index) === this.index);
    });
  }

  /* ---------------------------------------------------------------- draw */

  _boardFromFen(fen) {
    const board = [];
    const rows = fen.split(' ')[0].split('/');
    for (const row of rows) {
      const line = [];
      for (const ch of row) {
        if (/\d/.test(ch)) for (let i = 0; i < Number(ch); i += 1) line.push(null);
        else line.push({ color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() });
      }
      board.push(line);
    }
    return board;
  }

  _updateCamera(instant = false) {
    const frame = this.frames[this.index];
    if (!this.cinema || !frame?.to) {
      this.cameraTarget = { scale: 1, x: 0.5, y: 0.5 };
    } else {
      const to = frame.to;
      const file = FILES.indexOf(to[0]);
      const rank = 8 - Number(to[1]);
      const from = frame.from || to;
      const file2 = FILES.indexOf(from[0]);
      const rank2 = 8 - Number(from[1]);
      this.cameraTarget = {
        scale: 1.2,
        x: 0.5 + ((file + file2) / 2 / 7 - 0.5) * 0.26,
        y: 0.5 + ((rank + rank2) / 2 / 7 - 0.5) * 0.26,
      };
    }
    if (instant) this.camera = { ...this.cameraTarget };
  }

  _loop() {
    const step = () => {
      try {
        this._tick();
      } catch (error) {
        console.warn('review loop', error);
      }
      this._raf = requestAnimationFrame(step);
    };
    this._raf = requestAnimationFrame(step);
  }

  _tick() {
    const c = this.camera;
    const t = this.cameraTarget;
    c.scale += (t.scale - c.scale) * 0.08;
    c.x += (t.x - c.x) * 0.08;
    c.y += (t.y - c.y) * 0.08;
    if (this.root?.classList.contains('open')) this._draw();
  }

  _draw() {
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    if (!W) return;

    // Backdrop
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#12141a');
    bg.addColorStop(1, '#080a0e');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const squareish = W === H;
    const boardSize = Math.min(W, H) * (squareish ? 0.84 : 0.8);
    const originX = (W - boardSize) / 2;
    const originY = (H - boardSize) / 2 - (squareish ? H * 0.015 : 0);
    const cell = boardSize / 8;

    ctx.save();
    // Cinema transform only while recording; browsing stays full-frame so
    // nothing important is ever cropped.
    const cinemaOn = this.recording && this.cinema;
    const camScale = cinemaOn ? this.camera.scale : 1;
    const camX = cinemaOn ? this.camera.x : 0.5;
    const camY = cinemaOn ? this.camera.y : 0.5;
    if (camScale !== 1) {
      const cx = originX + camX * boardSize;
      const cy = originY + camY * boardSize;
      ctx.translate(cx, cy);
      ctx.scale(camScale, camScale);
      ctx.translate(-cx, -cy);
    }

    // Board shadow + frame
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 42;
    ctx.shadowOffsetY = 18;
    ctx.fillStyle = '#1c1a16';
    this._roundRect(ctx, originX - 10, originY - 10, boardSize + 20, boardSize + 20, 12);
    ctx.fill();
    ctx.restore();

    const frame = this.frames[this.index] || this.frames[0];
    const board = this._boardFromFen(frame.fen);

    for (let r = 0; r < 8; r += 1) {
      for (let f = 0; f < 8; f += 1) {
        const x = originX + f * cell;
        const y = originY + r * cell;
        ctx.fillStyle = (r + f) % 2 === 0 ? '#e8d5b0' : '#a3764f';
        ctx.fillRect(x, y, cell, cell);
        const isLast = frame.from && ((frame.from[0] === FILES[f] && Number(frame.from[1]) === 8 - r) || (frame.to[0] === FILES[f] && Number(frame.to[1]) === 8 - r));
        if (isLast) {
          ctx.fillStyle = 'rgba(214,179,106,0.42)';
          ctx.fillRect(x, y, cell, cell);
        }
      }
    }

    // Board border
    ctx.strokeStyle = 'rgba(242,212,145,0.16)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(originX, originY, boardSize, boardSize);

    // Coordinates, outside the board so pieces never cover them
    ctx.fillStyle = 'rgba(214,179,106,0.62)';
    ctx.font = `600 ${Math.round(cell * 0.22)}px ui-sans-serif, system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < 8; i += 1) {
      ctx.fillText(String(8 - i), originX - cell * 0.28, originY + i * cell + cell / 2);
      ctx.fillText(FILES[i], originX + i * cell + cell / 2, originY + boardSize + cell * 0.3);
    }

    // Pieces
    for (let r = 0; r < 8; r += 1) {
      for (let f = 0; f < 8; f += 1) {
        const piece = board?.[r]?.[f];
        if (!piece) continue;
        const x = originX + f * cell + cell / 2;
        const y = originY + r * cell + cell / 2;
        const sprite = this.sprites[`${piece.color}_${piece.type}`];
        const drawSize = cell * 0.94;
        const dx = x - drawSize / 2;
        const dy = y - drawSize / 2 + cell * 0.02;
        if (sprite?.complete && sprite.naturalWidth) {
          ctx.save();
          ctx.shadowColor = 'rgba(24,16,8,0.42)';
          ctx.shadowBlur = cell * 0.1;
          ctx.shadowOffsetY = cell * 0.035;
          ctx.drawImage(sprite, dx, dy, drawSize, drawSize);
          ctx.restore();
        } else {
          const glyph = PIECE_GLYPH[piece.color][piece.type];
          ctx.font = `${Math.round(cell * 0.82)}px "Noto Sans Symbols 2", serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = piece.color === 'w' ? '#f7f1e2' : '#17151a';
          ctx.fillText(glyph, x, y);
        }
      }
    }
    ctx.restore();

    // Caption bar
    if (this.captions && (W !== H)) {
      const barH = H * 0.12;
      const grad = ctx.createLinearGradient(0, H - barH * 1.6, 0, H);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.78)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, H - barH * 1.6, W, barH * 1.6);
      ctx.fillStyle = '#f4e9d2';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `600 ${Math.round(H * 0.045)}px "Iowan Old Style", Georgia, serif`;
      const label = frame.san ? `${Math.ceil(this.index / 2)}. ${frame.san}` : '开局';
      ctx.fillText(label, W / 2, H - barH * 0.6);
    } else if (this.captions && frame.san) {
      const label = `${Math.ceil(this.index / 2)}. ${frame.san}`;
      ctx.font = `600 ${Math.round(H * 0.03)}px "Iowan Old Style", Georgia, serif`;
      const w = ctx.measureText(label).width + 40;
      const barY = H - H * 0.055;
      ctx.fillStyle = 'rgba(214,179,106,0.14)';
      this._roundRect(ctx, (W - w) / 2, barY, w, H * 0.042, H * 0.021);
      ctx.fill();
      ctx.strokeStyle = 'rgba(214,179,106,0.32)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = '#f2d491';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, W / 2, barY + H * 0.021);
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* ---------------------------------------------------------------- play */

  togglePlay() {
    if (this.playing) this.stopPlayback();
    else this.playFromStart();
  }

  playFromStart() {
    if (this.index >= this.frames.length - 1) this.index = 0;
    this.playing = true;
    if (this.els.playBtn) this.els.playBtn.textContent = '❚❚';
    this._restartPlayback();
  }

  _restartPlayback() {
    clearTimeout(this.playTimer);
    const tick = () => {
      if (!this.playing) return;
      if (this.index >= this.frames.length - 1) {
        this.stopPlayback();
        return;
      }
      this.goTo(this.index + 1);
      this.playTimer = setTimeout(tick, this.speed);
    };
    this.playTimer = setTimeout(tick, this.speed);
  }

  stopPlayback() {
    this.playing = false;
    clearTimeout(this.playTimer);
    if (this.els.playBtn) this.els.playBtn.textContent = '▶';
  }

  /* ---------------------------------------------------------------- list */

  renderMoveList() {
    const list = this.els.moveList;
    if (!list) return;
    list.innerHTML = '';
    if (this.frames.length <= 1) {
      list.innerHTML = '<p class="empty-state" style="padding:18px 0">这一局还没有走子记录</p>';
      return;
    }
    this.frames.forEach((frame, i) => {
      if (!frame.san) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rv-move';
      btn.dataset.index = String(i);
      const tag = this.evals[i]?.tag;
      btn.innerHTML = `
        <span class="idx">${i % 2 === 1 ? `${Math.ceil(i / 2)}.` : `${i / 2}...`}</span>
        <span class="san">${frame.san}</span>
        <span class="eval">${this.evals[i] ? fmtEval(this.evals[i].cp, this.evals[i].mate) : ''}${
          tag ? `<span class="tag ${tag.cls}">${tag.label}</span>` : ''
        }</span>`;
      btn.addEventListener('click', () => {
        this.stopPlayback();
        this.goTo(i);
      });
      list.appendChild(btn);
    });
  }

  /* ---------------------------------------------------------------- data sync */

  syncData() {
    const fen = this.frames[this.index]?.fen || this.startFen;
    if (this.els.fen) this.els.fen.value = fen;
    if (this.els.pgn) this.els.pgn.value = this.buildPgn();
    this._renderStats();
    this._syncControls();
  }

  buildPgn() {
    const chess = new Chess(this.startFen);
    for (const frame of this.frames.slice(1)) {
      try {
        chess.move(frame.san);
      } catch {
        break;
      }
    }
    return chess.pgn({ maxWidth: 78, newline: '\n' });
  }

  _renderStats() {
    if (!this.els.stats) return;
    const pgn = this.buildPgn();
    const moves = this.frames.length - 1;
    const white = (pgn.match(/\d+\.\s/g) || []).length;
    this.els.stats.innerHTML = `
      <div><span>总手数</span><b>${moves}</b></div>
      <div><span>回合</span><b>${Math.ceil(moves / 2)}</b></div>
      <div><span>分析点</span><b>${this.evals.filter(Boolean).length}</b></div>
      <div><span>关键手</span><b>${this.evals.filter((e) => e?.tag).length}</b></div>`;
  }

  _copy(text, message) {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(
      () => this.onToast(message),
      () => this.onToast('复制失败，请手动选择'),
    );
  }

  loadFen(text) {
    const fen = String(text || '').trim();
    try {
      const chess = new Chess(fen);
      this.startFen = chess.fen();
      this.frames = [{ fen: this.startFen, san: null }];
      this.index = 0;
      this.evals = [];
      this.renderMoveList();
      this.syncData();
      this._draw();
      this.onToast('FEN 已载入');
    } catch {
      this.onToast('FEN 格式不正确');
    }
  }

  loadPgn(text) {
    const raw = String(text || '').trim();
    if (!raw) return;
    try {
      const chess = new Chess();
      chess.loadPgn(raw);
      this.startFen = new Chess().fen();
      this.frames = [{ fen: this.startFen, san: null }];
      const walker = new Chess();
      for (const move of chess.history({ verbose: true })) {
        walker.move(move.san);
        this.frames.push({
          fen: walker.fen(),
          san: move.san,
          from: move.from,
          to: move.to,
          color: move.color,
        });
      }
      this.index = Math.max(0, this.frames.length - 1);
      this.evals = [];
      this.renderMoveList();
      this.syncData();
      this._draw();
      this.onToast(`PGN 已载入 · ${this.frames.length - 1} 手`);
    } catch (error) {
      this.onToast(`PGN 解析失败：${error.message}`);
    }
  }

  /* ---------------------------------------------------------------- analysis */

  async analyzeAll() {
    if (this.analyzing) return;
    this.analyzing = true;
    const total = this.frames.length - 1;
    if (total <= 0) {
      this.analyzing = false;
      this.onToast('没有可分析的着法');
      return;
    }
    this.onToast(`开始分析 ${total} 手，大约需要 ${Math.round(total * 0.5)} 秒`);
    this.evals = [{ cp: 0, mate: null }];
    const started = performance.now();
    for (let i = 1; i < this.frames.length; i += 1) {
      if (!this.isOpen()) break;
      const fen = this.frames[i].fen;
      try {
        const result = await stockfish.search(fen, { level: 20, depth: 9, fresh: true });
        const top = result.lines?.[0];
        const cp = top?.cp ?? null;
        const mate = top?.mate ?? null;
        // Stockfish scores from the side to move; frames[i] is always the
        // position *after* move i, so White's view flips on odd plies.
        const sign = i % 2 === 1 ? -1 : 1;
        this.evals[i] = {
          cp: cp === null ? null : cp * sign,
          mate: mate === null ? null : mate * sign,
          best: result.bestmove,
        };
      } catch {
        this.evals[i] = null;
      }
      if (!this.evals[i] || (this.evals[i].cp === null && this.evals[i].mate === null)) {
        try {
          const retry = await stockfish.search(fen, { level: 20, depth: 6 });
          const top = retry.lines?.[0];
          const sign = i % 2 === 1 ? -1 : 1;
          if (top) this.evals[i] = { cp: top.cp === null ? null : top.cp * sign, mate: top.mate === null ? null : top.mate * sign };
        } catch {
          // Keep whatever we had.
        }
      }
      if (i % 4 === 0) {
        this.els.recStatus && (this.els.recStatus.textContent = `分析中 ${i}/${total}`);
      }
    }
    this._classify();
    this.renderMoveList();
    this._syncControls();
    this._renderStats();
    this.analyzing = false;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    this.els.recStatus && (this.els.recStatus.textContent = `分析完成 · ${seconds}s`);
    this.onToast(`分析完成，用时 ${seconds} 秒`);
  }

  /** analyzeAll already normalises every score to White's view. */
  _whiteEval(entry) {
    if (!entry) return null;
    if (entry.mate !== null && entry.mate !== undefined) return Math.sign(entry.mate) * 1000;
    return entry.cp ?? null;
  }

  _classify() {
    for (let i = 1; i < this.frames.length; i += 1) {
      const prev = this.evals[i - 1];
      const cur = this.evals[i];
      if (!prev || !cur) continue;
      const before = this._whiteEval(prev);
      const after = this._whiteEval(cur);
      if (before === null || after === null) continue;
      const mover = this.frames[i]?.color || (i % 2 === 1 ? 'w' : 'b');
      const loss = mover === 'w' ? before - after : after - before;
      if (cur.mate !== null && Math.abs(cur.mate) <= 2) {
        cur.tag = { label: '杀', cls: 'good' };
      } else if (loss >= 260) {
        cur.tag = { label: '大漏', cls: 'blunder' };
      } else if (loss >= 110) {
        cur.tag = { label: '失误', cls: 'mistake' };
      } else if (loss <= -140 && Math.abs(after) > 180) {
        cur.tag = { label: '妙手', cls: 'good' };
      }
    }
  }

  /* ---------------------------------------------------------------- video */

  _openVideoTab() {
    const btn = this.root.querySelector('[data-rvtab="video"]');
    btn?.click();
  }

  async startRecording() {
    if (this.recording) {
      this.stopRecording();
      return;
    }
    if (this.frames.length < 2) {
      this.onToast('还没有棋谱可以录制');
      return;
    }
    this.ratio = this.els.videoRatio?.value || 'square';
    this._resizeCanvas();
    this.recordMode = this.els.videoMode?.value || 'full';

    if (typeof MediaRecorder === 'undefined' || !this.canvas.captureStream) {
      this.onToast('当前浏览器不支持录制，请用 Chrome / Edge');
      return;
    }

    // Auto frame pacing is far more reliable than manual requestFrame here:
    // the 2D canvas is repainted by the review loop, so 30fps is always fresh.
    const stream = this.canvas.captureStream(30);
    const candidates = [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    const mime = candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
    const chunks = [];
    try {
      this.recorder = new MediaRecorder(stream, {
        mimeType: mime || undefined,
        videoBitsPerSecond: 7_000_000,
      });
    } catch (error) {
      this.onToast(`录制初始化失败：${error.message}`);
      return;
    }
    this.recorder.ondataavailable = (event) => {
      if (event.data?.size) chunks.push(event.data);
    };
    this.recorder.onstop = () => {
      const type = mime.includes('mp4') ? 'video/mp4' : 'video/webm';
      const blob = new Blob(chunks, { type });
      if (!blob.size) {
        this.onToast('录制没有拿到画面，请重试');
        return;
      }
      const url = URL.createObjectURL(blob);
      if (this.els.preview) {
        this.els.preview.src = url;
        this.els.preview.classList.add('show');
        this.els.preview.controls = true;
        this.els.preview.play().catch(() => {});
      }
      if (this.els.download) {
        this.els.download.href = url;
        this.els.download.download = `gambit-${this.recordMode}-${Date.now()}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
        this.els.download.classList.remove('show', 'hidden');
      }
      this.onToast(`录制完成 · ${(blob.size / 1024 / 1024).toFixed(1)} MB`);
    };

    this.recording = true;
    this.stopPlayback();
    this.els.recStatus && (this.els.recStatus.textContent = '录制中…');
    if (this.els.download) this.els.download.classList.add('hidden');

    // Title card, then the game.
    this.goTo(0);
    this.index = 0;
    this._draw();
    this.recorder.start(250);
    await this._playTimeline();
    setTimeout(() => this.stopRecording(), 450);
  }

  stopRecording() {
    if (!this.recorder || this.recorder.state === 'inactive') {
      this.recording = false;
      return;
    }
    this.recording = false;
    this.recorder.stop();
    this.els.recStatus && (this.els.recStatus.textContent = '就绪');
  }

  _timeline() {
    if (this.recordMode === 'highlights') {
      const picks = [];
      for (let i = 1; i < this.frames.length; i += 1) {
        if (this.evals[i]?.tag) picks.push(i);
      }
      if (!picks.length) return this.frames.map((_, i) => i);
      const set = new Set([0]);
      for (const i of picks) {
        set.add(Math.max(0, i - 1));
        set.add(i);
      }
      return [...set].sort((a, b) => a - b);
    }
    return this.frames.map((_, i) => i);
  }

  async _playTimeline() {
    const order = this._timeline();
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(700);
    for (const i of order) {
      if (!this.recording) break;
      this.goTo(i);
      await wait(this.recordMode === 'highlights' ? 820 : 620);
    }
    await wait(900);
  }
}

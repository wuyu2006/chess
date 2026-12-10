/* ==========================================================================
   GAMBIT · opponent gateway
   One compact request per AI turn. If a provider is unavailable, the game
   continues seamlessly with the local engine.
   ========================================================================== */

import { Chess } from '../vendor/chess.js';
import { chooseLocalMove } from './engine.js';
import { stockfish, clampLevel, levelInfo } from './engine-sf.js';

const KEY_PREFIX = 'gambit.key.';

export const FALLBACK_CONFIG = {
  mode: 'static',
  defaultProvider: 'deepseek',
  defaultModel: 'deepseek-flash',
  providers: {
    deepseek: {
      id: 'deepseek',
      label: 'DeepSeek',
      short: 'DeepSeek',
      defaultModel: 'deepseek-flash',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
      supportsThinking: true,
      recommended: true,
      note: '直连 api.deepseek.com · 需自备 Key',
      hasServerKey: false,
      baseUrl: 'https://api.deepseek.com/v1',
      direct: true,
    },
    openai: {
      id: 'openai',
      label: 'OpenAI',
      short: 'OpenAI',
      defaultModel: 'gpt-5-mini',
      models: ['gpt-5-mini', 'gpt-5.2', 'o4-mini'],
      supportsThinking: false,
      note: '直连 api.openai.com · 需自备 Key',
      hasServerKey: false,
      baseUrl: 'https://api.openai.com/v1',
      direct: true,
    },
    custom: {
      id: 'custom',
      label: '自定义（OpenAI 兼容）',
      short: '自定义',
      defaultModel: 'deepseek-chat',
      models: ['deepseek-chat'],
      supportsThinking: false,
      note: '任意 OpenAI 兼容端点 · 在设置里填 Base URL',
      hasServerKey: false,
      baseUrl: '',
      direct: true,
    },
  },
};

const MODEL_NAMES = {
  'deepseek-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5.1': 'GPT-5.1',
  'gpt-5-mini': 'GPT-5 Mini',
  'o4-mini': 'o4-mini',
  'claude-opus-4-5': 'Claude Opus 4.5',
  'claude-sonnet-4-5': 'Claude Sonnet 4.5',
  'claude-haiku-4-5': 'Claude Haiku 4.5',
  'anthropic/claude-opus-4.5': 'Claude Opus 4.5',
  'gemini-3-pro-preview': 'Gemini 3 Pro',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'google/gemini-3-pro-preview': 'Gemini 3 Pro',
  'kimi-k2.5': 'Kimi K2.5',
  'kimi-k2-turbo-preview': 'Kimi K2 Turbo',
  'moonshot-v1-128k': 'Moonshot 128K',
  'qwen3-max': 'Qwen3 Max',
  'qwen3.5-plus': 'Qwen3.5 Plus',
  'qwen-plus': 'Qwen Plus',
  'glm-5': 'GLM-5',
  'stockfish-10': 'Stockfish 10 Lite',
  'gambit-local': 'Stockfish 10 Lite',
  'glm-4.7': 'GLM-4.7',
  'glm-4.6': 'GLM-4.6',
  'grok-4.1': 'Grok 4.1',
  'grok-4': 'Grok 4',
  'grok-3-mini': 'Grok 3 Mini',
  'openai/gpt-5.2': 'GPT-5.2',
  offline: '本地引擎',
};

export function modelDisplayName(model) {
  if (!model) return '未知模型';
  if (MODEL_NAMES[model]) return MODEL_NAMES[model];
  return model
    .replace(/^.*\//, '')
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function providerDisplayName(providerId, config) {
  if (providerId === 'offline') return '本地引擎';
  return config?.providers?.[providerId]?.short || config?.providers?.[providerId]?.label || providerId;
}

export function getApiKey(providerId) {
  try {
    return localStorage.getItem(KEY_PREFIX + providerId) || '';
  } catch {
    return '';
  }
}

export function setApiKey(providerId, value) {
  try {
    if (value) localStorage.setItem(KEY_PREFIX + providerId, value);
    else localStorage.removeItem(KEY_PREFIX + providerId);
  } catch {
    // Private browsing may block localStorage; the session still works.
  }
}

/** True when the page is served by server.mjs (has /api/*). */
let serverMode = false;

export async function loadServerConfig() {
  const response = await fetch('/api/config', { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`配置服务不可用（${response.status}）`);
  const config = await response.json();
  if (!config?.providers) throw new Error('配置格式无效');
  serverMode = true;
  return config;
}

/* --------------------------------------------------------------------------
   Local engine worker
   -------------------------------------------------------------------------- */

let worker = null;
let workerBroken = false;
let requestCounter = 0;
const pending = new Map();

function getWorker() {
  if (workerBroken) return null;
  if (worker) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./engine.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => {
      const { id, result, error } = event.data || {};
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      clearTimeout(item.timer);
      if (error) item.reject(new Error(error));
      else item.resolve(result);
    };
    worker.onerror = (event) => {
      workerBroken = true;
      const error = new Error(event?.message || '本地引擎线程异常');
      for (const [id, item] of pending) {
        clearTimeout(item.timer);
        item.reject(error);
        pending.delete(id);
      }
      try {
        worker.terminate();
      } catch {
        // Ignore.
      }
      worker = null;
    };
    return worker;
  } catch {
    workerBroken = true;
    return null;
  }
}

/**
 * Stockfish 10 (asm.js) drives the board now. The old hand-rolled search is
 * kept only as an emergency fallback if the worker refuses to boot.
 */
export async function localEngineMove(fen, options = {}) {
  const level = clampLevel(options.level ?? 5);
  const started = performance.now();
  try {
    const result = await stockfish.search(fen, { level, depth: options.depth || 0 });
    if (!result.bestmove) throw new Error('引擎没有给出着法');
    const chess = new Chess(fen);
    const from = result.bestmove.slice(0, 2);
    const to = result.bestmove.slice(2, 4);
    const promotion = result.bestmove.slice(4, 5) || undefined;
    const applied = chess.move({ from, to, promotion });
    if (!applied) throw new Error('引擎着法无法应用');
    const top = result.lines?.[0];
    return {
      move: { san: applied.san, from: applied.from, to: applied.to, promotion: applied.promotion || null },
      comment: describeSan(applied),
      score: top?.cp ?? 0,
      mate: top?.mate ?? null,
      depth: top?.depth || 0,
      nodes: 0,
      elapsedMs: Math.round(performance.now() - started),
      engine: 'stockfish',
      level,
      levelName: levelInfo(level).name,
    };
  } catch (error) {
    if (options.strictEngine) throw error;
    return legacyLocalMove(fen, options);
  }
}

function legacyLocalMove(fen, options) {
  const instance = getWorker();
  if (!instance) {
    try {
      return Promise.resolve(chooseLocalMove(fen, options));
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const id = ++requestCounter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('本地引擎超时'));
    }, 9000);
    pending.set(id, { resolve, reject, timer });
    try {
      instance.postMessage({ id, fen, options });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

function describeSan(move) {
  if (move.san.includes('#')) return '将杀';
  if (move.promotion) return '兵升变';
  if (move.captured) {
    const names = { p: '兵', n: '马', b: '象', r: '车', q: '后', k: '王' };
    return `吃掉对方${names[move.captured] || '棋子'}`;
  }
  if (move.san.includes('+')) return '将军';
  if (move.flags.includes('k') || move.flags.includes('q')) return '完成易位';
  if (move.piece === 'p') return '推进兵形';
  if (move.piece === 'n' || move.piece === 'b') return '出动子力';
  return '改善局面';
}

/* --------------------------------------------------------------------------
   Direct browser request (BYOK) — used on static hosting where no Node proxy
   exists. This is what makes "cloud model" actually mean cloud model on
   GitHub Pages instead of silently falling back to the local engine.
   -------------------------------------------------------------------------- */

const DIRECT_SYSTEM_PROMPT = [
  '你是一位有自己棋风的国际象棋棋手，正在和对手下快棋',
  '按你自己的判断走棋：可以激进、可以稳健，但不要复述引擎评估，也不要每次都挑最“标准”的一步',
  '只能从给定的合法着法里选一手，不能编造',
  '只输出 JSON，格式：{"move":"Nf3","comment":"不超过18个字的中文短评"}',
].join('');

async function requestDirect({ fen, lastMove, model, apiKey, baseUrl, thinking }) {
  const endpoint = `${String(baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
  if (!endpoint.startsWith('http')) throw new Error('缺少可用的 Base URL');
  const legalMoves = new Chess(fen).moves();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 26000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.75,
        max_tokens: 220,
        messages: [
          { role: 'system', content: DIRECT_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `FEN: ${fen}\n对手上一步: ${lastMove || '开局'}\n合法着法: ${legalMoves.join(' ')}\n请只返回 JSON，`,
          },
        ],
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error?.message || `直连返回 ${response.status}`);
    }
    const text = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJson(text);
    return { ...parsed, usage: data.usage || null, thinking: Boolean(thinking) };
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      // Fall through to the regex pass.
    }
  }
  const move = raw.match(/"?(?:move|best_move|bestMove|san|uci)"?\s*[:：]\s*"?([A-Za-z0-9+#=\-/]+)"?/);
  const comment = raw.match(/"?(?:comment|reason|note)"?\s*[:：]\s*"([^"]{0,40})"/);
  if (!move) throw new Error('模型没有返回可解析的着法');
  return { move: move[1], comment: comment ? comment[1] : '' };
}

/* --------------------------------------------------------------------------
   Provider request with a safe local fallback
   -------------------------------------------------------------------------- */

function validateMove(fen, payload) {
  if (!payload) return null;
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true });
  if (!legal.length) return null;
  const wantedSan = typeof payload.san === 'string' ? payload.san.toLowerCase() : '';
  const wantedFrom = typeof payload.from === 'string' ? payload.from.toLowerCase() : '';
  const wantedTo = typeof payload.to === 'string' ? payload.to.toLowerCase() : '';
  const wantedPromotion = typeof payload.promotion === 'string' ? payload.promotion.toLowerCase() : '';

  let move = null;
  if (wantedSan) move = legal.find((m) => m.san.toLowerCase() === wantedSan) || null;
  if (!move && wantedFrom && wantedTo) {
    move = legal.find((m) => {
      if (m.from !== wantedFrom || m.to !== wantedTo) return false;
      if (wantedPromotion) return (m.promotion || '').toLowerCase() === wantedPromotion;
      return !m.promotion || m.promotion === 'q';
    }) || null;
  }
  if (!move) return null;
  return {
    san: move.san,
    from: move.from,
    to: move.to,
    promotion: move.promotion || null,
  };
}

function withLocalFallback(fen, reason, started, localOptions) {
  return localEngineMove(fen, localOptions).then((local) => {
    if (!local?.move) throw new Error(reason || '本地引擎无可用着法');
    return {
      ...local.move,
      comment: local.comment,
      usage: null,
      provider: 'offline',
      providerLabel: `Stockfish ${local.levelName || ''}`.trim(),
      model: 'stockfish-10',
      thinking: false,
      elapsedMs: Math.round(performance.now() - started),
      fallback: true,
      fallbackReason: reason || '',
      localDepth: local.depth,
      localNodes: local.nodes,
      engine: 'stockfish',
      level: local.level,
    };
  });
}

/**
 * Ask the configured provider for a move. The response is validated on the
 * client again, and a local move is produced if the provider fails.
 */
export async function requestAIMove({
  fen,
  lastMove = '',
  provider = 'deepseek',
  model = 'deepseek-flash',
  thinking = false,
  baseUrl = '',
  localOptions = {},
}) {
  const started = performance.now();
  if (provider === 'offline') {
    const local = await localEngineMove(fen, localOptions);
    if (!local?.move) throw new Error('当前局面没有可用着法');
    return {
      ...local.move,
      comment: local.comment,
      usage: null,
      provider: 'offline',
      providerLabel: `Stockfish ${local.levelName || ''}`.trim(),
      model: 'stockfish-10',
      thinking: false,
      elapsedMs: Math.round(performance.now() - started),
      fallback: false,
      localDepth: local.depth,
      localNodes: local.nodes,
      engine: 'stockfish',
      level: local.level,
    };
  }

  const apiKey = getApiKey(provider);
  const providerCfg = FALLBACK_CONFIG.providers[provider] || {};
  const directBase = baseUrl || providerCfg.baseUrl || '';
  let reason = '';

  // 1) Local Node proxy — only exists when the project runs through server.mjs
  try {
    if (!serverMode) throw new Error('静态托管没有本地代理');
    const response = await fetch('/api/ai-move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        fen,
        lastMove,
        provider,
        model,
        thinking: Boolean(thinking),
        apiKey,
        baseUrl: baseUrl || undefined,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data?.error || `模型服务返回 ${response.status}`);
      error.code = data?.code || 'provider_error';
      throw error;
    }
    const move = validateMove(fen, data);
    if (!move) {
      const error = new Error('模型返回了非法着法');
      error.code = 'invalid_move';
      throw error;
    }
    return {
      ...move,
      comment: typeof data.comment === 'string' ? data.comment.slice(0, 90) : '',
      usage: data.usage || null,
      provider: data.provider || provider,
      providerLabel: data.providerLabel || provider,
      model: data.model || model,
      thinking: Boolean(data.thinking),
      elapsedMs: data.elapsedMs || Math.round(performance.now() - started),
      fallback: false,
    };
  } catch (error) {
    reason = error?.message || '模型请求失败';
  }

  // 2) Direct request from the browser with the visitor's own key
  if (apiKey && directBase) {
    try {
      const data = await requestDirect({ fen, lastMove, model, apiKey, baseUrl: directBase, thinking });
      const move = validateMove(fen, data);
      if (!move) throw new Error('模型返回了非法着法');
      return {
        ...move,
        comment: typeof data.comment === 'string' ? data.comment.slice(0, 90) : '',
        usage: data.usage || null,
        provider,
        providerLabel: providerCfg.short || provider,
        model,
        thinking: Boolean(data.thinking),
        elapsedMs: Math.round(performance.now() - started),
        fallback: false,
      };
    } catch (error) {
      const hint = /Failed to fetch|NetworkError|Load failed/i.test(error.message)
        ? '浏览器直连被拒绝（该厂商不允许跨域）'
        : error.message;
      reason = `${reason ? `${reason} · ` : ''}${hint}`;
    }
  } else if (!reason) {
    reason = apiKey ? '缺少可用的接口地址' : '还没有填该厂商的 API Key';
  }

  // 3) Local Stockfish keeps the game alive and says so in the UI
  return withLocalFallback(fen, reason, started, localOptions);
}

export function formatUsage(result) {
  if (!result) return '';
  if (result.provider === 'offline') {
    const depth = result.localDepth ? `深度 ${result.localDepth}` : '';
    const nodes = result.localNodes ? `${(result.localNodes / 1000).toFixed(1)}k 节点` : '';
    return [ '本地搜索', depth, nodes, `${result.elapsedMs ?? 0}ms` ].filter(Boolean).join(' · ');
  }
  const parts = [];
  if (result.usage?.input) parts.push(`${result.usage.input} in`);
  if (result.usage?.output) parts.push(`${result.usage.output} out`);
  if (result.usage?.reasoning) parts.push(`${result.usage.reasoning} reason`);
  if (!parts.length && result.elapsedMs) parts.push(`${(result.elapsedMs / 1000).toFixed(1)}s`);
  return parts.join(' · ');
}

export function stopLocalEngine() {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore.
    }
  }
  worker = null;
  for (const [id, item] of pending) {
    clearTimeout(item.timer);
    item.reject(new Error('本地引擎已停止'));
    pending.delete(id);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', stopLocalEngine, { once: true });
}

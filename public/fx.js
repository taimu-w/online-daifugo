'use strict';

// 特殊効果の演出（カットイン・光・粒子・画面揺れ・カードの移動）と「誰が何をしたか」の表示。
// サーバーの game:state に含まれる effects（seq付き、docs/SOCKET_API.md 参照）を見て、
// まだ演出していないものだけを順番に再生する。勝敗やルールの判定には一切関わらない表示専用モジュール。
// 絵文字は使わず、CSSアニメーションと canvas の粒子で描く。
// main.js の applyAvatarVisual / avatarForPlayer / SUIT_MARK / myPlayerId / latestGame を実行時に参照する。

const FX_PREF_KEY = 'daifugo_fx';      // 'off' のとき演出（カットイン・粒子・揺れ・カード移動）を止める
const FX_TAG_MS = 4500;                // プレイヤー一覧に「誰が何をしたか」のタグを出しておく時間
const FX_HISTORY_MAX = 3;              // 場の上に残す直近の効果の数
const FX_MAX_PARTICLES = 700;
const FX_FLY_MEMORY_MS = 4000;         // 自分が出したカードの元の位置を覚えておく時間

// 効果ごとの色。c1=明るい色, c2=濃い色, glow=光の色(RGB), particle=粒子の色
const FX_THEMES = {
  crimson: { c1: '#ff4f7b', c2: '#6d0b29', glow: '255,72,122', particle: ['#ff6b93', '#ffd3df', '#ff2357', '#ffb347'] },
  silver: { c1: '#eef7ff', c2: '#4d6b85', glow: '214,236,255', particle: ['#ffffff', '#d4eaff', '#9fd0ff'] },
  azure: { c1: '#56b8ff', c2: '#0f346d', glow: '86,170,255', particle: ['#86ccff', '#dcf1ff', '#3a8dff'] },
  violet: { c1: '#be86ff', c2: '#34106a', glow: '186,128,255', particle: ['#cfa4ff', '#f2e6ff', '#8f4dff'] },
  orange: { c1: '#ffa04a', c2: '#6e2704', glow: '255,150,64', particle: ['#ffbb73', '#fff1c4', '#ff6a00', '#ffd23f'] },
  teal: { c1: '#47e3c9', c2: '#0a4a41', glow: '66,222,196', particle: ['#86f2df', '#e2fffa', '#22c2a6'] },
  slate: { c1: '#b7c6d6', c2: '#283646', glow: '176,196,216', particle: ['#d6e0ea', '#8ea4bb', '#ffffff'] },
  gold: { c1: '#ffdb73', c2: '#7d4f06', glow: '255,212,104', particle: ['#ffe58f', '#fff7d8', '#f2b632', '#ffffff'] },
  red: { c1: '#ff6257', c2: '#560c08', glow: '255,86,76', particle: ['#ff8178', '#ffd2ce', '#c0201a'] },
};

let fxLastSeq = null;        // null = まだゲーム状態を受け取っていない（途中参加・再読み込み時は過去分を再生しない）
const fxQueue = [];
let fxPlaying = false;
const fxTags = new Map();    // playerId -> { title, theme, at }
let fxHistory = [];          // [{ seq, playerId, title, theme }]
let fxResultCelebrated = false;
let fxPlayRects = null;      // { at, rects: Map<cardId, DOMRect> } 自分が出したカードの手札上の位置
let fxLastFieldSig = null;
// 捨て札が燃えている間は次の演出を始めない。燃え終わる時刻（Date.now() 基準）
let fxBusyUntil = 0;
let fxPlayNextTimer = null;
let fxPlayActionsTimer = null;

// 燃える演出の残り時間（ミリ秒）。0 なら次の演出に進んでよい
function fxBusyMs() {
  return Math.max(0, fxBusyUntil - Date.now());
}

function fxEnabled() {
  try { return localStorage.getItem(FX_PREF_KEY) !== 'off'; } catch { return true; }
}

function fxSetEnabled(on) {
  try {
    if (on) localStorage.removeItem(FX_PREF_KEY);
    else localStorage.setItem(FX_PREF_KEY, 'off');
  } catch { /* noop */ }
  if (!on) {
    fxQueue.length = 0;
    fxBusyUntil = 0;
    fxClearParticles();
  }
}

function fxReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function fxMotionAllowed() {
  return fxEnabled() && !fxReducedMotion();
}

function fxPlayerName(playerId) {
  if (playerId === myPlayerId) return 'あなた';
  const p = latestGame && latestGame.players.find((x) => x.id === playerId);
  return p ? p.name : '';
}

// 効果の種類ごとの見出し・説明・色・追加演出
function fxDescribe(e) {
  switch (e.type) {
    case 'revolution':
      return { title: e.stairs ? '階段革命' : '革命', sub: '強さが逆転', theme: 'crimson', size: 'big', shake: 'strong', invert: true, ring: true, burst: 140 };
    case 'revolutionReturn':
      return { title: '革命返し', sub: '強さが元に戻る', theme: 'crimson', size: 'big', shake: 'strong', ring: true, burst: 110 };
    case 'eightCut':
      return { title: '8切り', sub: '場が流れる', theme: 'silver', size: 'big', slash: true, burst: 60 };
    case 'jback':
      return e.active
        ? { title: 'Jバック', sub: '場が流れるまで強さが反転', theme: 'azure', size: 'big', swirl: true, burst: 50 }
        : { title: 'Jバック', sub: '強さが元に戻る', theme: 'azure', size: 'big', swirl: true, burst: 40 };
    case 'spade3':
      return { title: 'スペ3返し', sub: 'ジョーカーを撃ち落とした', theme: 'violet', size: 'big', flash: true, ring: true, burst: 120 };
    case 'qbomber':
      return { title: 'Qボンバー', sub: `数字を${e.count}つ指定して全員が捨てる`, theme: 'orange', size: 'big', flash: true, shake: 'light', ring: true, burst: 170 };
    case 'sevenGive':
      return { title: '7わたし', sub: `${e.count}枚を他の人に渡す`, theme: 'teal', size: 'small', burst: 36 };
    case 'tenDiscard':
      return { title: '10捨て', sub: `${e.count}枚を捨てる`, theme: 'slate', size: 'small', burst: 30 };
    case 'shibari': {
      const marks = (e.suits || []).map((s) => SUIT_MARK[s] || s).join('');
      return { title: '縛り', sub: `${marks} しか出せない`, theme: 'gold', size: 'small' };
    }
    case 'agari':
      return { title: `${e.rank}位で上がり`, sub: e.rank === 1 ? 'トップ通過' : '', theme: 'gold', size: e.rank === 1 ? 'big' : 'small', burst: e.rank === 1 ? 160 : 70, sparkle: true };
    case 'foul':
      return { title: '反則負け', sub: '', theme: 'red', size: 'small', shake: 'light' };
    case 'miyakoOchi':
      return { title: '都落ち', sub: '大富豪が1位を逃して大貧民に', theme: 'violet', size: 'big', shake: 'strong', ring: true, burst: 90 };
    default:
      return null;
  }
}

// ---------- 受信した状態から新しい効果を取り出す ----------

// renderGame の最初に呼ぶ。新しく起きた効果の配列を返す。
function fxIngest(state) {
  const effects = state.effects || [];
  const maxSeq = effects.length ? effects[effects.length - 1].seq : 0;

  if (fxLastSeq === null) {
    // 初めて受け取った状態（再読み込み・途中復帰）。過去の効果は演出せず、履歴にだけ並べる
    fxLastSeq = maxSeq;
    fxHistory = effects.filter((e) => fxDescribe(e)).slice(-FX_HISTORY_MAX).map(fxHistoryEntry);
    return [];
  }
  if (maxSeq < fxLastSeq) {
    // 新しいゲームが始まった（seq は1ゲームごとに1から数え直す）
    fxLastSeq = 0;
    fxHistory = [];
    fxTags.clear();
    fxLastFieldSig = null;
  }

  const fresh = effects.filter((e) => e.seq > fxLastSeq && (fxDescribe(e) || FX_ACTION_TYPES.has(e.type)));
  fxLastSeq = Math.max(fxLastSeq, maxSeq);
  for (const e of fresh) {
    if (FX_ACTION_TYPES.has(e.type)) {
      // パス・カードの受け渡し・捨て札などは、席や場の上で短い演出にする（fxPlayActions）
      if (fxEnabled() && !document.hidden) fxActionQueue.push(e);
      continue;
    }
    const d = fxDescribe(e);
    fxTags.set(e.playerId, { title: d.title, theme: d.theme, at: Date.now() });
    fxHistory.push(fxHistoryEntry(e));
    if (fxHistory.length > FX_HISTORY_MAX) fxHistory.shift();
    if (fxEnabled() && !document.hidden) fxQueue.push(e);
  }
  return fresh;
}

function fxHistoryEntry(e) {
  const d = fxDescribe(e);
  return { seq: e.seq, playerId: e.playerId, title: d.title, theme: d.theme };
}

// 今回のプレイで大きなカットインが出るか（出るなら中央のアイコン表示は重ねない）
function fxHasBigCutIn(freshEffects, playerId) {
  if (!fxEnabled()) return false;
  return freshEffects.some((e) => e.playerId === playerId && (fxDescribe(e) || {}).size === 'big');
}

function fxApplyThemeVars(node, themeName) {
  const t = FX_THEMES[themeName] || FX_THEMES.gold;
  node.style.setProperty('--fx-c1', t.c1);
  node.style.setProperty('--fx-c2', t.c2);
  node.style.setProperty('--fx-glow', t.glow);
}

// ---------- 「誰が何をしたか」: プレイヤー一覧のタグと、場の上の履歴 ----------

// renderTop から各プレイヤーのチップごとに呼ぶ
function fxDecorateChip(chip, playerId) {
  chip.dataset.playerId = playerId;
  const tag = fxTags.get(playerId);
  if (!tag) return;
  const elapsed = Date.now() - tag.at;
  if (elapsed > FX_TAG_MS) {
    fxTags.delete(playerId);
    return;
  }
  chip.classList.add('fx-actor');
  fxApplyThemeVars(chip, tag.theme);
  const label = document.createElement('div');
  label.className = 'fx-chip-tag';
  label.textContent = tag.title;
  // チップは状態更新のたびに作り直されるので、経過時間ぶんアニメーションを進めて表示を途切れさせない
  label.style.animationDelay = `${-elapsed}ms`;
  chip.style.setProperty('--fx-tag-delay', `${-elapsed}ms`);
  chip.appendChild(label);
}

function fxRenderHistory() {
  const wrap = document.querySelector('#fx-history');
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const h of fxHistory) {
    const item = document.createElement('div');
    item.className = 'fx-history-item';
    fxApplyThemeVars(item, h.theme);
    const face = document.createElement('div');
    face.className = 'avatar fx-history-avatar';
    applyAvatarVisual(face, avatarForPlayer(h.playerId), fxPlayerName(h.playerId), h.playerId);
    const name = document.createElement('span');
    name.className = 'fx-history-name';
    name.textContent = fxPlayerName(h.playerId);
    const title = document.createElement('span');
    title.className = 'fx-history-title';
    title.textContent = h.title;
    item.append(face, name, title);
    wrap.appendChild(item);
  }
}

// ---------- カットイン ----------

function fxPlayNext() {
  if (fxPlaying) return;
  if (fxQueue.length === 0) return;
  const busy = fxBusyMs();
  if (busy > 0) {
    // 捨て札が燃え終わってから次のカットインを出す
    clearTimeout(fxPlayNextTimer);
    fxPlayNextTimer = setTimeout(fxPlayNext, busy + 40);
    return;
  }
  const e = fxQueue.shift();
  if (!e) return;
  const d = fxDescribe(e);
  if (!d) return fxPlayNext();
  fxPlaying = true;

  const quick = fxQueue.length > 0; // 1手で複数の効果が出たときは少し短くして待たせない
  const duration = d.size === 'big' ? (quick ? 1350 : 1750) : (quick ? 1000 : 1250);
  const layer = document.querySelector('#fx-layer');

  const node = document.createElement('div');
  node.className = `fx-cutin fx-${d.size}`;
  fxApplyThemeVars(node, d.theme);
  node.style.setProperty('--fx-dur', `${duration}ms`);

  const band = document.createElement('div');
  band.className = 'fx-band';
  band.appendChild(Object.assign(document.createElement('div'), { className: 'fx-band-shine' }));

  const content = document.createElement('div');
  content.className = 'fx-content';
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'fx-avatar-wrap';
  const face = document.createElement('div');
  face.className = 'avatar fx-avatar';
  applyAvatarVisual(face, avatarForPlayer(e.playerId), fxPlayerName(e.playerId), e.playerId);
  avatarWrap.appendChild(face);

  const text = document.createElement('div');
  text.className = 'fx-text';
  const who = document.createElement('div');
  who.className = 'fx-player';
  who.textContent = fxPlayerName(e.playerId);
  const title = document.createElement('div');
  title.className = 'fx-title';
  title.textContent = d.title;
  text.append(who, title);
  if (d.sub) {
    const sub = document.createElement('div');
    sub.className = 'fx-sub';
    sub.textContent = d.sub;
    text.appendChild(sub);
  }
  content.append(avatarWrap, text);
  node.append(band, content);
  layer.appendChild(node);

  if (fxMotionAllowed()) fxExtras(d);

  setTimeout(() => {
    node.remove();
    fxPlaying = false;
    fxPlayNext();
  }, duration);
}

function fxExtras(d) {
  const theme = FX_THEMES[d.theme] || FX_THEMES.gold;
  const layer = document.querySelector('#fx-layer');
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight * 0.45;

  if (d.shake) fxRestartClass(document.querySelector('#screen-game'), d.shake === 'strong' ? 'fx-shake-strong' : 'fx-shake', 600);
  if (d.invert) fxRestartClass(document.querySelector('#screen-game'), 'fx-invert', 520);
  if (d.flash) fxOneShot(layer, 'fx-flash', d.theme, 600);
  if (d.ring) {
    fxOneShot(layer, 'fx-ring', d.theme, 900);
    setTimeout(() => fxOneShot(layer, 'fx-ring fx-ring-2', d.theme, 900), 140);
  }
  if (d.slash) {
    fxOneShot(layer, 'fx-slash', d.theme, 700);
    setTimeout(() => fxOneShot(layer, 'fx-slash fx-slash-2', d.theme, 700), 110);
  }
  if (d.swirl) fxOneShot(layer, 'fx-swirl', d.theme, 1100);
  if (d.burst) setTimeout(() => fxBurst(cx, cy, theme.particle, d.burst), d.slash ? 120 : 60);
  if (d.sparkle) fxSparkleRise(theme.particle, 60);
}

function fxRestartClass(node, cls, ms) {
  if (!node) return;
  node.classList.remove(cls);
  void node.offsetWidth; // アニメーションを最初からやり直す
  node.classList.add(cls);
  setTimeout(() => node.classList.remove(cls), ms);
}

function fxOneShot(layer, cls, themeName, ms) {
  const n = document.createElement('div');
  n.className = cls;
  fxApplyThemeVars(n, themeName);
  layer.appendChild(n);
  setTimeout(() => n.remove(), ms);
}

// ---------- 粒子（canvas） ----------

const fxParticles = [];
let fxRaf = null;
let fxCanvas = null;
let fxCtx = null;
let fxDpr = 1;

function fxEnsureCanvas() {
  if (!fxCanvas) {
    fxCanvas = document.querySelector('#fx-canvas');
    if (!fxCanvas) return false;
    fxCtx = fxCanvas.getContext('2d');
    window.addEventListener('resize', fxResizeCanvas);
  }
  fxResizeCanvas();
  return !!fxCtx;
}

function fxResizeCanvas() {
  if (!fxCanvas) return;
  fxDpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(window.innerWidth * fxDpr);
  const h = Math.round(window.innerHeight * fxDpr);
  if (fxCanvas.width !== w || fxCanvas.height !== h) {
    fxCanvas.width = w;
    fxCanvas.height = h;
  }
}

function fxRand(min, max) { return min + Math.random() * (max - min); }

function fxAddParticle(p) {
  if (fxParticles.length >= FX_MAX_PARTICLES) fxParticles.shift();
  fxParticles.push(p);
}

// 中心から飛び散る光の粒と火花
function fxBurst(x, y, colors, count) {
  if (!fxMotionAllowed() || !fxEnsureCanvas()) return;
  const scale = Math.min(window.innerWidth, 600) / 400;
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = fxRand(2, 9) * scale;
    const spark = Math.random() < 0.45;
    fxAddParticle({
      kind: spark ? 'spark' : 'dot',
      x, y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      drag: spark ? 0.95 : 0.93,
      gravity: spark ? 0.05 : 0.09,
      life: 0,
      maxLife: fxRand(35, 70),
      size: spark ? fxRand(1.2, 2.4) : fxRand(1.6, 4.2),
      color: colors[Math.floor(Math.random() * colors.length)],
    });
  }
  fxStartLoop();
}

// 下から立ちのぼるきらめき（上がりの演出）
function fxSparkleRise(colors, count) {
  if (!fxMotionAllowed() || !fxEnsureCanvas()) return;
  for (let i = 0; i < count; i++) {
    fxAddParticle({
      kind: 'twinkle',
      x: fxRand(0.15, 0.85) * window.innerWidth,
      y: window.innerHeight * fxRand(0.55, 0.95),
      vx: fxRand(-0.4, 0.4),
      vy: fxRand(-3.2, -1.2),
      drag: 0.99,
      gravity: 0,
      life: -Math.floor(fxRand(0, 30)),
      maxLife: fxRand(50, 90),
      size: fxRand(1.5, 3.5),
      color: colors[Math.floor(Math.random() * colors.length)],
    });
  }
  fxStartLoop();
}

// 紙吹雪（ゲーム終了時）
function fxConfetti(count) {
  if (!fxMotionAllowed() || !fxEnsureCanvas()) return;
  const colors = ['#ffd86b', '#ff6b93', '#56b8ff', '#47e3c9', '#be86ff', '#ffffff', '#ffa04a'];
  for (let i = 0; i < count; i++) {
    fxAddParticle({
      kind: 'confetti',
      x: fxRand(0, window.innerWidth),
      y: fxRand(-window.innerHeight * 0.5, -10),
      vx: fxRand(-1.2, 1.2),
      vy: fxRand(1.5, 3.8),
      drag: 1,
      gravity: 0.02,
      life: 0,
      maxLife: fxRand(180, 300),
      size: fxRand(5, 9),
      rot: fxRand(0, Math.PI * 2),
      vrot: fxRand(-0.2, 0.2),
      sway: fxRand(0, Math.PI * 2),
      color: colors[Math.floor(Math.random() * colors.length)],
    });
  }
  fxStartLoop();
}

function fxStartLoop() {
  if (fxRaf) return;
  fxRaf = requestAnimationFrame(fxTick);
}

function fxClearParticles() {
  fxParticles.length = 0;
  if (fxCtx && fxCanvas) fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
}

function fxTick() {
  fxRaf = null;
  if (!fxCtx) return;
  const ctx = fxCtx;
  ctx.setTransform(fxDpr, 0, 0, fxDpr, 0, 0);
  ctx.clearRect(0, 0, fxCanvas.width / fxDpr, fxCanvas.height / fxDpr);

  for (let i = fxParticles.length - 1; i >= 0; i--) {
    const p = fxParticles[i];
    p.life += 1;
    if (p.life < 0) continue; // 出番待ち
    if (p.life > p.maxLife || p.y > window.innerHeight + 40) {
      fxParticles.splice(i, 1);
      continue;
    }
    p.vx *= p.drag;
    p.vy = p.vy * p.drag + p.gravity;
    p.x += p.vx;
    p.y += p.vy;
    const t = p.life / p.maxLife;
    const alpha = p.kind === 'confetti' ? Math.min(1, (1 - t) * 3) : 1 - t;

    if (p.kind === 'confetti') {
      p.rot += p.vrot;
      p.sway += 0.08;
      ctx.globalCompositeOperation = 'source-over';
      ctx.save();
      ctx.translate(p.x + Math.sin(p.sway) * 1.5, p.y);
      ctx.rotate(p.rot);
      ctx.scale(1, Math.abs(Math.cos(p.sway)) * 0.8 + 0.2); // くるくる回って見えるように縦方向をつぶす
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size * 0.3, p.size, p.size * 0.6);
      ctx.restore();
      continue;
    }

    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = Math.max(0, alpha);
    if (p.kind === 'spark') {
      ctx.strokeStyle = p.color;
      ctx.lineWidth = p.size;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - p.vx * 3, p.y - p.vy * 3);
      ctx.stroke();
    } else {
      const r = p.kind === 'twinkle' ? p.size * (0.6 + 0.4 * Math.sin(p.life * 0.4)) : p.size;
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 3);
      g.addColorStop(0, p.color);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r * 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  if (fxParticles.length > 0) fxRaf = requestAnimationFrame(fxTick);
}

// ---------- カードが場へ飛んでいく動き ----------

// 「出す」を押したときに、選んだカードの手札上の位置を覚えておく
function fxRememberPlayRects(cardIds) {
  const rects = new Map();
  for (const id of cardIds) {
    const node = document.querySelector(`#my-hand .card[data-card-id="${CSS.escape(String(id))}"]`);
    if (node) rects.set(String(id), node.getBoundingClientRect());
  }
  fxPlayRects = { at: Date.now(), rects };
}

// renderField から呼ぶ。場のカードが変わったときだけ true を返し、呼び出し側が描き直す
function fxFieldChanged(state) {
  const sig = state.field.ownerId ? `${state.field.ownerId}:${state.field.cards.map((c) => c.id).join(',')}` : 'empty';
  if (sig === fxLastFieldSig) return false;
  fxLastFieldSig = sig;
  return true;
}

// 新しく描いた場のカードを、出した人の位置から飛ばしてくる
function fxAnimateFieldCards(wrap, state, freshEffects) {
  const ownerId = state.field.ownerId;
  const cards = Array.from(wrap.querySelectorAll('.card'));
  if (!ownerId || cards.length === 0) return;

  const strong = state.field.cards.some((c) => c.joker) || state.field.kind === 'stairs' || state.field.cards.length >= 3 ||
    (freshEffects || []).some((e) => e.type === 'revolution' || e.type === 'revolutionReturn' || e.type === 'spade3');
  if (strong && fxEnabled()) fxRestartClass(wrap.closest('.table-felt'), 'fx-strong', 1300);

  if (!fxMotionAllowed() || typeof Element.prototype.animate !== 'function') return;

  const mine = ownerId === myPlayerId && fxPlayRects && Date.now() - fxPlayRects.at < FX_FLY_MEMORY_MS;
  const chip = document.querySelector(`#game-top [data-player-id="${CSS.escape(String(ownerId))}"]`);
  const chipRect = chip ? chip.getBoundingClientRect() : null;

  cards.forEach((node, i) => {
    const to = node.getBoundingClientRect();
    if (!to.width) return;
    const from = (mine && fxPlayRects.rects.get(node.dataset.cardId)) || chipRect;
    if (!from) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const s = mine ? Math.max(0.5, Math.min(1.6, from.width / to.width)) : 0.35;
    node.classList.add('fx-flown');
    node.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${s}) rotate(${mine ? 0 : -14}deg)`, opacity: mine ? 1 : 0 },
        { offset: 0.7, transform: 'translate(0, 0) scale(1.08) rotate(0deg)', opacity: 1 },
        { transform: 'translate(0, 0) scale(1) rotate(0deg)', opacity: 1 },
      ],
      { duration: 440, delay: i * 45, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }
    );
  });
  if (mine) fxPlayRects = null;
}

// ---------- ゲーム終了 ----------

// renderResult から呼ぶ。終了を初めて表示したときだけ紙吹雪と順位の発表演出をする
function fxDecorateResult(state, list) {
  if (!state.ended) {
    fxResultCelebrated = false;
    return;
  }
  const items = Array.from(list.children);
  items.forEach((li, i) => {
    const r = state.finalRanking[i];
    if (r && r.rank === 1) li.classList.add('fx-first');
  });
  if (fxResultCelebrated) return;
  fxResultCelebrated = true;
  if (!fxEnabled()) return;
  // 下の順位から順に発表して、最後に1位を出す
  const n = items.length;
  items.forEach((li, i) => {
    li.classList.add('fx-reveal');
    li.style.animationDelay = `${(n - 1 - i) * 0.32}s`;
  });
  const me = state.finalRanking.find((r) => r.id === myPlayerId);
  setTimeout(() => fxConfetti(me && me.rank === 1 ? 220 : 130), (n - 1) * 320 + 200);
}


// ---------- 席と場の上の短い演出（パス・受け渡し・捨て札・流れ・時間切れ・離脱） ----------
// 画面上部の文字ログの代わりに、「誰が・何を・誰に」したかを、その人の席と場の上で動きとして見せる。
// 演出をオフにした端末では、従来どおり文字のポップアップ（main.js#renderLog）で伝える。

const FX_ACTION_TYPES = new Set(['pass', 'flow', 'give', 'exchange', 'discard', 'bomb', 'timeout', 'leave']);
const fxActionQueue = [];
const FX_MINI_CARD_W = 34;
// 捨て札は、場に並べて誰の何のカードか見せてから燃やす（全員が気付けるよう長めにする）
const FX_BURN_HOLD_MS = 1100;  // 場に着いてから燃え始めるまで
const FX_BURN_MS = 1700;       // 燃え始めてから消えるまで

function fxChipNode(playerId) {
  return document.querySelector(`#game-top [data-player-id="${CSS.escape(String(playerId))}"]`);
}

// 画面からはみ出した位置を、画面の内側に収める
function fxClampRect(r) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const cx = Math.min(w - 24, Math.max(24, r.left + r.width / 2));
  const cy = Math.min(h - 24, Math.max(24, r.top + r.height / 2));
  return { cx, cy, width: r.width, height: r.height };
}

function fxSeatPoint(playerId) {
  const chip = fxChipNode(playerId);
  if (!chip) return null;
  return fxClampRect(chip.getBoundingClientRect());
}

// カードが行き来する場所。自分なら手札、他の人なら席
function fxHandOrSeatPoint(playerId) {
  if (playerId === myPlayerId) {
    const hand = document.querySelector('#my-hand');
    if (hand) {
      const r = hand.getBoundingClientRect();
      if (r.width) return fxClampRect({ left: r.left, top: r.top + r.height * 0.25, width: r.width, height: r.height * 0.5 });
    }
  }
  return fxSeatPoint(playerId);
}

function fxTablePoint() {
  const felt = document.querySelector('.table-felt');
  const r = felt && felt.getBoundingClientRect();
  if (r && r.width) return fxClampRect(r);
  return { cx: window.innerWidth / 2, cy: window.innerHeight * 0.45, width: 0, height: 0 };
}

function fxPlaceAt(node, pt) {
  node.style.left = `${pt.cx}px`;
  node.style.top = `${pt.cy}px`;
}

// 席の上に押される判子のような表示
function fxStamp(playerId, text, variant, sub) {
  const pt = fxSeatPoint(playerId);
  if (!pt) return;
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = `fx-stamp fx-stamp-${variant}`;
  if (!fxMotionAllowed()) node.classList.add('fx-still');
  node.appendChild(Object.assign(document.createElement('span'), { className: 'fx-stamp-main', textContent: text }));
  if (sub) node.appendChild(Object.assign(document.createElement('span'), { className: 'fx-stamp-sub', textContent: sub }));
  fxPlaceAt(node, pt);
  layer.appendChild(node);
  setTimeout(() => node.remove(), 1500);
}

// 席の横に浮かぶ「+2」「-3」
function fxFloatCount(pt, text, positive, delay = 0) {
  if (!pt) return;
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = `fx-count ${positive ? 'plus' : 'minus'}`;
  node.textContent = text;
  node.style.animationDelay = `${delay}ms`;
  fxPlaceAt(node, { cx: pt.cx + 18, cy: pt.cy - 6 });
  layer.appendChild(node);
  setTimeout(() => node.remove(), 1400 + delay);
}

// 場の中央に出る短い文字（「場が流れた」など）
function fxTableCaption(text, variant) {
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = `fx-caption fx-caption-${variant}`;
  if (!fxMotionAllowed()) node.classList.add('fx-still');
  node.appendChild(Object.assign(document.createElement('span'), { textContent: text }));
  fxPlaceAt(node, fxTablePoint());
  layer.appendChild(node);
  setTimeout(() => node.remove(), 1300);
}

function fxMiniCard(card) {
  let node;
  if (card) {
    node = renderCardEl(card, {});
  } else {
    node = document.createElement('div');
    node.className = 'card fx-card-back';
  }
  node.classList.add('fx-fly-card');
  node.style.setProperty('--cw', `${FX_MINI_CARD_W}px`);
  return node;
}

// カードを from から to へ弧を描いて飛ばす。end は 'land'（受け取る）か 'burn'（捨てて消える）
function fxFlyCards(from, to, cards, count, end, delay = 0, label = '') {
  if (!from || !to) return;
  const layer = document.querySelector('#fx-layer');
  const n = Math.min(count, 6); // 多すぎると見づらいので最大6枚まで
  const canAnimate = fxMotionAllowed() && typeof Element.prototype.animate === 'function';
  if (!canAnimate) return;
  if (end === 'burn' && label) fxBurnLabel(to, label, delay + 620 + (n - 1) * 70);
  for (let i = 0; i < n; i++) {
    const card = cards ? cards[i] : null;
    const node = fxMiniCard(card);
    node.style.left = '0px';
    node.style.top = '0px';
    layer.appendChild(node);
    const w = FX_MINI_CARD_W;
    const h = w * 1.46;
    const spreadX = (i - (n - 1) / 2) * 14;
    const x0 = from.cx - w / 2 + spreadX * 0.4;
    const y0 = from.cy - h / 2;
    const x1 = to.cx - w / 2 + spreadX;
    const y1 = to.cy - h / 2;
    const mx = (x0 + x1) / 2;
    const my = Math.min(y0, y1) - 46 - Math.abs(x1 - x0) * 0.08; // 弧の頂点
    const rot = (i - (n - 1) / 2) * 8;
    const start = delay + i * 70;
    const fly = node.animate(
      [
        { transform: `translate(${x0}px, ${y0}px) scale(0.55) rotate(${-20 + rot}deg)`, opacity: 0 },
        { offset: 0.15, opacity: 1 },
        { offset: 0.5, transform: `translate(${mx}px, ${my}px) scale(1.05) rotate(${rot * 0.5}deg)`, opacity: 1 },
        { transform: `translate(${x1}px, ${y1}px) scale(${end === 'burn' ? 0.95 : 0.7}) rotate(${rot}deg)`, opacity: 1 },
      ],
      { duration: 620, delay: start, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'both' }
    );
    fly.onfinish = () => {
      if (end === 'burn') {
        // 着地後しばらく並べて見せ、縁から赤く焦げて、煙を上げながら燃え尽きる
        const base = `translate(${x1}px, ${y1}px) scale(0.95) rotate(${rot}deg)`;
        const burn = node.animate(
          [
            { transform: base, opacity: 1, filter: 'brightness(1) sepia(0) blur(0px)' },
            { offset: 0.12, transform: `translate(${x1}px, ${y1 - 4}px) scale(1.02) rotate(${rot}deg)`, filter: 'brightness(1.15) sepia(0.2) blur(0px)', opacity: 1 },
            { offset: 0.4, transform: base, filter: 'brightness(1.4) sepia(0.6) saturate(2) blur(0px)', opacity: 1 },
            { offset: 0.65, filter: 'brightness(1.9) sepia(1) saturate(4) hue-rotate(-20deg) blur(0px)', opacity: 1 },
            { offset: 0.85, transform: `translate(${x1}px, ${y1 - 14}px) scale(0.8) rotate(${rot + 12}deg)`, filter: 'brightness(0.8) sepia(1) saturate(3) hue-rotate(-30deg) blur(1px)', opacity: 0.8 },
            { transform: `translate(${x1}px, ${y1 - 34}px) scale(0.5) rotate(${rot + 25}deg)`, opacity: 0, filter: 'brightness(0.3) blur(4px)' },
          ],
          { duration: FX_BURN_HOLD_MS + FX_BURN_MS, easing: 'linear', fill: 'forwards' }
        );
        burn.onfinish = () => node.remove();
        if (i === 0) {
          const embers = ['#ffb347', '#ff6a00', '#5a5a5a', '#ffe0b0'];
          // 燃え始め・燃え盛り・燃え尽きの3回に分けて火の粉を出す
          setTimeout(() => fxBurst(to.cx, to.cy, embers, 14 + n * 3), FX_BURN_HOLD_MS * 0.6);
          setTimeout(() => fxBurst(to.cx, to.cy, embers, 26 + n * 6), FX_BURN_HOLD_MS + FX_BURN_MS * 0.3);
          setTimeout(() => fxBurst(to.cx, to.cy - 20, ['#ff8a3d', '#6b6b6b', '#8a8a8a'], 18 + n * 4), FX_BURN_HOLD_MS + FX_BURN_MS * 0.75);
        }
      } else {
        node.remove();
        if (i === n - 1) fxArrivePulse(to);
      }
    };
  }
}

// 燃えているカードの下に「誰のカードか」を出す
function fxBurnLabel(pt, text, delay) {
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = 'fx-burn-label';
  node.textContent = text;
  node.style.animationDelay = `${delay}ms`;
  node.style.setProperty('--burn-total', `${FX_BURN_HOLD_MS + FX_BURN_MS}ms`);
  fxPlaceAt(node, { cx: pt.cx, cy: pt.cy + FX_MINI_CARD_W * 0.73 + 16 });
  layer.appendChild(node);
  setTimeout(() => node.remove(), delay + FX_BURN_HOLD_MS + FX_BURN_MS + 200);
}

// カードが届いた席がふわっと光る
function fxArrivePulse(pt) {
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = 'fx-arrive';
  fxPlaceAt(node, pt);
  layer.appendChild(node);
  setTimeout(() => node.remove(), 700);
}

// 場のカードが流れて消える（場が空になったときに main.js#renderField から呼ぶ）
function fxSweepField(oldCardNodes) {
  if (!fxMotionAllowed() || typeof Element.prototype.animate !== 'function') return;
  const layer = document.querySelector('#fx-layer');
  oldCardNodes.forEach((src, i) => {
    const r = src.getBoundingClientRect();
    if (!r.width) return;
    const node = src.cloneNode(true);
    node.classList.add('fx-swept');
    node.style.setProperty('--cw', `${r.width}px`);
    node.style.left = `${r.left}px`;
    node.style.top = `${r.top}px`;
    layer.appendChild(node);
    const a = node.animate(
      [
        { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
        { offset: 0.25, transform: 'translate(-10px, -4px) rotate(-3deg)', opacity: 1 },
        { transform: `translate(${window.innerWidth * 0.55}px, ${-30 - i * 6}px) rotate(${24 + i * 6}deg)`, opacity: 0 },
      ],
      { duration: 640, delay: i * 40, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'forwards' }
    );
    a.onfinish = () => node.remove();
  });
  const streak = document.createElement('div');
  streak.className = 'fx-flow-streak';
  fxPlaceAt(streak, fxTablePoint());
  layer.appendChild(streak);
  setTimeout(() => streak.remove(), 800);
}

// Qボンバーで指定された数字が場の中央で弾ける
function fxBombNumbers(numbers) {
  const layer = document.querySelector('#fx-layer');
  const node = document.createElement('div');
  node.className = 'fx-bomb';
  if (!fxMotionAllowed()) node.classList.add('fx-still');
  numbers.forEach((n, i) => {
    const tok = document.createElement('span');
    tok.className = 'fx-bomb-num';
    tok.textContent = RANK_LABEL[n] || String(n);
    tok.style.animationDelay = `${i * 110}ms`;
    node.appendChild(tok);
  });
  const pt = fxTablePoint();
  fxPlaceAt(node, pt);
  layer.appendChild(node);
  setTimeout(() => fxBurst(pt.cx, pt.cy, FX_THEMES.orange.particle, 90), 520 + numbers.length * 110);
  setTimeout(() => node.remove(), 1500 + numbers.length * 110);
}

const FX_TIMEOUT_SUB = {
  pass: '自動でパス',
  play: '自動で出した',
  qbomber: '数字を自動で選んだ',
  sevenGive: '自動で渡した',
  tenDiscard: '自動で捨てた',
  classExchange: '自動で返した',
};

// renderGame の最後に呼ぶ。たまった演出を少しずつずらして再生する。
// 捨て札が燃えている間に来た演出は、燃え終わってからまとめて再生する
function fxPlayActions() {
  if (fxActionQueue.length === 0) return;
  const busy = fxBusyMs();
  if (busy > 0) {
    clearTimeout(fxPlayActionsTimer);
    fxPlayActionsTimer = setTimeout(fxPlayActions, busy + 40);
    return;
  }
  const batch = fxActionQueue.splice(0, fxActionQueue.length);
  const timedOutPass = new Set(batch.filter((e) => e.type === 'timeout' && e.what === 'pass').map((e) => e.playerId));
  const hasBomb = batch.some((e) => e.type === 'bomb');
  const discards = batch.filter((e) => e.type === 'discard');
  const discardTotal = discards.length;
  const discardIndex = new Map(discards.map((e, i) => [e, i]));
  let step = 0;
  let burnEnd = 0; // このまとまりの中で捨て札が燃え終わるまでの時間。あとに続く演出はそれまで待たせる
  const motion = fxMotionAllowed() && typeof Element.prototype.animate === 'function';
  for (const e of batch) {
    const delay = Math.max(step * 90, e.type === 'discard' ? 0 : burnEnd);
    switch (e.type) {
      case 'pass':
        if (timedOutPass.has(e.playerId)) break; // 時間切れの判子にまとめる
        setTimeout(() => fxStamp(e.playerId, 'パス', 'pass'), delay);
        step++;
        break;
      case 'timeout':
        setTimeout(() => fxStamp(e.playerId, '時間切れ', 'timeout', FX_TIMEOUT_SUB[e.what] || ''), delay);
        step++;
        break;
      case 'leave':
        setTimeout(() => fxStamp(e.playerId, '離脱', 'leave'), delay);
        step++;
        break;
      case 'flow':
        setTimeout(() => fxTableCaption('場が流れた', 'flow'), delay);
        break;
      case 'give':
      case 'exchange': {
        const from = fxHandOrSeatPoint(e.playerId);
        const to = fxHandOrSeatPoint(e.toPlayerId);
        const d0 = delay;
        if (e.type === 'exchange') setTimeout(() => fxStamp(e.playerId, e.kind === 'tribute' ? '献上' : '返却', 'exchange'), d0);
        fxFlyCards(from, to, e.cards || null, e.count, 'land', d0);
        fxFloatCount(fxSeatPoint(e.playerId), `-${e.count}`, false, d0);
        fxFloatCount(fxSeatPoint(e.toPlayerId), `+${e.count}`, true, d0 + 620);
        step++;
        break;
      }
      case 'bomb':
        if (Array.isArray(e.numbers) && e.numbers.length) setTimeout(() => fxBombNumbers(e.numbers), delay);
        break;
      case 'discard': {
        // Qボンバーの廃棄は、指定数字が弾けたあとに全員の席から一斉に飛ばす。
        // 何人分も重ならないよう、場の上で横にずらして並べる
        const isBomb = e.reason === 'qbomber';
        const d0 = isBomb && hasBomb ? 700 + step * 60 : delay;
        const table = fxTablePoint();
        const k = discardIndex.get(e) || 0;
        const offset = (k - (discardTotal - 1) / 2) * Math.min(96, (window.innerWidth * 0.8) / Math.max(1, discardTotal));
        const to = { ...table, cx: table.cx + offset };
        const name = fxPlayerName(e.playerId);
        const label = name ? `${name}が${e.count}枚捨てた` : `${e.count}枚捨てた`;
        fxFlyCards(fxHandOrSeatPoint(e.playerId), to, e.cards || null, e.count, 'burn', d0, label);
        fxFloatCount(fxSeatPoint(e.playerId), `-${e.count}`, false, d0);
        if (motion) {
          const shown = Math.min(e.count, 6);
          burnEnd = Math.max(burnEnd, d0 + 620 + (shown - 1) * 70 + FX_BURN_HOLD_MS + FX_BURN_MS + 150);
        }
        step++;
        break;
      }
      default:
        break;
    }
  }
  if (burnEnd > 0) fxBusyUntil = Math.max(fxBusyUntil, Date.now() + burnEnd);
}

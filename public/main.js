'use strict';

const SUIT_MARK = { S: '♠', H: '♥', D: '♦', C: '♣' };
const RANK_LABEL = { 3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'10',11:'J',12:'Q',13:'K',14:'A',15:'2' };
const ALL_NORMAL_RANKS = [14,15,3,4,5,6,7,8,9,10,11,12,13]; // A,2,3..K の順で表示

// 階級制（連続対戦オプション）の表示ラベル。平民はバッジを表示しない。
const CLASS_LABEL = { daifugo: '大富豪', fugo: '富豪', hinmin: '貧民', daihinmin: '大貧民' };
const CLASS_ICON = { daifugo: '👑', fugo: '🥂', hinmin: '💦', daihinmin: '💀' };

// アイコン写真は各プレイヤーが端末から選んでアップロードする。
// 保存時に円形の表示範囲どおり小さな正方形（AVATAR_OUT_PX）へ切り抜いて圧縮し、
// data URL として端末（localStorage）に保存、ルーム参加時にサーバーへ送る。
// サーバーはメモリに置くだけなので、無料プランの再起動やスリープでも端末側から復元できる。
const AVATAR_OUT_PX = 160;
const AVATAR_JPEG_QUALITY = 0.82;
const AVATAR_MAX_DATAURL_LEN = 90000; // サーバー側の上限（server/roomManager.js）と揃える
const AVATAR_MAX_FILE_BYTES = 20 * 1024 * 1024; // 元ファイルの上限（読み込み負荷対策）
const AVATAR_DATAURL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;

const socket = io();

// ---------- ローカル状態 ----------
let myPlayerId = null;
let myRoomCode = null;
let myName = null;

let latestLobby = null;
let latestGame = null;

let selectedCardIds = new Set();
let pendingStairsPlay = null; // { cardIds, suit, options }
let qbomberPicked = new Set();
let sevenSelected = []; // cardId の配列（選択順）
let sevenAssign = {};   // cardId -> toPlayerId
let tenSelected = [];   // cardId の配列（選択順）
let exchangeSelected = []; // cardId の配列（選択順、カード交換で返す側）

let resultModalOpenedFor = null; // 二重表示防止

let myAvatar = loadAvatar(); // { image: 'data:image/jpeg;base64,...' } | null
let avatarEditorDraft = null; // モーダル編集中の作業用 { src, scale, offsetX, offsetY }
let avatarEditorDragging = false;
let lastFieldSignature = null;
let justPlayed = null; // { playerId, ts } 直前に誰がカードを出したか（アニメーション用）

// ---------- ユーティリティ ----------
function $(sel) { return document.querySelector(sel); }
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function showToast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function showScreen(name) {
  for (const s of ['home', 'lobby', 'game']) {
    $(`#screen-${s}`).classList.toggle('hidden', s !== name);
  }
}

function saveSession(session) {
  localStorage.setItem('daifugo_session', JSON.stringify(session));
}
function loadSession() {
  try { return JSON.parse(localStorage.getItem('daifugo_session')); } catch { return null; }
}
function clearSession() {
  localStorage.removeItem('daifugo_session');
}

function cardLabel(card) {
  if (card.joker) return 'JOKER';
  return `${SUIT_MARK[card.suit]}${RANK_LABEL[card.rank]}`;
}

function renderCardEl(card, opts = {}) {
  const c = el('div', 'card' + (card.joker ? ' joker' : ` suit-${card.suit}`) + (opts.small ? ' small' : '') + (opts.fieldCard ? ' field-card' : ''));
  if (card.joker) {
    c.innerHTML = `<div class="card-corner">JOKER</div><div class="card-center">🃏</div>`;
  } else {
    const mark = SUIT_MARK[card.suit];
    const label = RANK_LABEL[card.rank];
    c.innerHTML = `<div class="card-corner"><span class="corner-rank">${label}</span><span class="corner-suit">${mark}</span></div><div class="card-center">${mark}</div>`;
  }
  c.dataset.cardId = card.id; // 場へ飛んでいく演出で、手札上の位置を探すのに使う（fx.js）
  if (opts.selected) c.classList.add('selected');
  if (opts.onClick) c.addEventListener('click', opts.onClick);
  return c;
}

function stringToHue(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function avatarInitial(name) {
  return (name || '?').trim().charAt(0).toUpperCase() || '?';
}

function vibrate(ms) {
  try { if (navigator.vibrate) navigator.vibrate(ms); } catch { /* noop */ }
}

// ---------- アイコン（アバター） ----------

function clampNum(n, min, max) { return Math.min(max, Math.max(min, n)); }

// zoom倍率のとき、円形バッジ内に隙間を作らずパンできるオフセットの最大値（%）
function maxAvatarOffset(scale) {
  return 50 * (1 - 1 / Math.max(1, scale));
}

function clampAvatarOffsets(avatar) {
  if (!avatar) return avatar;
  const max = maxAvatarOffset(avatar.scale);
  return { ...avatar, offsetX: clampNum(avatar.offsetX, -max, max), offsetY: clampNum(avatar.offsetY, -max, max) };
}

// 保存・受信したアイコンを検証する。旧形式（プリセットID）や不正な値は null（イニシャル表示）にする
function normalizeAvatar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const image = raw.image;
  if (typeof image !== 'string' || image.length > AVATAR_MAX_DATAURL_LEN || !AVATAR_DATAURL_RE.test(image)) return null;
  return { image };
}

function avatarImageSrc(avatar) {
  return avatar && typeof avatar.image === 'string' && AVATAR_DATAURL_RE.test(avatar.image) ? avatar.image : null;
}

function loadAvatar() {
  try {
    const raw = JSON.parse(localStorage.getItem('daifugo_avatar'));
    const avatar = normalizeAvatar(raw);
    // 旧形式（プリセット写真のID）は使えなくなったので消しておく
    if (raw && !avatar) localStorage.removeItem('daifugo_avatar');
    return avatar;
  } catch {
    return null;
  }
}

function saveAvatarLocal(avatar) {
  try {
    if (avatar) localStorage.setItem('daifugo_avatar', JSON.stringify(avatar));
    else localStorage.removeItem('daifugo_avatar');
  } catch {
    showToast('この端末にアイコンを保存できませんでした');
  }
}

function avatarForPlayer(playerId) {
  if (playerId === myPlayerId) return myAvatar;
  const p = latestLobby && latestLobby.players.find((x) => x.id === playerId);
  if (p && p.isBot) return botAvatarFor(p);
  if (!p && latestGame) {
    // ロビーから外れたコンピューター（対戦後に席を譲った等）も、対戦中の表示はコンピューターの顔にする
    const gp = latestGame.players.find((x) => x.id === playerId);
    if (gp && gp.isBot) return botAvatarFor(gp);
  }
  return p ? p.avatar : null;
}

// ---------- コンピューターのアイコン ----------
// 写真の代わりに、コンピューターごとに色の違うロボットの顔を SVG で描く（外部の画像は使わない）
const BOT_PALETTES = [
  { a: '#4fd1ff', b: '#3a3dff', eye: '#b8f4ff' },
  { a: '#ff7ab6', b: '#8b2cff', eye: '#ffe0f0' },
  { a: '#ffcf4a', b: '#ff6a3d', eye: '#fff6d6' },
  { a: '#5ef2b0', b: '#0f8b8d', eye: '#dcfff2' },
  { a: '#b28cff', b: '#3b1f8f', eye: '#efe6ff' },
  { a: '#ff8f6b', b: '#c0264b', eye: '#ffe7dc' },
  { a: '#9fe870', b: '#2d7d32', eye: '#f0ffe0' },
  { a: '#7fb2ff', b: '#1b3a8a', eye: '#e3eeff' },
];

function botAvatarFor(p) {
  const m = /(\d+)$/.exec(p.name || '');
  const index = m ? (Number(m[1]) - 1) % BOT_PALETTES.length : stringToHue(p.id || '') % BOT_PALETTES.length;
  return { bot: true, index: Math.max(0, index) };
}

function botAvatarSvg(index, uid) {
  const c = BOT_PALETTES[index % BOT_PALETTES.length];
  const g = `bg${uid}`;
  const h = `hd${uid}`;
  const v = `vs${uid}`;
  return `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<defs>
<linearGradient id="${g}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c.a}"/><stop offset="1" stop-color="${c.b}"/></linearGradient>
<linearGradient id="${h}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#c9d3e6"/></linearGradient>
<linearGradient id="${v}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b2140"/><stop offset="1" stop-color="#0a0d1f"/></linearGradient>
</defs>
<rect width="64" height="64" fill="url(#${g})"/>
<circle cx="50" cy="12" r="14" fill="#ffffff" opacity="0.14"/>
<line x1="32" y1="10" x2="32" y2="17" stroke="#eef2fa" stroke-width="2.4" stroke-linecap="round"/>
<circle cx="32" cy="9" r="3.2" fill="${c.eye}"/>
<rect x="11" y="27" width="4" height="12" rx="2" fill="#dfe6f3"/>
<rect x="49" y="27" width="4" height="12" rx="2" fill="#dfe6f3"/>
<rect x="14" y="17" width="36" height="32" rx="11" fill="url(#${h})"/>
<rect x="18.5" y="23" width="27" height="15" rx="7.5" fill="url(#${v})"/>
<rect x="23" y="27.5" width="6" height="6" rx="3" fill="${c.eye}"/>
<rect x="35" y="27.5" width="6" height="6" rx="3" fill="${c.eye}"/>
<rect x="26" y="42" width="12" height="2.6" rx="1.3" fill="#9aa6bd"/>
<path d="M14 58 Q32 48 50 58 L50 64 L14 64 Z" fill="#ffffff" opacity="0.22"/>
</svg>`;
}
let botAvatarUid = 0;

// 円形の .avatar 要素に、写真アイコン or イニシャルのフォールバックを描画する
function applyAvatarVisual(container, avatar, name, colorKey) {
  container.innerHTML = '';
  container.classList.remove('avatar-bot');
  if (avatar && avatar.bot) {
    container.style.background = 'none';
    container.classList.add('avatar-bot');
    botAvatarUid += 1;
    container.innerHTML = botAvatarSvg(avatar.index || 0, botAvatarUid);
    return;
  }
  const src = avatarImageSrc(avatar);
  if (src) {
    container.style.background = 'none';
    const img = document.createElement('img');
    img.className = 'avatar-photo-inner';
    img.alt = '';
    img.draggable = false;
    // 画像が壊れている場合はイニシャル表示にフォールバックする
    img.addEventListener('error', () => applyAvatarVisual(container, null, name, colorKey), { once: true });
    img.src = src;
    container.appendChild(img);
  } else {
    container.textContent = avatarInitial(name);
    container.style.background = `hsl(${stringToHue(colorKey || name || '?')}, 55%, 42%)`;
  }
}

function sendAvatarToServer() {
  if (myPlayerId) socket.emit('player:avatar', { avatar: myAvatar });
}

// ---------- ソケットイベント ----------

socket.on('connect', () => {
  const saved = loadSession();
  if (saved && saved.roomCode && saved.playerId) {
    socket.emit('room:rejoin', { roomCode: saved.roomCode, playerId: saved.playerId });
  }
});

socket.on('joined', ({ playerId, roomCode, name }) => {
  myPlayerId = playerId;
  myRoomCode = roomCode;
  myName = name;
  saveSession({ playerId, roomCode, name });
});

socket.on('room:state', (state) => {
  latestLobby = state;
  const amIn = state.players.some((p) => p.id === myPlayerId);
  if (!amIn) {
    clearSession();
    if ($('#screen-home').classList.contains('hidden') === false) return;
    showScreen('home');
    return;
  }
  // 対戦中に入った人も、ゲーム画面で観戦しながら次の対戦を待つ
  if (state.started || state.gameOver) {
    showScreen('game');
    if (latestGame) renderTop(latestGame); // アイコン変更をゲーム画面にも即反映
  } else {
    lastLogLen = -1;
    showScreen('lobby');
  }
  renderLobby(state);
});

socket.on('game:state', (state) => {
  latestGame = state;
  renderGame(state);
});

socket.on('error', ({ message }) => showToast(message));

// 前の接続の席が残っていなかった（サーバーの再起動など）。ホームに戻って入り直してもらう
socket.on('session:expired', () => {
  clearSession();
  showScreen('home');
});

socket.on('game:needsChoice', ({ choiceType, suit, options, cardIds }) => {
  if (choiceType === 'stairsJokerExtend') {
    pendingStairsPlay = { cardIds, suit, options };
    renderStairsJokerModal();
  }
});

// ---------- ホーム画面 ----------

// ルームは1つだけなので、名前を入れて「参加する」を押すだけ
function joinRoom() {
  const name = $('#input-name').value.trim();
  if (!name) return showToast('名前を入力してください');
  try { localStorage.setItem('daifugo_name', name); } catch { /* noop */ }
  autoEnterFullscreen();
  socket.emit('room:join', { name, avatar: myAvatar });
}
$('#btn-join-room').addEventListener('click', joinRoom);
$('#input-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) joinRoom();
});
try {
  const savedName = localStorage.getItem('daifugo_name');
  if (savedName) $('#input-name').value = savedName;
} catch { /* noop */ }

function renderHomeAvatarPreview() {
  applyAvatarVisual($('#home-avatar-preview'), myAvatar, $('#input-name').value || myName, 'home-preview');
}
renderHomeAvatarPreview();
$('#input-name').addEventListener('input', renderHomeAvatarPreview);
$('#btn-open-avatar').addEventListener('click', () => openAvatarEditor());
$('#btn-open-avatar-lobby').addEventListener('click', () => openAvatarEditor());

// ---------- アイコン設定モーダル ----------

// 端末の写真を選ぶ。読み込んだ画像は編集中だけ object URL で表示する
let avatarEditorObjectUrl = null;

function releaseAvatarObjectUrl() {
  if (avatarEditorObjectUrl) {
    URL.revokeObjectURL(avatarEditorObjectUrl);
    avatarEditorObjectUrl = null;
  }
}

$('#btn-avatar-pick').addEventListener('click', () => $('#input-avatar-file').click());
$('#input-avatar-file').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; // 同じ写真を選び直しても change が届くように
  if (!file) return;
  if (!/^image\//.test(file.type || '')) return showToast('画像ファイルを選んでください');
  if (file.size > AVATAR_MAX_FILE_BYTES) return showToast('写真が大きすぎます（20MBまで）');
  releaseAvatarObjectUrl();
  avatarEditorObjectUrl = URL.createObjectURL(file);
  avatarEditorDraft = { src: avatarEditorObjectUrl, scale: 1, offsetX: 0, offsetY: 0 };
  updateAvatarEditorUI();
});

function updateAvatarEditorUI() {
  const hasPhoto = !!(avatarEditorDraft && avatarEditorDraft.src);
  $('#avatar-crop-empty').classList.toggle('hidden', hasPhoto);
  $('#avatar-zoom-field').classList.toggle('disabled', !hasPhoto);
  $('#btn-avatar-save').disabled = !hasPhoto;
  $('#btn-avatar-pick').textContent = hasPhoto ? '別の写真を選ぶ' : '写真を選ぶ';

  const photo = $('#avatar-crop-photo');
  const emptyText = $('#avatar-crop-empty');
  if (hasPhoto) {
    photo.onerror = () => {
      photo.removeAttribute('src');
      emptyText.textContent = 'この写真を読み込めませんでした';
      emptyText.classList.remove('hidden');
      $('#btn-avatar-save').disabled = true;
    };
    if (photo.getAttribute('src') !== avatarEditorDraft.src) photo.src = avatarEditorDraft.src;
    photo.style.setProperty('--zoom', avatarEditorDraft.scale);
    photo.style.setProperty('--tx', `${avatarEditorDraft.offsetX}%`);
    photo.style.setProperty('--ty', `${avatarEditorDraft.offsetY}%`);
    $('#avatar-zoom').value = Math.round(avatarEditorDraft.scale * 100);
  } else {
    photo.onerror = null;
    photo.removeAttribute('src');
    emptyText.textContent = '写真を選んでください';
  }
}

// 編集画面の見た目（object-fit: cover + scale + translate）と同じ範囲を正方形に切り抜いて圧縮する
function renderAvatarCrop(img, draft) {
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  if (!iw || !ih) return null;
  const base = Math.min(iw, ih);
  const side = base / draft.scale;
  const cx = iw / 2 - (draft.offsetX / 100) * base;
  const cy = ih / 2 - (draft.offsetY / 100) * base;
  const sx = clampNum(cx - side / 2, 0, iw - side);
  const sy = clampNum(cy - side / 2, 0, ih - side);
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_OUT_PX;
  canvas.height = AVATAR_OUT_PX;
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_OUT_PX, AVATAR_OUT_PX);
  for (const q of [AVATAR_JPEG_QUALITY, 0.7, 0.55]) {
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.length <= AVATAR_MAX_DATAURL_LEN && AVATAR_DATAURL_RE.test(url)) return url;
  }
  return null;
}

function openAvatarEditor() {
  const src = avatarImageSrc(myAvatar);
  avatarEditorDraft = src ? { src, scale: 1, offsetX: 0, offsetY: 0 } : null;
  updateAvatarEditorUI();
  $('#modal-avatar').classList.remove('hidden');
}

function closeAvatarEditor() {
  $('#modal-avatar').classList.add('hidden');
  avatarEditorDraft = null;
  releaseAvatarObjectUrl();
}

function refreshAllAvatarVisuals() {
  renderHomeAvatarPreview();
  if (latestLobby) renderLobby(latestLobby);
  if (latestGame) renderTop(latestGame);
}

$('#avatar-zoom').addEventListener('input', () => {
  if (!avatarEditorDraft || !avatarEditorDraft.src) return;
  avatarEditorDraft.scale = clampNum(Number($('#avatar-zoom').value) / 100, 1, 3);
  avatarEditorDraft = clampAvatarOffsets(avatarEditorDraft);
  updateAvatarEditorUI();
});

const avatarStage = $('#avatar-crop-stage');
let avatarDragStart = null; // { x, y, offsetX, offsetY }

avatarStage.addEventListener('pointerdown', (e) => {
  if (!avatarEditorDraft || !avatarEditorDraft.src) return;
  avatarEditorDragging = true;
  avatarStage.classList.add('dragging');
  avatarStage.setPointerCapture(e.pointerId);
  avatarDragStart = { x: e.clientX, y: e.clientY, offsetX: avatarEditorDraft.offsetX, offsetY: avatarEditorDraft.offsetY };
});
avatarStage.addEventListener('pointermove', (e) => {
  if (!avatarEditorDragging || !avatarDragStart) return;
  const rect = avatarStage.getBoundingClientRect();
  const dxPct = ((e.clientX - avatarDragStart.x) / rect.width) * 100 / avatarEditorDraft.scale;
  const dyPct = ((e.clientY - avatarDragStart.y) / rect.height) * 100 / avatarEditorDraft.scale;
  avatarEditorDraft.offsetX = avatarDragStart.offsetX + dxPct;
  avatarEditorDraft.offsetY = avatarDragStart.offsetY + dyPct;
  avatarEditorDraft = clampAvatarOffsets(avatarEditorDraft);
  updateAvatarEditorUI();
});
function stopAvatarDrag(e) {
  avatarEditorDragging = false;
  avatarStage.classList.remove('dragging');
  avatarDragStart = null;
  try { avatarStage.releasePointerCapture(e.pointerId); } catch { /* noop */ }
}
avatarStage.addEventListener('pointerup', stopAvatarDrag);
avatarStage.addEventListener('pointercancel', stopAvatarDrag);

$('#btn-avatar-save').addEventListener('click', () => {
  if (!avatarEditorDraft || !avatarEditorDraft.src) return;
  const image = renderAvatarCrop($('#avatar-crop-photo'), avatarEditorDraft);
  const next = image ? normalizeAvatar({ image }) : null;
  if (!next) return showToast('この写真はアイコンにできませんでした。別の写真を選んでください');
  myAvatar = next;
  saveAvatarLocal(myAvatar);
  sendAvatarToServer();
  refreshAllAvatarVisuals();
  closeAvatarEditor();
});
$('#btn-avatar-cancel').addEventListener('click', () => closeAvatarEditor());
$('#btn-avatar-clear').addEventListener('click', () => {
  myAvatar = null;
  saveAvatarLocal(null);
  sendAvatarToServer();
  refreshAllAvatarVisuals();
  closeAvatarEditor();
});

// ---------- ロビー画面 ----------

function renderLobby(state) {
  applyAvatarVisual($('#lobby-avatar-preview'), myAvatar, myName, myPlayerId);
  const list = $('#lobby-players');
  list.innerHTML = '';
  for (const p of state.players) {
    const li = el('li');
    if (!p.connected) li.classList.add('disconnected');
    const avatar = el('div', 'avatar');
    applyAvatarVisual(avatar, p.isBot ? botAvatarFor(p) : p.avatar, p.name, p.id);
    const dot = el('span', 'dot');
    const crown = el('span', 'crown', p.isOwner ? '👑' : '');
    const name = el('span', 'name', p.name + (p.id === myPlayerId ? '（あなた）' : ''));
    li.append(avatar, dot, crown, name);
    if (p.waiting) li.append(el('span', 'waiting-tag', '次の対戦から'));
    if (p.isBot) {
      li.classList.add('bot');
      li.append(el('span', 'bot-tag', 'コンピューター'));
      if (state.ownerId === myPlayerId && !state.started) {
        const rm = el('button', 'btn-mini bot-remove', '外す');
        rm.type = 'button';
        rm.addEventListener('click', () => socket.emit('room:removeBot', { playerId: p.id }));
        li.append(rm);
      }
    }
    if (!p.connected) li.append(el('span', 'hint', '切断中'));
    list.appendChild(li);
  }

  const isOwner = state.ownerId === myPlayerId;
  const addBotBtn = $('#btn-add-bot');
  const canAddBot = isOwner && !state.started && state.players.length < state.maxPlayers;
  addBotBtn.classList.toggle('hidden', !isOwner);
  $('#add-bot-hint').classList.toggle('hidden', !isOwner);
  addBotBtn.disabled = !canAddBot;
  const connectedCount = state.players.filter((p) => p.connected).length;
  const startBtn = $('#btn-start-game');
  startBtn.disabled = !(isOwner && connectedCount >= state.minPlayers);
  startBtn.textContent = state.gameOver ? 'もう一度プレイ' : 'ゲーム開始';

  const hint = $('#lobby-hint');
  if (!isOwner) hint.textContent = 'ルームオーナーの開始を待っています';
  else if (connectedCount < state.minPlayers) hint.textContent = `開始には あと${state.minPlayers - connectedCount}人 必要です（コンピューターも追加できます）`;
  else hint.textContent = `${state.players.length}人 参加中（最大${state.maxPlayers}人）`;

  const classToggle = $('#toggle-class-rule');
  const miyakoToggle = $('#toggle-miyako-ochi');
  classToggle.checked = !!state.classRule;
  classToggle.disabled = !isOwner;
  miyakoToggle.checked = !!state.miyakoOchi;
  miyakoToggle.disabled = !isOwner || !state.classRule;
  $('#row-miyako-ochi').classList.toggle('disabled', !state.classRule);
}

$('#btn-add-bot').addEventListener('click', () => {
  socket.emit('room:addBot');
});

$('#toggle-class-rule').addEventListener('change', (e) => {
  socket.emit('room:options', { classRule: e.target.checked });
});
$('#toggle-miyako-ochi').addEventListener('change', (e) => {
  socket.emit('room:options', { miyakoOchi: e.target.checked });
});

$('#btn-start-game').addEventListener('click', () => {
  autoEnterFullscreen();
  socket.emit('room:start');
});
$('#btn-leave-room').addEventListener('click', () => {
  socket.emit('room:leave');
  clearSession();
  showScreen('home');
});

// ---------- ゲーム画面 ----------

let timerInterval = null;

const CENTER_AVATAR_POP_MS = 1000;

// カードを出した瞬間、写真アイコンを設定している人だけ画面中央に一瞬アイコンをポップアップさせる
function showCenterAvatarPop(playerId, state) {
  const avatar = avatarForPlayer(playerId);
  if (!avatarImageSrc(avatar)) return;
  const p = state.players.find((x) => x.id === playerId);
  const layer = $('#center-avatar-pop');
  const item = el('div', 'center-avatar-pop-item');
  const face = el('div', 'avatar center-avatar-pop-avatar');
  applyAvatarVisual(face, avatar, p ? p.name : '', playerId);
  item.appendChild(face);
  layer.appendChild(item);
  setTimeout(() => item.remove(), CENTER_AVATAR_POP_MS);
}

function renderGame(state) {
  // 新しく起きた特殊効果（革命・8切りなど）。演出と「誰が何をしたか」の表示に使う（fx.js）
  const freshEffects = fxIngest(state);
  const fieldSig = state.field.ownerId
    ? `${state.field.ownerId}:${state.field.cards.map((c) => c.id).join(',')}`
    : null;
  if (fieldSig && fieldSig !== lastFieldSignature) {
    justPlayed = { playerId: state.field.ownerId, ts: Date.now() };
    // 大きなカットインが出るときは、そちらに出した人のアイコンが出るので中央のアイコン表示は重ねない
    if (!fxHasBigCutIn(freshEffects, state.field.ownerId)) showCenterAvatarPop(state.field.ownerId, state);
  }
  lastFieldSignature = fieldSig;

  renderTop(state);
  renderBadges(state);
  fxRenderHistory();
  renderSpecialBanner(state);
  renderField(state, freshEffects);
  renderTimer(state);
  renderLog(state);
  renderHand(state);
  renderPendingModals(state);
  renderConfirm(state);
  renderSpectator(state);
  renderResult(state);
  if (pendingStairsPlay && (state.currentPlayerId !== myPlayerId || state.pendingAction)) {
    pendingStairsPlay = null;
  }
  renderStairsJokerModal();
  // 捨て札が燃える演出は、次の演出より先に始めて「燃え終わるまで次を待つ」目印を立てる（fx.js）
  fxPlayActions();
  fxPlayNext();
}

// ---------- 観戦（対戦中に入った人） ----------

function amInGame(state) {
  return !!(state && state.players.some((p) => p.id === myPlayerId));
}

function renderSpectator(state) {
  const spectating = !amInGame(state) && !state.ended;
  $('#spectator-banner').classList.toggle('hidden', !spectating);
  $('.game-bottom').classList.toggle('spectating', spectating);
}

// ---------- 確認（7わたし・Qボンバー・カード交換で、渡される／捨てる人がOKを押す） ----------

let confirmSentKey = null; // OKを送った確認（サーバーの返事が来るまで出し直さない）
let confirmRetryTimer = null;

function confirmKey(notice, state) {
  if (!notice) return null;
  return `${notice.kind}|${(notice.cards || []).map((c) => c.id).join(',')}|${state.confirm ? state.confirm.deadline : ''}`;
}

function cardsText(cards) {
  return (cards || []).map((c) => cardLabel(c)).join('・');
}

function playerNameOf(state, id) {
  const p = state.players.find((x) => x.id === id);
  return p ? p.name : '';
}

function confirmContent(state, n) {
  const from = n.fromPlayerId ? playerNameOf(state, n.fromPlayerId) : '';
  const cls = (c) => CLASS_LABEL[c] || '平民';
  switch (n.kind) {
    case 'sevenReceive':
      return { title: '7わたし', who: n.fromPlayerId, text: `${from}さんから ${cardsText(n.cards)} を渡されました。`, button: 'OK' };
    case 'qbomber': {
      const nums = (n.numbers || []).map((r) => RANK_LABEL[r] || r).join('・');
      const text = `${from}さんのQボンバー（${nums}）で、${cardsText(n.cards)} を捨てました。` + (n.finished ? '手札がなくなったので上がりです。' : '');
      return { title: 'Qボンバー', who: n.fromPlayerId, text, button: 'OK' };
    }
    case 'tributeGive': {
      const to = playerNameOf(state, n.toPlayerId);
      return { title: 'カード交換', who: n.toPlayerId, text: `${cls(n.myClass)}なので、このカードを ${to}さん（${cls(n.toClass)}）へ渡します。`, button: '渡す' };
    }
    case 'returnReceive':
      return { title: 'カード交換', who: n.fromPlayerId, text: `${from}さん（${cls(n.fromClass)}）から ${cardsText(n.cards)} を受け取りました。`, button: 'OK' };
    default:
      return { title: '確認', who: null, text: '', button: 'OK' };
  }
}

function renderConfirm(state) {
  const modal = $('#modal-confirm');
  const notice = state.myConfirm;
  clearTimeout(confirmRetryTimer);
  const key = confirmKey(notice, state);
  if (!notice || state.ended || key === confirmSentKey) {
    modal.classList.add('hidden');
    if (!notice) confirmSentKey = null;
    return;
  }
  // 捨て札が燃えている間は出さず、燃え終わってから出す
  const busy = fxBusyMs();
  if (busy > 0) {
    modal.classList.add('hidden');
    confirmRetryTimer = setTimeout(() => { if (latestGame) renderConfirm(latestGame); }, busy + 60);
    return;
  }
  const c = confirmContent(state, notice);
  $('#confirm-title').textContent = c.title;
  $('#confirm-text').textContent = c.text;
  const face = $('#confirm-avatar');
  if (c.who) {
    face.classList.remove('hidden');
    applyAvatarVisual(face, avatarForPlayer(c.who), playerNameOf(state, c.who), c.who);
  } else {
    face.classList.add('hidden');
  }
  const wrap = $('#confirm-cards');
  wrap.innerHTML = '';
  for (const card of notice.cards || []) wrap.appendChild(renderCardEl(card, { small: true }));
  $('#confirm-sub').textContent = 'しばらく押さないと自動で進みます';
  const btn = $('#btn-confirm-ok');
  btn.textContent = c.button;
  btn.dataset.key = key;
  if (modal.classList.contains('hidden')) vibrate(25);
  modal.classList.remove('hidden');
}

$('#btn-confirm-ok').addEventListener('click', () => {
  confirmSentKey = $('#btn-confirm-ok').dataset.key || null;
  $('#modal-confirm').classList.add('hidden');
  socket.emit('game:confirm');
});

// ---------- 階段ジョーカー役割選択 モーダル ----------

function renderStairsJokerModal() {
  const modal = $('#modal-stairs-joker');
  if (!pendingStairsPlay) {
    modal.classList.add('hidden');
    return;
  }
  modal.classList.remove('hidden');
  const { cardIds, suit, options } = pendingStairsPlay;
  const myHand = (latestGame && latestGame.myHand) || [];
  const selectedCards = cardIds.map((id) => myHand.find((c) => c.id === id)).filter(Boolean);
  const nonJokerRanks = new Set(selectedCards.filter((c) => !c.joker).map((c) => c.rank));

  const grid = $('#stairs-joker-options');
  grid.innerHTML = '';
  for (const opt of options) {
    const ranks = [];
    for (let r = opt.finalMin; r <= opt.finalMax; r++) ranks.push(r);
    const label = ranks
      .map((r) => (nonJokerRanks.has(r) ? RANK_LABEL[r] : `[${RANK_LABEL[r]}]`))
      .join(' ');
    const chip = el('div', 'chip', `${SUIT_MARK[suit]} ${label}`);
    chip.addEventListener('click', () => {
      fxRememberPlayRects(cardIds);
      socket.emit('game:play', { cardIds, stairsChoice: { extendDown: opt.extendDown } });
      pendingStairsPlay = null;
      renderStairsJokerModal();
    });
    grid.appendChild(chip);
  }
}

const RANK_MEDAL = { 1: '🥇', 2: '🥈', 3: '🥉' };
const STATUS_LABEL = { foul: '反則負け', left: '離脱', miyakoOchi: '都落ち' };

function renderTop(state) {
  const top = $('#game-top');
  top.innerHTML = '';
  // 7人・8人のときは席を小さくして、スマホの横幅に収める
  top.classList.toggle('many', state.players.length >= 7);
  top.classList.toggle('crowded', state.players.length >= 8);
  for (const p of state.players) {
    const chip = el('div', 'player-chip');
    if (p.isCurrentTurn) chip.classList.add('turn');
    if (p.status === 'finished') chip.classList.add('finished');
    if (p.status === 'foul' || p.status === 'left' || p.status === 'miyakoOchi') chip.classList.add('gone');
    if (p.id === myPlayerId && p.status === 'active') {
      chip.classList.add('me-tappable');
      chip.addEventListener('click', () => {
        $('#modal-forfeit').classList.remove('hidden');
      });
    }
    if (p.rank) {
      const medal = RANK_MEDAL[p.rank];
      const b = el('div', 'pbadge' + (medal ? ' medal' : ''), medal || `${p.rank}位`);
      chip.appendChild(b);
    }
    if (p.class && CLASS_LABEL[p.class]) {
      const clsBadge = el('div', `class-badge class-${p.class}`, `${CLASS_ICON[p.class]}${CLASS_LABEL[p.class]}`);
      chip.appendChild(clsBadge);
    }
    const avatarWrap = el('div', 'avatar-wrap');
    const ring = el('div', 'avatar-ring');
    const avatar = el('div', 'avatar');
    applyAvatarVisual(avatar, avatarForPlayer(p.id), p.name, p.id);
    if (justPlayed && justPlayed.playerId === p.id && Date.now() - justPlayed.ts < 900) {
      avatar.classList.add('just-played');
    }
    avatarWrap.append(ring, avatar);
    if (p.id === myPlayerId) {
      const editBtn = el('div', 'avatar-edit-mini', '✎');
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAvatarEditor();
      });
      avatarWrap.appendChild(editBtn);
    }
    const name = el('div', 'pname', p.name + (p.id === myPlayerId ? '（あなた）' : '') + (p.autoMode && !p.isBot ? ' 🤖' : '') + (!p.connected ? ' 📶' : ''));
    const count = el('div', 'pcount', p.status === 'active' ? `${p.handCount}枚` : (p.status === 'finished' ? '上がり' : STATUS_LABEL[p.status] || '離脱'));
    chip.append(avatarWrap, name, count);
    fxDecorateChip(chip, p.id); // 直前に特殊効果を出した人に、効果名のタグと光る枠を付ける
    top.appendChild(chip);
  }
}

function renderBadges(state) {
  const wrap = $('#status-badges');
  wrap.innerHTML = '';
  if (state.revolution) wrap.appendChild(el('span', 'badge revolution', '革命中'));
  if (state.jbackActive) wrap.appendChild(el('span', 'badge jback', 'Jバック'));
  if (state.shibari && state.shibari.length) {
    wrap.appendChild(el('span', 'badge shibari', `縛り: ${state.shibari.map((s) => SUIT_MARK[s]).join('')}`));
  }
}

// 手札から選ぶ特殊操作（中央エリアのパネルで操作するもの）
const PANEL_ACTION_TYPES = ['sevenGive', 'tenDiscard', 'classExchange'];

function isMyPanelAction(state) {
  const pending = state.pendingAction;
  return !!(pending && pending.by === myPlayerId && PANEL_ACTION_TYPES.includes(pending.type));
}

function renderSpecialBanner(state) {
  const banner = $('#special-banner');
  if (state.confirm && !state.ended) {
    const waiting = state.confirm.waitingFor.filter((id) => id !== myPlayerId).map((id) => playerNameOf(state, id)).filter(Boolean);
    if (waiting.length > 0 || !state.myConfirm) {
      banner.textContent = waiting.length > 0 ? `${waiting.join('さん・')}さんの確認待ち...` : '確認待ち...';
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
    return;
  }
  // 自分が操作する側のときは、中央のパネル自体に説明が出るのでバナーは出さない
  if (!state.pendingAction || isMyPanelAction(state)) {
    banner.classList.add('hidden');
    return;
  }
  const by = state.players.find((p) => p.id === state.pendingAction.by);
  const byName = by ? by.name : '';
  let text = '';
  if (state.pendingAction.type === 'qbomber') {
    text = state.pendingAction.by === myPlayerId
      ? `Qボンバー！ 数字を${state.pendingAction.count}個選んでください`
      : `${byName} さんがQボンバー選択中...`;
  } else if (state.pendingAction.type === 'sevenGive') {
    text = state.pendingAction.by === myPlayerId
      ? `7わたし！ ${state.pendingAction.count}枚を配布してください`
      : `${byName} さんが7わたし選択中...`;
  } else if (state.pendingAction.type === 'tenDiscard') {
    text = state.pendingAction.by === myPlayerId
      ? `10捨て！ 手札から${state.pendingAction.count}枚選んで捨ててください`
      : `${byName} さんが10捨て選択中...`;
  } else if (state.pendingAction.type === 'classExchange') {
    const target = state.players.find((p) => p.id === state.pendingAction.targetId);
    const targetName = target ? target.name : '';
    text = state.pendingAction.by === myPlayerId
      ? `カード交換！ ${targetName} さんへ返すカードを${state.pendingAction.count}枚選んでください`
      : `${byName} さんがカード交換で返すカードを選択中...`;
  }
  banner.textContent = text;
  banner.classList.remove('hidden');
}

let fieldRetryTimer = null;

function renderField(state, freshEffects) {
  // 捨て札が燃えている間は、場に新しく出たカードの演出を重ねず、燃え終わってから描く
  const busy = fxBusyMs();
  if (busy > 0) {
    clearTimeout(fieldRetryTimer);
    fieldRetryTimer = setTimeout(() => { if (latestGame) renderField(latestGame, []); }, busy + 40);
    return;
  }
  // 場のカードが変わったときだけ描き直す（毎回作り直すと、出たときのアニメーションが状態更新のたびに繰り返されるため）
  if (!fxFieldChanged(state)) return;
  const wrap = $('#field-cards');
  // 場が流れて空になるときは、残っていたカードが流れて消える演出を出す
  if (state.field.cards.length === 0 && wrap.children.length > 0) fxSweepField(Array.from(wrap.children));
  wrap.innerHTML = '';
  for (const c of state.field.cards) {
    wrap.appendChild(renderCardEl(c, { fieldCard: true }));
  }
  renderFieldOwner(state);
  fxAnimateFieldCards(wrap, state, freshEffects);
}

// 場のカードの下に「誰が出したか」を出す
function renderFieldOwner(state) {
  const plate = $('#field-owner');
  plate.innerHTML = '';
  const owner = state.field.ownerId && state.players.find((p) => p.id === state.field.ownerId);
  if (!owner || state.field.cards.length === 0) {
    plate.classList.add('hidden');
    return;
  }
  const face = el('div', 'avatar field-owner-avatar');
  applyAvatarVisual(face, avatarForPlayer(owner.id), owner.name, owner.id);
  const name = el('span', 'field-owner-name', owner.id === myPlayerId ? 'あなた' : owner.name);
  plate.append(face, name, el('span', 'field-owner-verb', 'が出した'));
  plate.classList.remove('hidden', 'fx-plate-in');
  void plate.offsetWidth;
  plate.classList.add('fx-plate-in');
}

function renderTimer(state) {
  const indicator = $('#turn-indicator');
  const cur = state.players.find((p) => p.id === state.currentPlayerId);
  const mine = state.currentPlayerId === myPlayerId;
  indicator.classList.toggle('mine', mine && !state.pendingAction);
  if (state.ended) {
    indicator.textContent = 'ゲーム終了';
  } else if (state.confirm) {
    indicator.textContent = state.myConfirm ? '内容を確かめてください' : '確認待ち';
  } else if (state.pendingAction) {
    indicator.textContent = '特殊効果処理中';
  } else {
    indicator.textContent = mine ? 'あなたの番です' : `${cur ? cur.name : ''} の番です`;
  }

  clearInterval(timerInterval);
  const deadline = state.confirm ? state.confirm.deadline : (state.pendingAction ? state.pendingAction.deadline : state.turnDeadline);
  const totalMs = state.confirm ? 30000 : 60000;
  const fill = $('#timer-fill');
  function tick() {
    if (!deadline) { fill.style.width = '100%'; fill.classList.remove('urgent'); return; }
    const remain = Math.max(0, deadline - Date.now());
    fill.style.width = `${Math.min(100, (remain / totalMs) * 100)}%`;
    fill.classList.toggle('urgent', remain > 0 && remain <= 10000);
  }
  tick();
  if (deadline && !state.ended) timerInterval = setInterval(tick, 300);
}

let lastLogLen = -1;
const LOG_POPUP_LIFETIME_MS = 2800;
const LOG_POPUP_MAX_STACK = 4;

// ログの種類と、ポップアップの先頭に出す短いラベル（絵文字は使わない）
const LOG_CATEGORIES = [
  { test: /上がりました/, cat: 'win', tag: '上がり' },
  { test: /ゲーム開始|ゲーム終了/, cat: 'win', tag: '進行' },
  { test: /革命/, cat: 'revolution', tag: '革命' },
  { test: /反則負け|離脱/, cat: 'danger', tag: '脱落' },
  { test: /8切り/, cat: 'special', tag: '8切り' },
  { test: /Jバック/, cat: 'special', tag: 'Jバック' },
  { test: /縛り/, cat: 'special', tag: '縛り' },
  { test: /Qボンバー|指定数字/, cat: 'special', tag: 'Qボンバー' },
  { test: /7わたし|渡しました/, cat: 'special', tag: '7わたし' },
  { test: /10捨て|廃棄/, cat: 'special', tag: '捨て' },
  { test: /♠3返し/, cat: 'special', tag: 'スペ3' },
  { test: /カード交換|献上|返却/, cat: 'special', tag: '交換' },
  { test: /場が流れました/, cat: 'clear', tag: '流れ' },
  { test: /時間切れ/, cat: 'timeout', tag: '時間切れ' },
  { test: /パスしました/, cat: 'pass', tag: 'パス' },
];

function classifyLog(message) {
  for (const c of LOG_CATEGORIES) if (c.test.test(message)) return c;
  return { cat: 'default', tag: '' };
}

function renderLog(state) {
  const log = state.log || [];
  if (lastLogLen === -1 || log.length < lastLogLen) {
    // 初回描画 or ゲームリセット時は既存ログを一気にポップアップさせない
    lastLogLen = log.length;
    return;
  }
  const newEntries = log.slice(lastLogLen);
  lastLogLen = log.length;
  // 演出がオンの端末では、文字のログは出さずに席や場の上の演出で伝える（fx.js#fxPlayActions）
  if (fxEnabled()) return;
  for (const entry of newEntries) showLogPopup(entry.message);
}

function showLogPopup(message) {
  const popup = $('#log-popup');
  while (popup.children.length >= LOG_POPUP_MAX_STACK) popup.firstElementChild.remove();

  const { cat, tag } = classifyLog(message);
  const item = el('div', `log-popup-item cat-${cat}`);
  if (tag) item.appendChild(el('span', 'log-tag', tag));
  item.appendChild(el('span', 'log-text', message));
  popup.appendChild(item);
  setTimeout(() => item.remove(), LOG_POPUP_LIFETIME_MS);
}

// 手札の重なり具合（--overlap）を、コンテナ幅に収まるように計算する。
// 選択状態には一切依存させない（カードを選ぶたびに他のカードの位置が動かないようにするため）。
function handMetrics(container) {
  const cards = Array.from(container.children).filter((c) => c.classList.contains('card'));
  const cs = getComputedStyle(container);
  return {
    cards,
    cardWidth: cards.length ? cards[0].offsetWidth : 0, // 選択中の持ち上げ（transform）の影響を受けない幅
    width: container.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0),
  };
}

// 左端の数字とマークが読める最小の見え幅
function handMinSpacing(cardWidth) {
  return Math.max(cardWidth * 0.32, 19);
}

function updateHandOverlap(container) {
  const m = handMetrics(container);
  const n = m.cards.length;
  if (n <= 1 || !m.cardWidth) { container.style.removeProperty('--overlap'); return; }
  const rawSpacing = (m.width - m.cardWidth) / (n - 1);
  const spacing = Math.min(m.cardWidth + 6, Math.max(handMinSpacing(m.cardWidth), rawSpacing));
  container.style.setProperty('--overlap', `${spacing - m.cardWidth}px`);
}

const CARD_ASPECT = 1.46; // カードの高さ÷幅（style.css の .card と同じ値）
const HAND_ROW_GAP = 10; // 2段表示の段の間隔（style.css の .my-hand.multi-rows と同じ値）
const LANDSCAPE_PHONE_MQ = window.matchMedia('(orientation: landscape) and (max-height: 500px)');
const WIDE_SCREEN_MQ = window.matchMedia('(min-width: 700px) and (min-height: 560px)');

// 画面の向き・大きさごとの、手札のカードの大きさの決め方
function handSizingRules() {
  const vh = window.innerHeight;
  if (LANDSCAPE_PHONE_MQ.matches) {
    // 横向きスマホ: 高さが貴重なので常に1行。カードの高さは画面の高さの約27%まで
    return { maxRows: 1, maxW: 80, minW: 44, heightBudget: vh * 0.27 };
  }
  if (WIDE_SCREEN_MQ.matches) {
    // タブレット・PC: 幅に余裕があるので1行で大きく
    return { maxRows: 1, maxW: 104, minW: 56, heightBudget: vh * 0.3 };
  }
  // 縦向きスマホ: 1行で十分大きく（comfortableW以上）並べられなければ、重ならない2段にして大きく見せる。
  // 手札エリアが画面の高さの約40%を超えない範囲で、できるだけ大きくする
  return { maxRows: 2, maxW: 96, minW: 46, heightBudget: vh * 0.4, comfortableW: 68 };
}

// 手札の枚数とコンテナ幅から、段数とカード幅を決める（選択状態には依存しない）
function chooseHandLayout(width, count) {
  const rules = handSizingRules();
  const fits = (w, rows) => {
    const perRow = Math.ceil(count / rows);
    const fitsWidth = perRow <= 1 || (width - w) / (perRow - 1) >= handMinSpacing(w);
    const fitsHeight = rows * w * CARD_ASPECT + (rows - 1) * HAND_ROW_GAP <= rules.heightBudget;
    return fitsWidth && fitsHeight;
  };
  const largest = (rows) => {
    for (let w = rules.maxW; w >= rules.minW; w--) if (fits(w, rows)) return w;
    return null;
  };
  const oneRow = largest(1);
  if (rules.maxRows === 1 || (oneRow && oneRow >= (rules.comfortableW || 0))) {
    return { rows: 1, cardWidth: oneRow || rules.minW };
  }
  const twoRows = largest(2);
  if (twoRows && (!oneRow || twoRows > oneRow)) return { rows: 2, cardWidth: twoRows };
  return { rows: 1, cardWidth: oneRow || rules.minW };
}

function layoutHand(wrap, cardEls) {
  const scrollLeft = wrap.scrollLeft;
  wrap.innerHTML = '';
  wrap.classList.remove('multi-rows');
  wrap.style.removeProperty('--overlap');

  const cs = getComputedStyle(wrap);
  const width = wrap.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const { rows, cardWidth } = chooseHandLayout(width, cardEls.length);
  wrap.style.setProperty('--hand-card-w', `${cardWidth}px`);

  if (rows === 1) {
    for (const c of cardEls) wrap.appendChild(c);
    updateHandOverlap(wrap);
  } else {
    wrap.classList.add('multi-rows');
    const perRow = Math.ceil(cardEls.length / rows);
    for (let i = 0; i < cardEls.length; i += perRow) {
      const row = el('div', 'hand-row');
      for (const c of cardEls.slice(i, i + perRow)) row.appendChild(c);
      wrap.appendChild(row);
      updateHandOverlap(row);
    }
  }
  // 再描画で横スクロール位置が先頭に戻ってしまわないようにする
  wrap.scrollLeft = scrollLeft;
  // 手札が横にはみ出してスクロールが必要なときは、なぞって広げる操作を止めてスクロールを優先する
  wrap.classList.toggle('can-spread', wrap.scrollWidth <= wrap.clientWidth + 1);
  // なぞっている最中に状態更新で描き直されても、広がりを保つ
  if (handSpread && handSpread.active) applyHandSpread(wrap, handSpread.x, handSpread.y);
}

// ---------- 手札をなぞったときの広がり ----------
// 指（PCではマウス）の近くのカードの間隔を広げ、離れたカードを詰める。全体の幅は変えないので、手札がはみ出さない。
// 位置は CSS の translate（--spread-x）だけで動かすので、選択の持ち上げ（transform）とは干渉しない。
// 指でなぞったあとに離すと、そのとき指の下で浮いているカードを選ぶ。
const HAND_SPREAD_START_PX = 6; // 指がこれ以上横に動いたら「なぞっている」とみなす
let handSpread = null; // { pointerId, type, startX, startY, x, y, active }
let handSuppressClickUntil = 0;
let handSyntheticClick = false;

function handSpreadRows(wrap) {
  return wrap.classList.contains('multi-rows') ? Array.from(wrap.querySelectorAll('.hand-row')) : [wrap];
}

function handRowCards(row) {
  return Array.from(row.children).filter((c) => c.classList.contains('card'));
}

function resetHandSpreadRow(row) {
  for (const c of handRowCards(row)) {
    c.style.removeProperty('--spread-x');
    c.classList.remove('hand-focus');
  }
}

function clearHandSpread(wrap) {
  for (const row of handSpreadRows(wrap)) resetHandSpreadRow(row);
  wrap.classList.remove('spreading');
}

// 指のある行のカードだけを広げ、浮かせたカード（指の下のカード）を返す
function applyHandSpread(wrap, x, y) {
  const rows = handSpreadRows(wrap);
  let target = rows[0];
  if (rows.length > 1) {
    let best = Infinity;
    for (const r of rows) {
      const rr = r.getBoundingClientRect();
      const d = y < rr.top ? rr.top - y : y > rr.bottom ? y - rr.bottom : 0;
      if (d < best) { best = d; target = r; }
    }
  }
  let focused = null;
  for (const row of rows) {
    const cards = handRowCards(row);
    if (row !== target || cards.length < 2) { resetHandSpreadRow(row); continue; }
    const n = cards.length;
    const W = cards[0].offsetWidth;
    const base0 = cards[0].offsetLeft; // offsetLeft は translate の影響を受けないので、元の並びの位置が取れる
    const step = (cards[n - 1].offsetLeft - base0) / (n - 1);
    if (!(step > 0) || !W) { resetHandSpreadRow(row); continue; }
    const rr = row.getBoundingClientRect();
    const px = x - (rr.left + row.clientLeft - row.scrollLeft) - base0;

    // 指の近くの間隔をカード幅の8割ほどまで広げ、そのぶん遠くを詰める（合計の幅は変えない）
    const gaps = n - 1;
    const total = gaps * step;
    const gMax = Math.min(W * 0.8, step * 2.8);
    const sigma = Math.max(step * 1.4, W * 0.45);
    const near = [];
    let E = 0;
    for (let i = 0; i < gaps; i++) {
      const d = (i + 0.5) * step - px;
      const k = Math.exp(-(d * d) / (sigma * sigma));
      near.push(k);
      E += k;
    }
    let A = 0;
    if (gMax > step * 1.12) {
      const denom = total - gMax * E;
      A = denom > 0 ? (gMax * gaps - total) / denom : 6;
      A = clampNum(A, 0, 6);
    }
    const sumW = gaps + A * E;
    let pos = 0;
    const positions = [0];
    for (let i = 0; i < gaps; i++) {
      pos += ((1 + A * near[i]) * total) / sumW;
      positions.push(pos);
    }
    let focusIndex = n - 1;
    for (let i = 0; i < gaps; i++) {
      if (px < positions[i + 1]) { focusIndex = i; break; }
    }
    if (px < 0) focusIndex = 0;
    cards.forEach((c, i) => {
      c.style.setProperty('--spread-x', `${(positions[i] - i * step).toFixed(1)}px`);
      c.classList.toggle('hand-focus', i === focusIndex && px >= -4 && px <= positions[n - 1] + W + 4);
    });
    focused = cards[focusIndex];
  }
  wrap.classList.add('spreading');
  return focused;
}

const handWrapEl = $('#my-hand');
handWrapEl.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || !handWrapEl.classList.contains('can-spread')) return;
  handSpread = { pointerId: e.pointerId, type: e.pointerType, startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, active: false };
});
handWrapEl.addEventListener('pointermove', (e) => {
  if (!handWrapEl.classList.contains('can-spread')) return;
  if (e.pointerType === 'mouse') {
    // PCはマウスを乗せるだけで広げる（選ぶのは通常のクリック）
    applyHandSpread(handWrapEl, e.clientX, e.clientY);
    return;
  }
  if (!handSpread || handSpread.pointerId !== e.pointerId) return;
  handSpread.x = e.clientX;
  handSpread.y = e.clientY;
  if (!handSpread.active) {
    if (Math.abs(e.clientX - handSpread.startX) < HAND_SPREAD_START_PX) return;
    handSpread.active = true;
    try { handWrapEl.setPointerCapture(e.pointerId); } catch { /* noop */ }
  }
  applyHandSpread(handWrapEl, e.clientX, e.clientY);
});
function endHandSpread(e, pick) {
  if (!handSpread || handSpread.pointerId !== e.pointerId) return;
  const wasActive = handSpread.active;
  const focused = wasActive && pick ? handWrapEl.querySelector('.card.hand-focus') : null;
  handSpread = null;
  try { handWrapEl.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  if (!wasActive) return;
  handSuppressClickUntil = Date.now() + 450; // なぞり終わりのブラウザ由来のクリックで二重に選ばないようにする
  clearHandSpread(handWrapEl);
  if (focused) {
    handSyntheticClick = true;
    try { focused.click(); } finally { handSyntheticClick = false; }
  }
}
handWrapEl.addEventListener('pointerup', (e) => endHandSpread(e, true));
handWrapEl.addEventListener('pointercancel', (e) => endHandSpread(e, false));
handWrapEl.addEventListener('pointerleave', (e) => {
  if (e.pointerType === 'mouse') clearHandSpread(handWrapEl);
});
handWrapEl.addEventListener('click', (e) => {
  if (!handSyntheticClick && Date.now() < handSuppressClickUntil) {
    e.stopPropagation();
    e.preventDefault();
  }
}, true);

// 直前にタップしたカード。持ち上げアニメーションはこのカードにだけ付ける
let handJustToggled = null;

function renderHand(state) {
  const wrap = $('#my-hand');
  const inSevenMode = state.pendingAction && state.pendingAction.type === 'sevenGive' && state.pendingAction.by === myPlayerId;
  const inTenMode = state.pendingAction && state.pendingAction.type === 'tenDiscard' && state.pendingAction.by === myPlayerId;
  const inExchangeMode = state.pendingAction && state.pendingAction.type === 'classExchange' && state.pendingAction.by === myPlayerId;

  const cardEls = state.myHand.map((card) => {
    if (inSevenMode) {
      return renderCardEl(card, {
        selected: sevenSelected.includes(card.id),
        onClick: () => toggleSevenCard(card.id, state.pendingAction.count),
      });
    }
    if (inTenMode) {
      return renderCardEl(card, {
        selected: tenSelected.includes(card.id),
        onClick: () => toggleTenCard(card.id, state.pendingAction.count),
      });
    }
    if (inExchangeMode) {
      return renderCardEl(card, {
        selected: exchangeSelected.includes(card.id),
        onClick: () => toggleExchangeCard(card.id, state.pendingAction.count),
      });
    }
    const selected = selectedCardIds.has(card.id);
    return renderCardEl(card, {
      selected,
      onClick: () => {
        if (selected) selectedCardIds.delete(card.id); else selectedCardIds.add(card.id);
        handJustToggled = card.id;
        vibrate(12);
        renderHand(state);
      },
    });
  });
  state.myHand.forEach((card, i) => {
    if (card.id === handJustToggled) cardEls[i].classList.add('pop');
  });
  handJustToggled = null;
  layoutHand(wrap, cardEls);
  updateActionButtons(state);
}

let handResizeTimer = null;
function scheduleHandRelayout() {
  clearTimeout(handResizeTimer);
  handResizeTimer = setTimeout(() => {
    if (latestGame) renderHand(latestGame);
  }, 150);
}
window.addEventListener('resize', scheduleHandRelayout);
window.addEventListener('orientationchange', scheduleHandRelayout);

function updateActionButtons(state) {
  const myTurn = state.currentPlayerId === myPlayerId && !state.pendingAction && !state.confirm && !state.ended;
  const me = state.players.find((p) => p.id === myPlayerId);
  const canAct = myTurn && me && me.status === 'active';
  const hasSelection = selectedCardIds.size > 0;
  $('#btn-play').disabled = !(canAct && hasSelection);
  $('#btn-play').classList.toggle('hidden', !hasSelection);
  $('#btn-pass').disabled = !(canAct && state.field.kind);
  $('#action-bar').classList.toggle('visible', canAct);
  $('.game-bottom').classList.toggle('my-turn', canAct);

  const inSpecialMode = state.pendingAction && state.pendingAction.by === myPlayerId;
  const infoText = $('#hand-info-text');
  const clearBtn = $('#btn-clear-sel');
  if (!inSpecialMode) {
    infoText.textContent = !me
      ? '観戦中（次の対戦から参加します）'
      : selectedCardIds.size > 0
        ? `${selectedCardIds.size}枚 選択中`
        : (canAct ? 'カードをタップして選択' : `手札 ${state.myHand.length}枚`);
    clearBtn.classList.toggle('hidden', selectedCardIds.size === 0);
  } else {
    const pa = state.pendingAction;
    const picking = {
      sevenGive: ['渡すカード', sevenSelected],
      tenDiscard: ['捨てるカード', tenSelected],
      classExchange: ['返すカード', exchangeSelected],
    }[pa.type];
    infoText.textContent = picking ? `${picking[0]}をタップ（${picking[1].length}/${pa.count}枚）` : '';
    clearBtn.classList.add('hidden');
  }
}

$('#btn-clear-sel').addEventListener('click', () => {
  selectedCardIds.clear();
  if (latestGame) renderHand(latestGame);
});

$('#btn-play').addEventListener('click', () => {
  if (selectedCardIds.size === 0) return;
  vibrate(20);
  fxRememberPlayRects(Array.from(selectedCardIds));
  socket.emit('game:play', { cardIds: Array.from(selectedCardIds) });
  selectedCardIds.clear();
});

$('#btn-pass').addEventListener('click', () => {
  vibrate(20);
  socket.emit('game:pass');
});

// PC向けキーボードショートカット: Enter=出す / P=パス / Esc=選択解除
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  if ($('#screen-game').classList.contains('hidden')) return;
  if (e.target && e.target.closest && e.target.closest('input, textarea, select')) return;
  const key = e.key.toLowerCase();
  if (key === 'enter' && !$('#modal-confirm').classList.contains('hidden')) {
    e.preventDefault();
    $('#btn-confirm-ok').click();
    return;
  }
  if (document.querySelector('.modal:not(.hidden)')) return;
  if (key === 'enter') {
    const btn = $('#btn-play');
    if (!btn.disabled && !btn.classList.contains('hidden')) { e.preventDefault(); btn.click(); }
  } else if (key === 'p') {
    const btn = $('#btn-pass');
    if (!btn.disabled && $('#action-bar').classList.contains('visible')) { e.preventDefault(); btn.click(); }
  } else if (key === 'escape') {
    if (selectedCardIds.size > 0) $('#btn-clear-sel').click();
  }
});

// ---------- Qボンバー モーダル ----------

function renderPendingModals(state) {
  const qModal = $('#modal-qbomber');
  const sModal = $('#panel-seven');
  const pending = state.pendingAction;
  $('#game-center').classList.toggle('has-panel', isMyPanelAction(state));

  if (pending && pending.type === 'qbomber' && pending.by === myPlayerId) {
    qModal.classList.remove('hidden');
    renderQBomberModal(pending);
  } else {
    qModal.classList.add('hidden');
    qbomberPicked.clear();
  }

  if (pending && pending.type === 'sevenGive' && pending.by === myPlayerId) {
    sModal.classList.remove('hidden');
    renderSevenModal(state, pending);
  } else {
    sModal.classList.add('hidden');
    sevenSelected = [];
    sevenAssign = {};
  }

  const tModal = $('#panel-ten');
  if (pending && pending.type === 'tenDiscard' && pending.by === myPlayerId) {
    tModal.classList.remove('hidden');
    renderTenModal(state, pending);
  } else {
    tModal.classList.add('hidden');
    tenSelected = [];
  }

  const eModal = $('#panel-exchange');
  if (pending && pending.type === 'classExchange' && pending.by === myPlayerId) {
    eModal.classList.remove('hidden');
    renderExchangeModal(state, pending);
  } else {
    eModal.classList.add('hidden');
    exchangeSelected = [];
  }
}

function renderQBomberModal(pending) {
  $('#qbomber-desc').textContent = `異なる数字を${pending.count}個選んでください（選んだ数字を全員が捨てます）`;
  const grid = $('#qbomber-options');
  grid.innerHTML = '';
  for (const rank of ALL_NORMAL_RANKS) {
    const picked = qbomberPicked.has(rank);
    const chip = el('div', 'chip' + (picked ? ' picked' : ''), RANK_LABEL[rank]);
    chip.addEventListener('click', () => {
      if (picked) qbomberPicked.delete(rank);
      else {
        if (qbomberPicked.size >= pending.count) return;
        qbomberPicked.add(rank);
      }
      renderQBomberModal(pending);
    });
    grid.appendChild(chip);
  }
  $('#btn-qbomber-confirm').disabled = qbomberPicked.size !== pending.count;
}

$('#btn-qbomber-confirm').addEventListener('click', () => {
  socket.emit('game:qbomber', { numbers: Array.from(qbomberPicked) });
  qbomberPicked.clear();
});

// ---------- 7わたし モーダル ----------

function toggleSevenCard(cardId, count) {
  handJustToggled = cardId;
  const idx = sevenSelected.indexOf(cardId);
  if (idx >= 0) {
    sevenSelected.splice(idx, 1);
    delete sevenAssign[cardId];
  } else {
    if (sevenSelected.length >= count) return;
    sevenSelected.push(cardId);
  }
  renderGame(latestGame);
}

// 選んだカードの横に、まだ選んでいない残り枠を点線で表示する（10捨て・カード交換・7わたし共通）
function renderEmptySlots(wrap, count) {
  for (let i = 0; i < count; i++) wrap.appendChild(el('div', 'card-slot', '?'));
}

// パネル内の選択済みカード。タップすると選択を取り消せる
function renderPickedCard(card, onRemove) {
  return renderCardEl(card, { small: true, onClick: onRemove });
}

function renderSevenModal(state, pending) {
  $('#seven-desc').textContent = `下の手札から渡すカードを${pending.count}枚選び、渡す相手をタップ（${sevenSelected.length}/${pending.count}枚）`;
  const wrap = $('#seven-cards');
  wrap.innerHTML = '';
  const others = state.players.filter((p) => p.status === 'active' && p.id !== myPlayerId);

  for (const cardId of sevenSelected) {
    const card = state.myHand.find((c) => c.id === cardId);
    if (!card) continue;
    // 渡せる相手が1人しかいない場合は自動で指定しておく
    if (others.length === 1 && !sevenAssign[cardId]) sevenAssign[cardId] = others[0].id;
    const row = el('div', 'seven-card-row');
    row.appendChild(renderPickedCard(card, () => toggleSevenCard(cardId, pending.count)));
    const targets = el('div', 'seven-targets');
    for (const o of others) {
      const chip = el('button', 'target-chip' + (sevenAssign[cardId] === o.id ? ' picked' : ''));
      chip.type = 'button';
      const face = el('div', 'avatar');
      applyAvatarVisual(face, avatarForPlayer(o.id), o.name, o.id);
      chip.append(face, el('span', 'target-name', o.name));
      chip.addEventListener('click', () => {
        sevenAssign[cardId] = o.id;
        vibrate(12);
        renderSevenModal(state, pending);
      });
      targets.appendChild(chip);
    }
    row.appendChild(targets);
    wrap.appendChild(row);
  }
  if (sevenSelected.length < pending.count) {
    const row = el('div', 'seven-card-row empty');
    renderEmptySlots(row, 1);
    row.appendChild(el('span', 'seven-empty-text', '下の手札からカードをタップ'));
    wrap.appendChild(row);
  }
  updateSevenConfirm(pending);
}

function updateSevenConfirm(pending) {
  const ok = sevenSelected.length === pending.count && sevenSelected.every((id) => sevenAssign[id]);
  $('#btn-seven-confirm').disabled = !ok;
}

$('#btn-seven-confirm').addEventListener('click', () => {
  const allocation = sevenSelected.map((cardId) => ({ cardId, toPlayerId: sevenAssign[cardId] }));
  socket.emit('game:sevenGive', { allocation });
  sevenSelected = [];
  sevenAssign = {};
});

// ---------- 10捨て モーダル ----------

function toggleTenCard(cardId, count) {
  handJustToggled = cardId;
  const idx = tenSelected.indexOf(cardId);
  if (idx >= 0) {
    tenSelected.splice(idx, 1);
  } else {
    if (tenSelected.length >= count) return;
    tenSelected.push(cardId);
  }
  renderGame(latestGame);
}

function renderTenModal(state, pending) {
  $('#ten-desc').textContent = `捨てるカードを${pending.count}枚、下の手札から選んでください（${tenSelected.length}/${pending.count}枚 選択中）`;
  const wrap = $('#ten-cards');
  wrap.innerHTML = '';
  for (const cardId of tenSelected) {
    const card = state.myHand.find((c) => c.id === cardId);
    if (!card) continue;
    wrap.appendChild(renderPickedCard(card, () => toggleTenCard(cardId, pending.count)));
  }
  renderEmptySlots(wrap, pending.count - tenSelected.length);
  $('#btn-ten-confirm').disabled = tenSelected.length !== pending.count;
}

$('#btn-ten-confirm').addEventListener('click', () => {
  socket.emit('game:tenDiscard', { cardIds: tenSelected.slice() });
  tenSelected = [];
});

// ---------- カード交換（階級制） モーダル ----------

function toggleExchangeCard(cardId, count) {
  handJustToggled = cardId;
  const idx = exchangeSelected.indexOf(cardId);
  if (idx >= 0) {
    exchangeSelected.splice(idx, 1);
  } else {
    if (exchangeSelected.length >= count) return;
    exchangeSelected.push(cardId);
  }
  renderGame(latestGame);
}

function renderExchangeModal(state, pending) {
  const target = state.players.find((p) => p.id === pending.targetId);
  const received = state.exchangeReceived || [];
  const gotText = received.length > 0 ? `${target ? target.name : ''} さんから ${cardsText(received)} を受け取りました。` : '';
  $('#exchange-desc').textContent = `${gotText}${target ? target.name : ''} さんへ返すカードを${pending.count}枚、下の手札から選んでください（${exchangeSelected.length}/${pending.count}枚 選択中）`;
  const wrap = $('#exchange-cards');
  wrap.innerHTML = '';
  for (const cardId of exchangeSelected) {
    const card = state.myHand.find((c) => c.id === cardId);
    if (!card) continue;
    wrap.appendChild(renderPickedCard(card, () => toggleExchangeCard(cardId, pending.count)));
  }
  renderEmptySlots(wrap, pending.count - exchangeSelected.length);
  $('#btn-exchange-confirm').disabled = exchangeSelected.length !== pending.count;
}

$('#btn-exchange-confirm').addEventListener('click', () => {
  socket.emit('game:classExchange', { cardIds: exchangeSelected.slice() });
  exchangeSelected = [];
});

// ---------- 結果画面 ----------

function renderResult(state) {
  const modal = $('#modal-result');
  if (!state.ended) {
    modal.classList.add('hidden');
    resultModalOpenedFor = null;
    fxDecorateResult(state, $('#result-list'));
    return;
  }
  modal.classList.remove('hidden');
  const list = $('#result-list');
  list.innerHTML = '';
  for (const r of state.finalRanking) {
    const li = el('li', r.id === myPlayerId ? 'me' : '', `${r.rank}位　${r.name}${r.status !== 'finished' ? '（' + (STATUS_LABEL[r.status] || '離脱') + '）' : ''}`);
    list.appendChild(li);
  }
  fxDecorateResult(state, list); // 初めて表示したときだけ、下の順位から順に発表して紙吹雪を降らせる

  const revealWrap = $('#loser-reveal');
  if (state.loserReveal && state.loserReveal.cards.length > 0) {
    revealWrap.classList.remove('hidden');
    $('#loser-reveal-label').textContent = `${state.loserReveal.name} の残り手札`;
    const cardsWrap = $('#loser-reveal-cards');
    cardsWrap.innerHTML = '';
    for (const card of state.loserReveal.cards) {
      cardsWrap.appendChild(renderCardEl(card, { small: true }));
    }
  } else {
    revealWrap.classList.add('hidden');
  }

  const isOwner = latestLobby && latestLobby.ownerId === myPlayerId;
  $('#btn-restart').classList.toggle('hidden', !isOwner);
}

$('#btn-restart').addEventListener('click', () => {
  autoEnterFullscreen();
  socket.emit('room:start');
});
$('#btn-back-lobby').addEventListener('click', () => {
  $('#modal-result').classList.add('hidden');
  showScreen('lobby');
  if (latestLobby) renderLobby(latestLobby);
});

$('#btn-forfeit-confirm').addEventListener('click', () => {
  socket.emit('game:forfeit');
  $('#modal-forfeit').classList.add('hidden');
});
$('#btn-forfeit-cancel').addEventListener('click', () => {
  $('#modal-forfeit').classList.add('hidden');
});

// ---------- PWA（ホーム画面に追加） ----------

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* HTTP環境など登録できない場合は通常のWebアプリとして動く */ });
  });
}

function isStandaloneApp() {
  // ホーム画面から開いたアプリ（manifestの display: fullscreen / standalone）。
  // ブラウザでFullscreen APIを使っている間も (display-mode: fullscreen) に一致するため、その場合は除く。
  const installedFullscreen = window.matchMedia('(display-mode: fullscreen)').matches && !isFullscreenNow();
  return installedFullscreen || window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function isIOSDevice() {
  const ua = navigator.userAgent;
  // iPadOS 13以降のSafariはMacとして名乗るため、タッチ対応かどうかでも判定する
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

let deferredInstallPrompt = null;

// Android（Chrome等）: ブラウザのインストールプロンプトを横取りして、ホーム画面のボタンから出す
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  $('#btn-install').classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  $('#btn-install').classList.add('hidden');
});

$('#btn-install').addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  try { await deferredInstallPrompt.userChoice; } catch { /* noop */ }
  deferredInstallPrompt = null;
  $('#btn-install').classList.add('hidden');
});

// iOS: インストールAPIが無いので、Safariで開いているときだけ手順を案内する
// （iPhoneのSafariはページの全画面表示に対応していないため、ホーム画面に追加するのが全画面で遊ぶ唯一の方法）
if (isIOSDevice() && !isStandaloneApp() && !fullscreenSupported()) {
  document.querySelectorAll('.ios-install-hint').forEach((e) => e.classList.remove('hidden'));
}

// ---------- 全画面表示 ----------
// Android（Chrome等）・タブレット・PCなど Fullscreen API が使えるブラウザでは、ボタンで全画面に切り替えられる。
// スマホ・タブレットでは「ルームを作成／参加」「ゲーム開始」を押したタイミングで自動的に全画面にする
// （ブラウザの制限で、全画面化はユーザーのタップ操作の中でしか呼べないため）。
// 自分で「全画面を解除」した人には、次から自動で全画面にしない。
const FULLSCREEN_PREF_KEY = 'daifugo_fullscreen';

function fullscreenSupported() {
  const d = document.documentElement;
  return !!(document.fullscreenEnabled || document.webkitFullscreenEnabled) && !!(d.requestFullscreen || d.webkitRequestFullscreen);
}

function isFullscreenNow() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

function isTouchDevice() {
  return window.matchMedia('(pointer: coarse)').matches;
}

function enterFullscreen() {
  if (!fullscreenSupported() || isFullscreenNow()) return;
  const d = document.documentElement;
  try {
    const result = d.requestFullscreen ? d.requestFullscreen({ navigationUI: 'hide' }) : d.webkitRequestFullscreen();
    if (result && typeof result.catch === 'function') result.catch(() => { /* 拒否された場合は通常表示のまま */ });
  } catch { /* noop */ }
}

function exitFullscreen() {
  try {
    const result = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen && document.webkitExitFullscreen();
    if (result && typeof result.catch === 'function') result.catch(() => { /* noop */ });
  } catch { /* noop */ }
}

function autoEnterFullscreen() {
  if (!isTouchDevice() || isStandaloneApp()) return;
  if (localStorage.getItem(FULLSCREEN_PREF_KEY) === 'off') return;
  enterFullscreen();
}

function toggleFullscreenByUser() {
  if (isFullscreenNow()) {
    localStorage.setItem(FULLSCREEN_PREF_KEY, 'off');
    exitFullscreen();
  } else {
    localStorage.removeItem(FULLSCREEN_PREF_KEY);
    enterFullscreen();
  }
}

function updateFullscreenButtons() {
  const show = fullscreenSupported() && !isStandaloneApp();
  const on = isFullscreenNow();
  for (const id of ['#btn-fullscreen-home', '#btn-fullscreen-lobby']) {
    const b = $(id);
    b.classList.toggle('hidden', !show);
    b.textContent = on ? '全画面を解除' : '⛶ 全画面で遊ぶ';
  }
  const g = $('#btn-fullscreen-game');
  g.classList.toggle('hidden', !show);
  g.textContent = on ? '全画面を解除' : '⛶ 全画面';
  g.setAttribute('aria-pressed', on ? 'true' : 'false');
}

// 演出のオン/オフ（端末ごとの設定。オフでも「誰が何をしたか」のタグと履歴は表示する）
function updateFxToggle() {
  const on = fxEnabled();
  const b = $('#btn-fx-toggle');
  b.textContent = on ? '演出 オン' : '演出 オフ';
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
}
$('#btn-fx-toggle').addEventListener('click', () => {
  fxSetEnabled(!fxEnabled());
  updateFxToggle();
});
updateFxToggle();

for (const id of ['#btn-fullscreen-home', '#btn-fullscreen-lobby', '#btn-fullscreen-game']) {
  $(id).addEventListener('click', toggleFullscreenByUser);
}
document.addEventListener('fullscreenchange', updateFullscreenButtons);
document.addEventListener('webkitfullscreenchange', updateFullscreenButtons);
updateFullscreenButtons();

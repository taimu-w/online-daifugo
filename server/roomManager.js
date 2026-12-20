'use strict';

const crypto = require('crypto');
const Game = require('./game/Game');
const { assignClassesForRoster, buildExchangePlan } = require('./game/classRules');

const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const DISCONNECT_GRACE_MS = 60 * 1000;
// ルームは1つだけ。入るときにIDを打たなくてよいよう、固定のコードで常に用意しておく
const MAIN_ROOM_CODE = 'MAIN';
const BOT_NAME_PREFIX = 'CPU';

// アイコンまわり。各プレイヤーが端末で切り抜いた小さな画像（data URL）をそのまま中継する。
// サーバーはメモリに置くだけでディスクには保存しない（Render無料プランの再起動でも端末側から再送される）。
// 形式と大きさだけ検証し、それ以外は null（イニシャル表示）にする。
const AVATAR_MAX_DATAURL_LEN = 90000; // 160px角JPEGなら通常 10〜20KB 程度
const AVATAR_DATAURL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;

function normalizeAvatar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const image = raw.image;
  if (typeof image !== 'string' || image.length > AVATAR_MAX_DATAURL_LEN) return null;
  if (!AVATAR_DATAURL_RE.test(image)) return null;
  return { image };
}

function genId() {
  return crypto.randomBytes(12).toString('hex');
}

class Room {
  constructor(code) {
    this.code = code;
    this.players = new Map(); // playerId -> {id, name, connected, disconnectTimer, isBot}
    this.ownerId = null;
    this.game = null;
    this.createdAt = Date.now();

    // 連続対戦オプション（階級制・都落ち）。オーナーがロビーでいつでもトグルでき、
    // 「もう一度プレイ」時に前回の結果を引き継いでカード交換を行う。
    this.classRule = false;
    this.miyakoOchi = false;
    this.lastRanking = null; // [{id, rank}] 直前に終了したゲームの結果（このルームで一度も終わっていなければnull）
  }

  // 人が誰もいなくなったとき用。設定（階級制・都落ち）だけ残して最初の状態に戻す
  reset() {
    if (this.game) this.game.destroy();
    for (const p of this.players.values()) if (p.disconnectTimer) clearTimeout(p.disconnectTimer);
    this.players = new Map();
    this.ownerId = null;
    this.game = null;
    this.lastRanking = null;
  }

  get inGame() {
    return !!(this.game && !this.game.ended);
  }

  // いま対戦中のゲームに入っている人か（対戦中に入ってきた人は次の対戦から）
  isInCurrentGame(id) {
    return !!(this.inGame && this.game.getPlayer(id));
  }

  get playerList() {
    return Array.from(this.players.values());
  }

  get humanList() {
    return this.playerList.filter((p) => !p.isBot);
  }

  get botList() {
    return this.playerList.filter((p) => p.isBot);
  }

  addPlayer(name, avatar) {
    if (this.humanList.length >= MAX_PLAYERS) return { error: `ルームが満員です（最大${MAX_PLAYERS}人）` };
    if (this.players.size >= MAX_PLAYERS && !this.inGame) {
      // 満員でもコンピューターが座っていれば、人に席を譲る。
      // 対戦中は席を動かさず、次の対戦を始めるときに譲る（trimSeats）
      const bots = this.botList;
      this.players.delete(bots[bots.length - 1].id);
    }
    const id = genId();
    const player = {
      id,
      name: name || `プレイヤー${this.humanList.length + 1}`,
      connected: true,
      disconnectTimer: null,
      avatar: normalizeAvatar(avatar),
      isBot: false,
    };
    this.players.set(id, player);
    if (!this.ownerId) this.ownerId = id;
    return { player };
  }

  getPlayer(id) {
    return this.players.get(id);
  }

  // 人数が足りないとき用のコンピューターの席。オーナーだけが、対戦していないときに出し入れできる。
  addBot(byPlayerId) {
    if (byPlayerId !== this.ownerId) return { ok: false, error: 'ルームオーナーのみコンピューターを追加できます' };
    if (this.game && !this.game.ended) return { ok: false, error: 'ゲーム中はコンピューターを追加できません' };
    if (this.players.size >= MAX_PLAYERS) return { ok: false, error: `ルームが満員です（最大${MAX_PLAYERS}人）` };
    const usedNames = new Set(this.playerList.map((p) => p.name));
    let n = 1;
    while (usedNames.has(`${BOT_NAME_PREFIX}${n}`)) n++;
    const id = 'cpu_' + genId();
    this.players.set(id, {
      id,
      name: `${BOT_NAME_PREFIX}${n}`,
      connected: true,
      disconnectTimer: null,
      avatar: null,
      isBot: true,
    });
    return { ok: true };
  }

  removeBot(byPlayerId, botId) {
    if (byPlayerId !== this.ownerId) return { ok: false, error: 'ルームオーナーのみコンピューターを外せます' };
    if (this.game && !this.game.ended) return { ok: false, error: 'ゲーム中はコンピューターを外せません' };
    const p = this.players.get(botId);
    if (!p || !p.isBot) return { ok: false, error: 'そのコンピューターは見つかりません' };
    this.players.delete(botId);
    return { ok: true };
  }

  setAvatar(id, avatar) {
    const player = this.players.get(id);
    if (!player) return { ok: false, error: 'プレイヤーが見つかりません' };
    player.avatar = normalizeAvatar(avatar);
    return { ok: true };
  }

  clearDisconnectTimer(id) {
    const p = this.players.get(id);
    if (p && p.disconnectTimer) {
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = null;
    }
  }

  transferOwnerIfNeeded() {
    if (this.ownerId && this.players.has(this.ownerId)) return;
    const remaining = this.humanList; // コンピューターはオーナーにならない
    this.ownerId = remaining.length > 0 ? remaining[0].id : null;
  }

  removePlayerFromRoom(id) {
    this.clearDisconnectTimer(id);
    this.players.delete(id);
    this.transferOwnerIfNeeded();
  }

  // 人が1人もいなければ空（コンピューターだけが残ったルームは片付ける）
  isEmpty() {
    return this.humanList.length === 0;
  }

  lobbyState() {
    return {
      roomCode: this.code,
      ownerId: this.ownerId,
      started: !!(this.game && !this.game.ended),
      gameOver: !!(this.game && this.game.ended),
      players: this.playerList.map((p) => ({
        id: p.id,
        name: p.name,
        connected: p.connected,
        isOwner: p.id === this.ownerId,
        avatar: p.avatar,
        isBot: !!p.isBot,
        // 対戦中に入ってきて、次の対戦から加わる人
        waiting: this.inGame && !this.game.getPlayer(p.id),
      })),
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      classRule: this.classRule,
      miyakoOchi: this.miyakoOchi,
    };
  }

  setOptions(byPlayerId, { classRule, miyakoOchi } = {}) {
    if (byPlayerId !== this.ownerId) return { ok: false, error: 'ルームオーナーのみ設定を変更できます' };
    if (this.game && !this.game.ended) return { ok: false, error: 'ゲーム中は設定を変更できません' };
    if (typeof classRule === 'boolean') this.classRule = classRule;
    if (typeof miyakoOchi === 'boolean') this.miyakoOchi = miyakoOchi;
    if (!this.classRule) this.miyakoOchi = false; // 階級制オフなら都落ちも無効化
    return { ok: true };
  }

  // 席を整える：切断したまま戻らなかった人を外し、人が8人を超えないようコンピューターが席を譲る
  trimSeats() {
    for (const p of this.playerList) {
      if (!p.isBot && !p.connected && p.graceExpired) this.removePlayerFromRoom(p.id);
    }
    while (this.playerList.filter((p) => p.connected).length > MAX_PLAYERS && this.botList.length > 0) {
      const bots = this.botList;
      this.players.delete(bots[bots.length - 1].id);
    }
  }

  canStart(byPlayerId) {
    if (byPlayerId !== this.ownerId) return { ok: false, error: 'ルームオーナーのみ開始できます' };
    if (this.game && !this.game.ended) return { ok: false, error: 'すでにゲーム中です' };
    const connectedPlayers = this.playerList.filter((p) => p.connected);
    if (connectedPlayers.length < MIN_PLAYERS) return { ok: false, error: `開始には${MIN_PLAYERS}人以上必要です` };
    return { ok: true };
  }

  startGame(byPlayerId) {
    const check = this.canStart(byPlayerId);
    if (!check.ok) return check;
    this.trimSeats();
    const roster = this.playerList.filter((p) => p.connected).slice(0, MAX_PLAYERS).map((p) => ({ id: p.id, name: p.name, isBot: !!p.isBot }));
    if (roster.length < MIN_PLAYERS) return { ok: false, error: `開始には${MIN_PLAYERS}人以上必要です` };

    let exchangePlan = null;
    let enteredClasses = null;

    if (this.classRule && this.lastRanking) {
      // 前回から続けて参加する人で順位を詰め直し、新しく入った人は平民にする（classRules.js#assignClassesForRoster）
      const orderedIds = this.lastRanking.slice().sort((a, b) => a.rank - b.rank).map((r) => r.id);
      enteredClasses = assignClassesForRoster(orderedIds, roster.map((p) => p.id));
      exchangePlan = buildExchangePlan(enteredClasses);
    }

    // 先手は階級制でも♠3を持っている人（カード交換のあと）
    const gameOptions = { exchangePlan, enteredClasses, firstPlayerId: null, miyakoOchi: !!(this.classRule && this.miyakoOchi && enteredClasses) };
    // 動作確認用：環境変数 BOT_DELAY_MS でコンピューターの待ち時間を変えられる
    if (process.env.BOT_DELAY_MS !== undefined && process.env.BOT_DELAY_MS !== '') gameOptions.botDelayMs = Number(process.env.BOT_DELAY_MS);
    this.game = new Game(roster, gameOptions);
    return { ok: true, game: this.game };
  }

  // ゲーム終了時に呼ぶ。次回の階級判定のために結果を保存し、席を整える。
  recordGameResult(ranking) {
    this.lastRanking = ranking.map((r) => ({ id: r.id, rank: r.rank }));
    this.trimSeats();
  }
}

class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.rooms.set(MAIN_ROOM_CODE, new Room(MAIN_ROOM_CODE));
  }

  // ルームは1つだけ。入ってくる人はみんなここに入る
  getMainRoom() {
    return this.rooms.get(MAIN_ROOM_CODE);
  }

  getRoom(code) {
    return this.rooms.get((code || '').toUpperCase());
  }

  deleteRoomIfEmpty(code) {
    const room = this.rooms.get(code);
    if (room && room.isEmpty()) room.reset(); // ルームそのものは消さず、最初の状態に戻す
  }
}

module.exports = { RoomManager, MAX_PLAYERS, MIN_PLAYERS, DISCONNECT_GRACE_MS, MAIN_ROOM_CODE };

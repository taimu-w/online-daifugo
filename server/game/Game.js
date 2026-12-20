'use strict';

const EventEmitter = require('events');
const { createDeck, shuffle, JOKER_RANK, isStrongestNormalRank, cardEffectiveValue, sortHand, rankLabel, cardLabel } = require('./cards');
const { classifyHand, canBeat } = require('./handEvaluator');

const TURN_TIMEOUT_MS = 60 * 1000;
const QBOMBER_TIMEOUT_MS = 60 * 1000;
const SEVEN_TIMEOUT_MS = 60 * 1000;
const TEN_DISCARD_TIMEOUT_MS = 60 * 1000;
const CLASS_EXCHANGE_TIMEOUT_MS = 60 * 1000;
// 7わたし・Qボンバー・カード交換で、カードを渡される／捨てる人が内容を確かめてOKを押すまでの待ち時間。
// 過ぎたら自動でOK扱いにして進める。
const CONFIRM_TIMEOUT_MS = 30 * 1000;
// コンピューター（と切断後の自動プレイ）が手を打つまでの間。人が場の動きを目で追える長さにする。
const BOT_PLAY_DELAY_MS = 1100;
const BOT_ACTION_DELAY_MS = 900;
// 革命や8切りなどのカットインが出た直後は、演出を見られるよう少し長めに待つ
const BOT_AFTER_EFFECT_EXTRA_MS = 1000;
const BOT_SLOW_EFFECTS = new Set(['revolution', 'revolutionReturn', 'eightCut', 'jback', 'qbomber', 'bomb', 'spade3', 'shibari', 'sevenGive', 'give', 'tenDiscard', 'discard', 'agari', 'foul', 'miyakoOchi']);
// 捨て札が燃える演出（public/fx.js の FX_BURN_HOLD_MS + FX_BURN_MS と飛ぶ時間）が終わるまでは次の手を打たない
const BOT_AFTER_BURN_EXTRA_MS = 3200;
const BOT_BURN_EFFECTS = new Set(['discard', 'bomb']);

const ALL_NORMAL_RANKS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function suitsOfCards(cards) {
  const s = new Set();
  for (const c of cards) if (!c.joker) s.add(c.suit);
  return s;
}

function setSubsetSatisfiable(requiredSuits, presentSuits, jokerCount) {
  if (!requiredSuits || requiredSuits.size === 0) return true;
  let missing = 0;
  for (const s of requiredSuits) if (!presentSuits.has(s)) missing++;
  return missing <= jokerCount;
}

// 確認画面や演出に渡すカードの形（id・マーク・数字・ジョーカーかどうか）
function pubCards(cards) {
  return cards.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, joker: c.joker }));
}

function intersectSets(a, b) {
  const out = new Set();
  for (const x of a) if (b.has(x)) out.add(x);
  return out;
}

class Game extends EventEmitter {
  constructor(players, options = {}) {
    // players: [{id, name}]
    // options.exchangePlan: 階級制のカード交換プラン（server/game/classRules.js#buildExchangePlan の戻り値）。nullなら交換なし。
    // options.enteredClasses: Map<playerId, class> このゲームに入る時点の階級（都落ち判定用に外部へ公開する）。
    // options.firstPlayerId: 先手を上書きする場合のプレイヤーID。指定しなければ♠3を持つ人が先手（階級制でも同じ）。
    // options.miyakoOchi: true なら都落ちあり（前回の大富豪が1位で上がれなかったら、その時点で大貧民に落ちる）。
    // options.botDelayMs: コンピューターが手を打つまでの間（ミリ秒）。null でコンピューターを自動で動かさない（対戦シミュレーション用）。
    // players[].isBot: true ならコンピューターの席（server/game/bot.js が手を選ぶ）。
    super();
    const { exchangePlan = null, enteredClasses = null, firstPlayerId = null, botDelayMs = BOT_PLAY_DELAY_MS, miyakoOchi = false } = options;
    this.sim = false; // clone() で作る先読み用のコピーだけ true（タイマー・ログ・演出を省く）
    this.botDelayMs = botDelayMs;
    this.botTimer = null;
    this.players = players.map((p, i) => ({
      id: p.id,
      name: p.name,
      hand: [],
      status: 'active', // active | finished | foul | left
      rank: null,
      seatIndex: i,
      connected: true,
      autoMode: false,
      isBot: !!p.isBot,
      playerClass: enteredClasses ? enteredClasses.get(p.id) || null : null,
    }));
    this.seatOrder = this.players.map((p) => p.id);
    this.totalPlayers = this.players.length;

    this.field = { hand: null, cards: [], ownerId: null };
    this.chain = { previousSuits: null, mandatorySuits: null };
    this.revolution = false;
    this.jbackActive = false;
    this.passCount = 0;

    this.nextTopRank = 1;
    this.nextBottomRank = this.totalPlayers;

    this.currentPlayerId = null;
    this.pendingQueue = [];
    this.pendingAction = null; // {type, by, count, deadline, ...}
    this.finalContext = null;

    this.enteredClasses = enteredClasses; // このゲーム開始時点の階級（都落ち判定・表示用）
    this.exchangeQueue = [];
    this._exchangeFirstPlayerId = firstPlayerId;
    this.exchangeReceived = new Map(); // receiverId -> 献上で受け取ったカード（返すカードを選ぶ画面に出す）
    this.exchangeReturns = []; // [{ giverId, receiverId, cards }] 下賜（返却）の記録。最後に受け取った側へ確認を出す
    this.miyakoOchi = !!miyakoOchi;
    this.miyakoOchiDone = false;

    // カードを渡される・捨てる人の確認待ち（7わたし・Qボンバー・カード交換）。
    // { waitingFor: Set<playerId>, notices: Map<playerId, notice>, deadline, next } 。null なら確認待ちなし
    this.pendingConfirm = null;
    this.confirmTimer = null;
    this.autoConfirmTimer = null;

    this.turnTimer = null;
    this.actionTimer = null;
    this.log = [];
    // 演出用イベント（誰がどの特殊効果を出したか）。クライアントは seq を見て新しいものだけ演出する。
    this.effects = [];
    this.effectSeq = 0;
    this.ended = false;
    this.loserReveal = null; // 最下位が残していた手札（ゲーム終了時のみ設定）

    // コンピューターの読み用：全員に見えた形で場から消えたカードID（出したカード・Qボンバーや10捨てで捨てたカード）
    this.goneCardIds = new Set();
    // コンピューターの読み用：7わたし・カード交換で「誰が何を持っているか」を知っている人ごとの記録
    // viewerId -> Map(cardId -> holderId)
    this.knownHoldings = new Map();

    this._deal();

    if (exchangePlan && exchangePlan.length > 0) {
      this._startExchange(exchangePlan);
    } else {
      this._beginPlay(firstPlayerId);
    }
  }

  _beginPlay(firstPlayerId) {
    const preferred = firstPlayerId ? this.getPlayer(firstPlayerId) : null;
    if (preferred && preferred.status === 'active') {
      this.currentPlayerId = preferred.id;
    } else {
      const spade3Holder = this.players.find((p) => p.hand.some((c) => !c.joker && c.suit === 'S' && c.rank === 3));
      this.currentPlayerId = spade3Holder ? spade3Holder.id : this.seatOrder[0];
    }
    this._pushLog(`ゲーム開始。${this.getPlayer(this.currentPlayerId).name} のターンです。`);
    this._startTurnTimer();
    this.emit('update');
  }

  // ---------- 基本ユーティリティ ----------

  getPlayer(id) {
    return this.players.find((p) => p.id === id);
  }

  getActivePlayers() {
    return this.players.filter((p) => p.status === 'active');
  }

  get reversed() {
    return this.revolution !== this.jbackActive; // XOR
  }

  // visibleTo を指定したログは、そのプレイヤーにだけ message を見せ、それ以外には publicMessage を見せる
  // （7わたし・カード交換で「何のカードが渡ったか」を当事者以外に伏せるため）
  _pushLog(message, { visibleTo = null, publicMessage = null } = {}) {
    if (this.sim) return;
    this.log.push({ message, at: Date.now(), visibleTo, publicMessage });
    if (this.log.length > 200) this.log.shift();
  }

  // 演出用イベントを積む。種類と中身は docs/SOCKET_API.md の Effect を参照。
  // 判定には一切使わない表示専用の情報。カードの中身など一部の人にしか見せない情報は
  // visibleTo（見せる相手のID配列）と publicDetail（それ以外の人に見せる中身）で出し分ける。
  _pushEffect(type, playerId, detail = {}, { visibleTo = null, publicDetail = null } = {}) {
    if (this.sim) return;
    this.effectSeq += 1;
    this.effects.push({ seq: this.effectSeq, type, playerId, at: Date.now(), detail, visibleTo, publicDetail });
    if (this.effects.length > 60) this.effects.shift();
  }

  _effectForViewer(e, viewerId) {
    const hidden = e.visibleTo && !e.visibleTo.includes(viewerId);
    const detail = hidden ? (e.publicDetail || {}) : e.detail;
    return { seq: e.seq, type: e.type, playerId: e.playerId, at: e.at, ...detail };
  }

  _logForViewer(entry, viewerId) {
    const hidden = entry.visibleTo && !entry.visibleTo.includes(viewerId);
    return { message: hidden ? entry.publicMessage : entry.message, at: entry.at };
  }

  _deal() {
    const deck = shuffle(createDeck());
    let i = 0;
    for (const card of deck) {
      const player = this.players[i % this.players.length];
      player.hand.push(card);
      i++;
    }
    for (const p of this.players) p.hand = sortHand(p.hand);
  }

  _clearTurnTimer() {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
  }

  _clearActionTimer() {
    if (this.actionTimer) {
      clearTimeout(this.actionTimer);
      this.actionTimer = null;
    }
  }

  _startTurnTimer() {
    this._clearTurnTimer();
    if (this.ended || this.sim) return;
    this.turnDeadline = Date.now() + TURN_TIMEOUT_MS;
    this.turnTimer = setTimeout(() => this._handleTurnTimeout(), TURN_TIMEOUT_MS);
    this._scheduleBot();
  }

  // 特殊効果（Qボンバー・7わたし・10捨て・カード交換）の選択待ちタイマー
  _armActionTimer(ms) {
    this._clearActionTimer();
    if (this.sim) return;
    this.actionTimer = setTimeout(() => this._handleActionTimeout(), ms);
    this._scheduleBot();
  }

  // ---------- コンピューター ----------

  // コンピューターの席、または切断して自動プレイになった人の番なら、少し待ってから手を打たせる。
  _scheduleBot() {
    this._clearBotTimer();
    if (this.ended || this.sim || this.botDelayMs === null) return;
    const actorId = this.pendingAction ? this.pendingAction.by : this.currentPlayerId;
    const actor = actorId ? this.getPlayer(actorId) : null;
    if (!actor || !(actor.isBot || actor.autoMode)) return;
    let delay = this.pendingAction ? Math.min(this.botDelayMs, BOT_ACTION_DELAY_MS) : this.botDelayMs;
    delay += this._effectExtraDelay();
    const stamp = this._botStamp();
    this.botTimer = setTimeout(() => {
      this.botTimer = null;
      if (this.ended || this._botStamp() !== stamp) return;
      this.runBotStep(actorId);
    }, delay);
  }

  // 直前に出た演出が見終わるまでの上乗せ時間。捨て札が燃える演出のあとは燃え尽きるまで待つ
  _effectExtraDelay() {
    if (!(this.botDelayMs > 0)) return 0;
    const now = Date.now();
    let extra = 0;
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      const age = now - e.at;
      if (age > BOT_AFTER_BURN_EXTRA_MS + 500) break;
      if (BOT_BURN_EFFECTS.has(e.type)) extra = Math.max(extra, BOT_AFTER_BURN_EXTRA_MS - age);
      else if (BOT_SLOW_EFFECTS.has(e.type) && age < 1500) extra = Math.max(extra, BOT_AFTER_EFFECT_EXTRA_MS);
    }
    return Math.max(0, extra);
  }

  _clearBotTimer() {
    if (this.botTimer) {
      clearTimeout(this.botTimer);
      this.botTimer = null;
    }
  }

  // 予約した時点から状態が変わっていないかを見分けるための目印
  _botStamp() {
    const pa = this.pendingAction;
    const pc = this.pendingConfirm ? 'c' + this.pendingConfirm.waitingFor.size : '';
    return `${this.currentPlayerId}|${pa ? pa.type + ':' + pa.by : ''}|${this.effectSeq}|${this.passCount}|${this.field.cards.length}|${pc}`;
  }

  // actorId の手番（または特殊効果の選択）をコンピューターに打たせる。打てたら true。
  runBotStep(actorId) {
    if (this.ended) return false;
    const bot = require('./bot');
    if (this.pendingConfirm) {
      // 確認待ちなら、OKを押すだけ
      return this.pendingConfirm.waitingFor.has(actorId) ? this.ackConfirm(actorId).ok : false;
    }
    const pa = this.pendingAction;
    try {
      if (pa) {
        if (pa.by !== actorId) return false;
        let r;
        if (pa.type === 'qbomber') r = this.resolveQBomber(actorId, bot.chooseQBomber(this, actorId));
        else if (pa.type === 'sevenGive') r = this.resolveSevenGive(actorId, bot.chooseSevenGive(this, actorId));
        else if (pa.type === 'tenDiscard') r = this.resolveTenDiscard(actorId, bot.chooseTenDiscard(this, actorId));
        else if (pa.type === 'classExchange') r = this.resolveClassExchange(actorId, bot.chooseClassExchange(this, actorId));
        if (r && r.ok) return true;
        this._handleActionTimeout();
        return true;
      }
      if (this.currentPlayerId !== actorId) return false;
      const move = bot.chooseMove(this, actorId);
      let r = null;
      if (move && move.type === 'play') r = this.playCards(actorId, move.cardIds, move.stairsChoice);
      else if (move && move.type === 'pass') r = this.pass(actorId);
      if (r && r.ok) return true;
    } catch (err) {
      if (!this.sim) console.error('コンピューターの手の計算でエラー:', err);
    }
    // 万一うまく打てなかったときは、時間切れと同じ処理で進める
    if (this.pendingAction) this._handleActionTimeout();
    else if (this.currentPlayerId === actorId) this._handleTurnTimeout();
    return true;
  }

  // 先読み用のコピー。タイマー・ログ・演出・イベント通知を持たない。
  clone() {
    const g = Object.create(Game.prototype);
    EventEmitter.call(g);
    g.sim = true;
    g.botDelayMs = null;
    g.botTimer = null;
    g.turnTimer = null;
    g.actionTimer = null;
    g.players = this.players.map((p) => ({ ...p, hand: p.hand.slice() }));
    g.seatOrder = this.seatOrder.slice();
    g.totalPlayers = this.totalPlayers;
    g.field = { hand: this.field.hand, cards: this.field.cards.slice(), ownerId: this.field.ownerId };
    g.chain = { previousSuits: this.chain.previousSuits, mandatorySuits: this.chain.mandatorySuits };
    g.revolution = this.revolution;
    g.jbackActive = this.jbackActive;
    g.passCount = this.passCount;
    g.nextTopRank = this.nextTopRank;
    g.nextBottomRank = this.nextBottomRank;
    g.currentPlayerId = this.currentPlayerId;
    g.pendingQueue = this.pendingQueue.map((q) => ({ ...q }));
    g.pendingAction = this.pendingAction ? { ...this.pendingAction } : null;
    g.finalContext = this.finalContext ? { ...this.finalContext, playedCards: this.finalContext.playedCards.slice() } : null;
    g.enteredClasses = this.enteredClasses;
    g.exchangeQueue = this.exchangeQueue.map((q) => ({ ...q }));
    g._exchangeFirstPlayerId = this._exchangeFirstPlayerId;
    g.exchangeReceived = new Map();
    g.exchangeReturns = [];
    g.miyakoOchi = this.miyakoOchi;
    g.miyakoOchiDone = this.miyakoOchiDone;
    g.pendingConfirm = null; // 先読みでは確認を待たずにすぐ進める
    g.confirmTimer = null;
    g.autoConfirmTimer = null;
    g.log = [];
    g.effects = [];
    g.effectSeq = this.effectSeq;
    g.ended = this.ended;
    g.loserReveal = null;
    g.goneCardIds = this.goneCardIds; // 先読みでは参照しないので共有でよい
    g.knownHoldings = this.knownHoldings;
    g.turnDeadline = null;
    return g;
  }

  _rememberHolding(viewerIds, cards, holderId) {
    if (this.sim) return;
    for (const v of viewerIds) {
      if (!this.knownHoldings.has(v)) this.knownHoldings.set(v, new Map());
      const m = this.knownHoldings.get(v);
      for (const c of cards) m.set(c.id, holderId);
    }
  }

  _markGone(cards) {
    if (this.sim) return;
    for (const c of cards) this.goneCardIds.add(c.id);
  }

  _nextActivePlayerId(afterId) {
    const active = this.getActivePlayers();
    if (active.length === 0) return null;
    const order = this.seatOrder;
    const startIdx = order.indexOf(afterId);
    for (let step = 1; step <= order.length; step++) {
      const id = order[(startIdx + step) % order.length];
      const p = this.getPlayer(id);
      if (p && p.status === 'active') return id;
    }
    return null;
  }

  // ---------- 公開状態 ----------

  getPublicState(viewerId) {
    return {
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        handCount: p.hand.length,
        status: p.status,
        rank: p.rank,
        connected: p.connected,
        autoMode: p.autoMode,
        isBot: p.isBot,
        isCurrentTurn: p.id === this.currentPlayerId,
        class: p.playerClass,
      })),
      field: {
        cards: this.field.cards,
        kind: this.field.hand ? this.field.hand.kind : null,
        ownerId: this.field.ownerId,
      },
      revolution: this.revolution,
      jbackActive: this.jbackActive,
      reversed: this.reversed,
      shibari: this.chain.mandatorySuits ? Array.from(this.chain.mandatorySuits) : null,
      currentPlayerId: this.currentPlayerId,
      turnDeadline: this.turnDeadline || null,
      pendingAction: this.pendingAction,
      // 確認待ち：誰のOKを待っているか（全員に見せる）と、自分宛ての確認の中身（本人だけ）
      confirm: this.pendingConfirm ? {
        waitingFor: Array.from(this.pendingConfirm.waitingFor),
        deadline: this.pendingConfirm.deadline,
      } : null,
      myConfirm: this.pendingConfirm && viewerId && this.pendingConfirm.waitingFor.has(viewerId)
        ? this.pendingConfirm.notices.get(viewerId) || null
        : null,
      // カード交換で返すカードを選ぶ人にだけ、献上で受け取ったカードを見せる
      exchangeReceived: this.pendingAction && this.pendingAction.type === 'classExchange' && this.pendingAction.by === viewerId
        ? this.exchangeReceived.get(viewerId) || []
        : null,
      myHand: viewerId ? sortHand(this.getPlayer(viewerId)?.hand || []) : [],
      log: this.log.slice(-30).map((e) => this._logForViewer(e, viewerId)),
      effects: this.effects.slice(-24).map((e) => this._effectForViewer(e, viewerId)),
      ended: this.ended,
      finalRanking: this.ended ? this._rankingSummary() : null,
      loserReveal: this.ended ? this.loserReveal : null,
    };
  }

  _rankingSummary() {
    return this.players
      .map((p) => ({ id: p.id, name: p.name, rank: p.rank, status: p.status }))
      .sort((a, b) => (a.rank || 99) - (b.rank || 99));
  }

  // ---------- プレイ ----------

  playCards(playerId, cardIds, stairsChoice) {
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (this.pendingAction) return { ok: false, error: '特殊効果の処理待ちです' };
    if (this.pendingConfirm) return { ok: false, error: '確認待ちです' };
    if (this.currentPlayerId !== playerId) return { ok: false, error: 'あなたの番ではありません' };
    const player = this.getPlayer(playerId);
    if (!player || player.status !== 'active') return { ok: false, error: '操作できません' };

    if (!cardIds || cardIds.length === 0) return { ok: false, error: 'カードを選択してください' };
    const cards = [];
    for (const id of cardIds) {
      const c = player.hand.find((h) => h.id === id);
      if (!c) return { ok: false, error: '手札にないカードが含まれています' };
      cards.push(c);
    }

    const hand = classifyHand(cards, stairsChoice);
    if (!hand.ok) {
      if (hand.needsChoice) {
        return { ok: false, needsChoice: true, choiceType: hand.choiceType, suit: hand.suit, options: hand.options, error: hand.error };
      }
      return { ok: false, error: hand.error };
    }

    const jokerCount = cards.filter((c) => c.joker).length;

    // スペ3返し判定
    const isSpade3Return =
      this.field.hand &&
      this.field.hand.kind === 'single' &&
      this.field.hand.rank === JOKER_RANK &&
      hand.kind === 'single' &&
      hand.length === 1 &&
      cards[0].suit === 'S' &&
      cards[0].rank === 3;

    if (!isSpade3Return) {
      if (this.field.hand && !canBeat(this.field.hand, hand, this.reversed)) {
        return { ok: false, error: '場の役より強い、同じ種類・枚数の役を出してください' };
      }
      if (!this.field.hand) {
        // 場が空でも縛りが残っていることは通常無いが念のためリセット済み前提
      }
    }

    // マーク縛りチェック（このプレイに対して、直前までの mandatorySuits を満たすか）
    if (this.chain.mandatorySuits && !isSpade3Return) {
      const presentSuits = suitsOfCards(cards);
      if (!setSubsetSatisfiable(this.chain.mandatorySuits, presentSuits, jokerCount)) {
        const req = Array.from(this.chain.mandatorySuits).join('');
        return { ok: false, error: `マーク縛り中です。${req} を含む役を出してください` };
      }
    }

    // ---- 確定：手札から取り除く ----
    const cardIdSet = new Set(cards.map((c) => c.id));
    player.hand = player.hand.filter((c) => !cardIdSet.has(c.id));
    this._markGone(cards);

    this._clearTurnTimer();

    if (isSpade3Return) {
      this._pushLog(`${player.name} が ♠3返し！ 場を流します。`);
      this._pushEffect('spade3', playerId);
      this._flowField();
      this.currentPlayerId = playerId;
      this.finalContext = { playerId, playedCards: cards, nextTurnId: playerId, fieldFlowedByEight: true, spade3Return: true };
      return this._finalizePlay(player, cards, { skipRevolutionEtc: true });
    }

    this.field.hand = hand;
    this.field.cards = cards;
    this.field.ownerId = playerId;
    this.passCount = 0;

    // 縛り判定
    this._updateShibari(cards);

    let nextTurnId = this._nextActivePlayerId(playerId);
    let fieldFlowedByEight = false;

    // 革命判定
    if ((hand.kind === 'multi' && hand.length >= 4 && !hand.jokerPair) || (hand.kind === 'stairs' && hand.length >= 4)) {
      this.revolution = !this.revolution;
      this._pushLog(`${this.revolution ? '革命発生！強さが逆転しました。' : '革命返し！強さが元に戻りました。'}`);
      this._pushEffect(this.revolution ? 'revolution' : 'revolutionReturn', playerId, { stairs: hand.kind === 'stairs' });
    }

    // ジョーカーは任意の数字として扱われるため、7/8/10/J/Qと同じ組（single/multi）で
    // 出された場合はジョーカーの枚数も効果の対象枚数に含める。
    // 階段の場合は、実際にその数字のカードが含まれているか、
    // ジョーカーがその数字の役割を担っている（jokerSlotRanks）場合に発動する。
    const hasRank = (rank) => {
      if (cards.some((c) => !c.joker && c.rank === rank)) return true;
      return hand.kind === 'stairs' && hand.jokerSlotRanks && hand.jokerSlotRanks.has(rank);
    };
    const countRankEffect = (rank) => {
      if ((hand.kind === 'single' || hand.kind === 'multi') && hand.rank === rank) {
        return hand.length;
      }
      if (hand.kind === 'stairs') {
        return hasRank(rank) ? 1 : 0;
      }
      return 0;
    };

    // 8切り判定
    if (hasRank(8)) {
      this._pushLog(`${player.name} が8切り！ 場を流します。`);
      this._pushEffect('eightCut', playerId);
      this._flowField();
      nextTurnId = playerId;
      fieldFlowedByEight = true;
    }

    // Jバック判定
    if (hasRank(11)) {
      this.jbackActive = !this.jbackActive;
      this._pushLog(`Jバック発動。強さが${this.jbackActive ? '反転' : '元に戻りました'}。`);
      this._pushEffect('jback', playerId, { active: this.jbackActive });
    }

    this.pendingQueue = [];
    const qCount = countRankEffect(12);
    const sevenCount = countRankEffect(7);
    const tenCount = countRankEffect(10);
    if (qCount > 0) this.pendingQueue.push({ type: 'qbomber', count: qCount });
    if (sevenCount > 0) this.pendingQueue.push({ type: 'sevenGive', count: sevenCount });
    if (tenCount > 0) this.pendingQueue.push({ type: 'tenDiscard', count: tenCount });

    this.finalContext = { playerId, playedCards: cards, nextTurnId, fieldFlowedByEight };

    if (this.pendingQueue.length > 0) {
      this._advancePendingQueue();
      return { ok: true };
    }

    return this._finalizePlay(player, cards, {});
  }

  _updateShibari(cards) {
    const thisSuits = suitsOfCards(cards);
    if (this.chain.previousSuits !== null) {
      const overlap = intersectSets(this.chain.previousSuits, thisSuits);
      if (this.chain.mandatorySuits === null) {
        if (overlap.size > 0) {
          this.chain.mandatorySuits = overlap;
          this._pushLog(`マーク縛り発生（${Array.from(overlap).join('')}）`);
          this._pushEffect('shibari', this.field.ownerId, { suits: Array.from(overlap) });
        }
      } else {
        this.chain.mandatorySuits = overlap.size > 0 ? overlap : this.chain.mandatorySuits;
      }
    }
    this.chain.previousSuits = thisSuits;
  }

  _flowField() {
    this.field.hand = null;
    this.field.cards = [];
    this.field.ownerId = null;
    this.chain.previousSuits = null;
    this.chain.mandatorySuits = null;
    this.jbackActive = false;
    this.passCount = 0;
  }

  // ---------- カード交換（階級制、連続対戦オプション） ----------

  _takeStrongestCards(hand, count) {
    return hand.slice().sort((a, b) => cardEffectiveValue(b, false) - cardEffectiveValue(a, false)).slice(0, Math.min(count, hand.length));
  }

  _takeWeakestCards(hand, count) {
    return hand.slice().sort((a, b) => cardEffectiveValue(a, false) - cardEffectiveValue(b, false)).slice(0, Math.min(count, hand.length));
  }

  // カード交換の始まり。まず献上する側（貧民・大貧民）に、渡すことになるカードを見せて確認を取る。
  // 全員がOKしたら献上 → 受け取った側が返すカードを選ぶ → 返されたカードを献上した側が確認 → 対戦開始。
  _startExchange(exchangePlan) {
    const entries = [];
    for (const p of exchangePlan) {
      const giver = this.getPlayer(p.giverId);
      const receiver = this.getPlayer(p.receiverId);
      if (!giver || !receiver) continue;
      const cards = this._takeStrongestCards(giver.hand, p.tributeCount);
      if (cards.length === 0) continue;
      entries.push({
        playerId: giver.id,
        notice: { kind: 'tributeGive', toPlayerId: receiver.id, myClass: giver.playerClass, toClass: receiver.playerClass, cards: pubCards(cards) },
      });
    }
    this._pushLog('カード交換を始めます。');
    this._requestConfirm(entries, () => {
      this._applyForcedTributes(exchangePlan);
      this.exchangeQueue = exchangePlan.map((p) => ({ chooserId: p.receiverId, targetId: p.giverId, count: p.returnCount }));
      this._advanceExchangeQueue();
    });
  }

  // 献上（貧民/大貧民 → 富豪/大富豪）は選択の余地なく最強カードが渡る（渡す前に本人の確認を取る：_startExchange）
  _applyForcedTributes(exchangePlan) {
    for (const p of exchangePlan) {
      const giver = this.getPlayer(p.giverId);
      const receiver = this.getPlayer(p.receiverId);
      if (!giver || !receiver) continue;
      const taken = this._takeStrongestCards(giver.hand, p.tributeCount);
      const takenIds = new Set(taken.map((c) => c.id));
      giver.hand = giver.hand.filter((c) => !takenIds.has(c.id));
      receiver.hand = sortHand(receiver.hand.concat(taken));
      this.exchangeReceived.set(receiver.id, pubCards(taken));
      this._rememberHolding([giver.id, receiver.id], taken, receiver.id);
      this._pushLog(`【カード交換】${giver.name} → ${receiver.name} へ ${taken.map((c) => cardLabel(c)).join('、')} を献上`, {
        visibleTo: [giver.id, receiver.id],
        publicMessage: `【カード交換】${giver.name} → ${receiver.name} へ ${taken.length}枚を献上`,
      });
      this._pushEffect('exchange', giver.id, { toPlayerId: receiver.id, count: taken.length, kind: 'tribute', cards: pubCards(taken) }, {
        visibleTo: [giver.id, receiver.id],
        publicDetail: { toPlayerId: receiver.id, count: taken.length, kind: 'tribute' },
      });
    }
  }

  _advanceExchangeQueue() {
    if (this.exchangeQueue.length === 0) {
      // 返されたカードを、献上した側に確認してもらってから対戦を始める
      const entries = this.exchangeReturns.map((r) => {
        const giver = this.getPlayer(r.giverId);
        return {
          playerId: r.receiverId,
          notice: { kind: 'returnReceive', fromPlayerId: r.giverId, fromClass: giver ? giver.playerClass : null, cards: r.cards },
        };
      });
      this.exchangeReturns = [];
      this._requestConfirm(entries, () => {
        this.exchangeReceived.clear();
        this._beginPlay(this._exchangeFirstPlayerId);
      });
      return;
    }
    const next = this.exchangeQueue.shift();
    const chooser = this.getPlayer(next.chooserId);
    const target = this.getPlayer(next.targetId);
    const maxCount = Math.min(next.count, chooser.hand.length);
    this.pendingAction = {
      type: 'classExchange',
      by: next.chooserId,
      targetId: next.targetId,
      count: maxCount,
      deadline: Date.now() + CLASS_EXCHANGE_TIMEOUT_MS,
    };
    this._pushLog(`${chooser.name} が ${target.name} へ返すカードを${maxCount}枚選択中...`);
    if (maxCount === 0) {
      this.pendingAction = null;
      this._advanceExchangeQueue();
      return;
    }
    this._armActionTimer(CLASS_EXCHANGE_TIMEOUT_MS);
    this.emit('update');
  }

  resolveClassExchange(playerId, cardIds) {
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (!this.pendingAction || this.pendingAction.type !== 'classExchange') return { ok: false, error: '対象の操作がありません' };
    if (this.pendingAction.by !== playerId) return { ok: false, error: '選択権がありません' };
    const chooser = this.getPlayer(playerId);
    const needed = this.pendingAction.count;
    const uniqIds = Array.from(new Set(cardIds || []));
    if (uniqIds.length !== needed) return { ok: false, error: `${needed}枚を選択してください` };
    for (const id of uniqIds) {
      if (!chooser.hand.some((c) => c.id === id)) return { ok: false, error: '手札にないカードです' };
    }
    this._clearActionTimer();
    this._applyClassExchangeReturn(chooser, this.pendingAction.targetId, uniqIds);
    this.pendingAction = null;
    this._advanceExchangeQueue();
    return { ok: true };
  }

  _applyClassExchangeReturn(chooser, targetId, cardIds) {
    const target = this.getPlayer(targetId);
    const idSet = new Set(cardIds);
    const moved = chooser.hand.filter((c) => idSet.has(c.id));
    chooser.hand = chooser.hand.filter((c) => !idSet.has(c.id));
    target.hand = sortHand(target.hand.concat(moved));
    this._rememberHolding([chooser.id, target.id], moved, target.id);
    if (moved.length > 0) this.exchangeReturns.push({ giverId: chooser.id, receiverId: target.id, cards: pubCards(moved) });
    this._pushLog(`【カード交換】${chooser.name} → ${target.name} へ ${moved.map((c) => cardLabel(c)).join('、')} を返却`, {
      visibleTo: [chooser.id, target.id],
      publicMessage: `【カード交換】${chooser.name} → ${target.name} へ ${moved.length}枚を返却`,
    });
    this._pushEffect('exchange', chooser.id, { toPlayerId: target.id, count: moved.length, kind: 'return', cards: moved.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, joker: c.joker })) }, {
      visibleTo: [chooser.id, target.id],
      publicDetail: { toPlayerId: target.id, count: moved.length, kind: 'return' },
    });
  }

  // ---------- Qボンバー ----------

  _advancePendingQueue() {
    if (this.pendingQueue.length === 0) {
      this._concludeTurn();
      return;
    }
    const next = this.pendingQueue.shift();
    let timeoutMs = QBOMBER_TIMEOUT_MS;
    if (next.type === 'qbomber') {
      this.pendingAction = {
        type: 'qbomber',
        by: this.finalContext.playerId,
        count: next.count,
        deadline: Date.now() + QBOMBER_TIMEOUT_MS,
        options: ALL_NORMAL_RANKS,
      };
      timeoutMs = QBOMBER_TIMEOUT_MS;
      this._pushLog(`${this.getPlayer(this.finalContext.playerId).name} がQボンバー！ 数字を${next.count}個選択中...`);
      this._pushEffect('qbomber', this.finalContext.playerId, { count: next.count });
    } else if (next.type === 'sevenGive') {
      const giver = this.getPlayer(this.finalContext.playerId);
      const maxGive = Math.min(next.count, giver.hand.length);
      this.pendingAction = {
        type: 'sevenGive',
        by: this.finalContext.playerId,
        count: maxGive,
        deadline: Date.now() + SEVEN_TIMEOUT_MS,
      };
      timeoutMs = SEVEN_TIMEOUT_MS;
      this._pushLog(`${giver.name} が7わたし！ ${maxGive}枚を配布先選択中...`);
      if (maxGive > 0) this._pushEffect('sevenGive', giver.id, { count: maxGive });
      if (maxGive === 0) {
        this.pendingAction = null;
        this._advancePendingQueue();
        return;
      }
    } else if (next.type === 'tenDiscard') {
      const discarder = this.getPlayer(this.finalContext.playerId);
      const maxDiscard = Math.min(next.count, discarder.hand.length);
      this.pendingAction = {
        type: 'tenDiscard',
        by: this.finalContext.playerId,
        count: maxDiscard,
        deadline: Date.now() + TEN_DISCARD_TIMEOUT_MS,
      };
      timeoutMs = TEN_DISCARD_TIMEOUT_MS;
      this._pushLog(`${discarder.name} が10捨て！ ${maxDiscard}枚を手札から選択中...`);
      if (maxDiscard > 0) this._pushEffect('tenDiscard', discarder.id, { count: maxDiscard });
      if (maxDiscard === 0) {
        this.pendingAction = null;
        this._advancePendingQueue();
        return;
      }
    }
    this._armActionTimer(timeoutMs);
    this.emit('update');
  }

  resolveQBomber(playerId, numbers) {
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (!this.pendingAction || this.pendingAction.type !== 'qbomber') return { ok: false, error: '対象の操作がありません' };
    if (this.pendingAction.by !== playerId) return { ok: false, error: '選択権がありません' };
    const count = this.pendingAction.count;
    const uniq = Array.from(new Set(numbers)).filter((n) => ALL_NORMAL_RANKS.includes(n));
    if (uniq.length !== count) return { ok: false, error: `${count}個の異なる数字を選択してください` };
    this._clearActionTimer();
    const notices = this._applyQBomber(uniq);
    this.pendingAction = null;
    this._requestConfirm(notices, () => this._advancePendingQueue());
    return { ok: true };
  }

  // 戻り値: 捨てることになった人（ボンバーを出した本人以外）への確認の一覧
  _applyQBomber(numbers) {
    const numSet = new Set(numbers);
    const bomberId = this.pendingAction ? this.pendingAction.by : (this.finalContext ? this.finalContext.playerId : null);
    this._pushLog(`指定数字: ${numbers.map((n) => rankLabel(n)).join(', ')} → 全員が廃棄`);
    this._pushEffect('bomb', bomberId, { numbers: numbers.slice() });
    const lost = [];
    for (const p of this.players) {
      if (p.status !== 'active') continue;
      const gone = p.hand.filter((c) => !c.joker && numSet.has(c.rank));
      this._markGone(gone);
      p.hand = p.hand.filter((c) => !(!c.joker && numSet.has(c.rank)));
      if (gone.length > 0) {
        this._pushLog(`${p.name} が${gone.length}枚廃棄`);
        this._pushEffect('discard', p.id, { count: gone.length, reason: 'qbomber' });
        if (p.id !== bomberId) lost.push({ player: p, cards: gone });
      }
    }
    // 廃棄で0枚になったプレイヤーをあがり処理（反則判定なし）
    this._checkZeroHandAgariForAll();
    return lost.map(({ player, cards }) => ({
      playerId: player.id,
      notice: { kind: 'qbomber', fromPlayerId: bomberId, numbers: numbers.slice(), cards: pubCards(cards), finished: player.status === 'finished' },
    }));
  }

  // ---------- 7わたし ----------

  resolveSevenGive(playerId, allocation) {
    // allocation: [{cardId, toPlayerId}]
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (!this.pendingAction || this.pendingAction.type !== 'sevenGive') return { ok: false, error: '対象の操作がありません' };
    if (this.pendingAction.by !== playerId) return { ok: false, error: '選択権がありません' };
    const giver = this.getPlayer(playerId);
    const needed = this.pendingAction.count;
    if (!Array.isArray(allocation) || allocation.length !== needed) {
      return { ok: false, error: `${needed}枚を指定してください` };
    }
    const usedIds = new Set();
    for (const a of allocation) {
      if (usedIds.has(a.cardId)) return { ok: false, error: 'カードが重複しています' };
      usedIds.add(a.cardId);
      const card = giver.hand.find((c) => c.id === a.cardId);
      if (!card) return { ok: false, error: '手札にないカードです' };
      const target = this.getPlayer(a.toPlayerId);
      if (!target || target.status !== 'active' || target.id === giver.id) {
        return { ok: false, error: '渡し先が不正です' };
      }
    }
    this._clearActionTimer();
    const notices = this._applySevenGive(giver, allocation);
    this.pendingAction = null;
    this._requestConfirm(notices, () => this._advancePendingQueue());
    return { ok: true };
  }

  // 戻り値: 渡された人への確認の一覧
  _applySevenGive(giver, allocation) {
    // 渡し先ごとにまとめてログを出す。カードの中身は渡した本人と受け取った本人にだけ見せる
    const givenByTarget = new Map();
    for (const a of allocation) {
      const idx = giver.hand.findIndex((c) => c.id === a.cardId);
      if (idx === -1) continue;
      const [card] = giver.hand.splice(idx, 1);
      const target = this.getPlayer(a.toPlayerId);
      target.hand.push(card);
      target.hand = sortHand(target.hand);
      if (!givenByTarget.has(target.id)) givenByTarget.set(target.id, []);
      givenByTarget.get(target.id).push(card);
      this._rememberHolding([giver.id, target.id], [card], target.id);
    }
    for (const [targetId, cards] of givenByTarget) {
      const target = this.getPlayer(targetId);
      this._pushLog(`${giver.name} → ${target.name} へ ${cards.map((c) => cardLabel(c)).join('、')} を渡しました`, {
        visibleTo: [giver.id, target.id],
        publicMessage: `${giver.name} → ${target.name} へ ${cards.length}枚 渡しました`,
      });
      this._pushEffect('give', giver.id, { toPlayerId: target.id, count: cards.length, cards: cards.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, joker: c.joker })) }, {
        visibleTo: [giver.id, target.id],
        publicDetail: { toPlayerId: target.id, count: cards.length },
      });
    }
    if (giver.hand.length === 0) {
      this._finishPlayer(giver.id, { legit: true });
    }
    return Array.from(givenByTarget, ([targetId, cards]) => ({
      playerId: targetId,
      notice: { kind: 'sevenReceive', fromPlayerId: giver.id, cards: pubCards(cards) },
    }));
  }

  // ---------- 10捨て ----------

  resolveTenDiscard(playerId, cardIds) {
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (!this.pendingAction || this.pendingAction.type !== 'tenDiscard') return { ok: false, error: '対象の操作がありません' };
    if (this.pendingAction.by !== playerId) return { ok: false, error: '選択権がありません' };
    const discarder = this.getPlayer(playerId);
    const needed = this.pendingAction.count;
    const uniqIds = Array.from(new Set(cardIds || []));
    if (uniqIds.length !== needed) return { ok: false, error: `${needed}枚を選択してください` };
    for (const id of uniqIds) {
      if (!discarder.hand.some((c) => c.id === id)) return { ok: false, error: '手札にないカードです' };
    }
    this._clearActionTimer();
    this._applyTenDiscard(discarder, uniqIds);
    this.pendingAction = null;
    this._advancePendingQueue();
    return { ok: true };
  }

  _applyTenDiscard(discarder, cardIds) {
    const idSet = new Set(cardIds);
    const discarded = discarder.hand.filter((c) => idSet.has(c.id));
    discarder.hand = discarder.hand.filter((c) => !idSet.has(c.id));
    this._markGone(discarded);
    if (discarded.length > 0) {
      this._pushLog(`${discarder.name} が10捨てで ${discarded.map((c) => cardLabel(c)).join(', ')} を捨てました`);
      this._pushEffect('discard', discarder.id, { count: discarded.length, reason: 'ten', cards: discarded.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, joker: c.joker })) });
    }
    if (discarder.hand.length === 0) {
      this._finishPlayer(discarder.id, { legit: true });
    }
  }

  _handleActionTimeout() {
    if (!this.pendingAction) return;
    if (this.pendingAction.type === 'qbomber') {
      const shuffled = ALL_NORMAL_RANKS.slice().sort(() => Math.random() - 0.5);
      const numbers = shuffled.slice(0, this.pendingAction.count);
      this._pushLog('Qボンバー：時間切れのためランダム選択');
      this._pushEffect('timeout', this.pendingAction.by, { what: 'qbomber' });
      const notices = this._applyQBomber(numbers);
      this.pendingAction = null;
      this._requestConfirm(notices, () => this._advancePendingQueue());
    } else if (this.pendingAction.type === 'sevenGive') {
      const giver = this.getPlayer(this.pendingAction.by);
      const others = this.players.filter((p) => p.status === 'active' && p.id !== giver.id);
      const allocation = [];
      const cardsToGive = giver.hand.slice(0, this.pendingAction.count);
      for (const card of cardsToGive) {
        const target = others[Math.floor(Math.random() * others.length)];
        allocation.push({ cardId: card.id, toPlayerId: target.id });
      }
      this._pushLog('7わたし：時間切れのためランダム配布');
      this._pushEffect('timeout', this.pendingAction.by, { what: 'sevenGive' });
      const notices = this._applySevenGive(giver, allocation);
      this.pendingAction = null;
      this._requestConfirm(notices, () => this._advancePendingQueue());
    } else if (this.pendingAction.type === 'tenDiscard') {
      const discarder = this.getPlayer(this.pendingAction.by);
      const shuffled = discarder.hand.slice().sort(() => Math.random() - 0.5);
      const cardIds = shuffled.slice(0, this.pendingAction.count).map((c) => c.id);
      this._pushLog('10捨て：時間切れのためランダム選択');
      this._pushEffect('timeout', this.pendingAction.by, { what: 'tenDiscard' });
      this._applyTenDiscard(discarder, cardIds);
      this.pendingAction = null;
      this._advancePendingQueue();
    } else if (this.pendingAction.type === 'classExchange') {
      const chooser = this.getPlayer(this.pendingAction.by);
      const weakest = this._takeWeakestCards(chooser.hand, this.pendingAction.count);
      this._pushLog('カード交換：時間切れのため自動選択');
      this._pushEffect('timeout', this.pendingAction.by, { what: 'classExchange' });
      this._applyClassExchangeReturn(chooser, this.pendingAction.targetId, weakest.map((c) => c.id));
      this.pendingAction = null;
      this._advanceExchangeQueue();
    }
    this.emit('update');
  }

  // ---------- 確認待ち（7わたし・Qボンバー・カード交換） ----------

  // entries: [{ playerId, notice }]。全員がOK（ackConfirm）したら next() で続きを進める。
  // コンピューター・自動プレイ中・切断中の人は少し待って自動でOKする。時間切れでも全員OK扱い。
  _requestConfirm(entries, next) {
    const notices = new Map();
    for (const e of entries || []) {
      const p = this.getPlayer(e.playerId);
      if (!p || p.status === 'left' || notices.has(p.id)) continue;
      notices.set(p.id, e.notice);
    }
    if (this.sim || this.ended || notices.size === 0) {
      next();
      return;
    }
    this._clearConfirmTimers();
    this.pendingConfirm = { waitingFor: new Set(notices.keys()), notices, deadline: Date.now() + CONFIRM_TIMEOUT_MS, next };
    this.confirmTimer = setTimeout(() => this._handleConfirmTimeout(), CONFIRM_TIMEOUT_MS);
    this._scheduleAutoConfirm();
    this.emit('update');
  }

  _needsAutoConfirm(p) {
    return !p || p.isBot || p.autoMode || !p.connected || p.status === 'left';
  }

  _scheduleAutoConfirm() {
    if (this.autoConfirmTimer) {
      clearTimeout(this.autoConfirmTimer);
      this.autoConfirmTimer = null;
    }
    const pc = this.pendingConfirm;
    if (!pc || this.sim || this.botDelayMs === null) return;
    const autoIds = Array.from(pc.waitingFor).filter((id) => this._needsAutoConfirm(this.getPlayer(id)));
    if (autoIds.length === 0) return;
    const delay = Math.min(this.botDelayMs, BOT_ACTION_DELAY_MS) + this._effectExtraDelay();
    this.autoConfirmTimer = setTimeout(() => {
      this.autoConfirmTimer = null;
      for (const id of autoIds) {
        if (this.pendingConfirm !== pc) break;
        if (this._needsAutoConfirm(this.getPlayer(id))) this.ackConfirm(id);
      }
    }, delay);
  }

  _clearConfirmTimers() {
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
    if (this.autoConfirmTimer) {
      clearTimeout(this.autoConfirmTimer);
      this.autoConfirmTimer = null;
    }
  }

  ackConfirm(playerId) {
    const pc = this.pendingConfirm;
    if (this.ended || !pc || !pc.waitingFor.has(playerId)) return { ok: false, error: '確認するものがありません' };
    pc.waitingFor.delete(playerId);
    if (pc.waitingFor.size > 0) {
      this.emit('update');
      return { ok: true };
    }
    this._clearConfirmTimers();
    this.pendingConfirm = null;
    pc.next();
    this.emit('update');
    return { ok: true };
  }

  _handleConfirmTimeout() {
    const pc = this.pendingConfirm;
    if (!pc) return;
    this.confirmTimer = null;
    for (const id of Array.from(pc.waitingFor)) {
      if (this.pendingConfirm !== pc) break;
      this.ackConfirm(id);
    }
  }

  // ---------- あがり／反則／ターン終了 ----------

  _checkZeroHandAgariForAll() {
    const zeroed = this.players.filter((p) => p.status === 'active' && p.hand.length === 0);
    if (zeroed.length === 0) return;
    const rank = this.nextTopRank;
    for (const p of zeroed) {
      p.status = 'finished';
      p.rank = rank;
      this._pushLog(`${p.name} が上がりました！（${rank}位）`);
      this._pushEffect('agari', p.id, { rank });
    }
    this.nextTopRank += zeroed.length;
    this._checkMiyakoOchi();
    this._checkGameEnd();
  }

  _finishPlayer(playerId, { legit }) {
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return;
    if (legit) {
      p.status = 'finished';
      p.rank = this.nextTopRank;
      this.nextTopRank += 1;
      this._pushLog(`${p.name} が上がりました！（${p.rank}位）`);
      this._pushEffect('agari', p.id, { rank: p.rank });
      this._checkMiyakoOchi();
    }
    this._checkGameEnd();
  }

  // 都落ち：前回の大富豪より先に誰かが1位で上がったら、前回の大富豪はその時点で大貧民（最下位）に落ちる
  _checkMiyakoOchi() {
    if (!this.miyakoOchi || this.miyakoOchiDone || this.ended) return;
    const first = this.players.find((p) => p.status === 'finished' && p.rank === 1);
    if (!first) return;
    this.miyakoOchiDone = true;
    const daifugo = this.players.find((p) => p.playerClass === 'daifugo');
    if (!daifugo || daifugo.status !== 'active') return; // 大富豪が1位で上がった（同着含む）か、もう抜けている
    this._faultFinish(daifugo.id, 'miyakoOchi', { toBottom: true });
  }

  // reason: 'foul'（反則負け）| 'left'（離脱）| 'miyakoOchi'（都落ち）。
  // toBottom: true なら、すでに下から埋まっている人を1つずつ繰り上げて、この人を必ず最下位にする（都落ち用）
  _faultFinish(playerId, reason, { toBottom = false } = {}) {
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return;
    p.hand = [];
    p.status = reason;
    if (toBottom) {
      for (const o of this.players) {
        if (o.id !== p.id && o.status !== 'active' && o.status !== 'finished' && o.rank && o.rank > this.nextBottomRank) o.rank -= 1;
      }
      p.rank = this.totalPlayers;
    } else {
      p.rank = this.nextBottomRank;
    }
    this.nextBottomRank -= 1;
    if (reason === 'miyakoOchi') {
      this._pushLog(`${p.name} は都落ちで大貧民になりました（${p.rank}位）`);
      this._pushEffect('miyakoOchi', p.id, { rank: p.rank });
    } else {
      this._pushLog(`${p.name} が${reason === 'foul' ? '反則負け' : '離脱'}しました（${p.rank}位）`);
      this._pushEffect(reason === 'foul' ? 'foul' : 'leave', p.id, { rank: p.rank });
    }
    if (this.field.ownerId === playerId) {
      // 場の所有者が抜けた場合、場は流れた扱いにする
      this._flowField();
    }
    // 抜けた人の確認待ちは、OKした扱いにする（最後に回す）
    const ackLater = this.pendingConfirm && this.pendingConfirm.waitingFor.has(playerId);
    if (this.currentPlayerId === playerId && !this.pendingAction && !this.pendingConfirm) {
      // 特殊効果の処理待ち中は、その解決後の _finalizePlay でターン進行させる
      this._clearTurnTimer();
      const next = this._nextActivePlayerId(playerId);
      this.currentPlayerId = next;
      if (!this._checkGameEnd()) {
        this._startTurnTimer();
      }
    } else {
      this._checkGameEnd();
    }
    if (ackLater && !this.ended) this.ackConfirm(playerId);
  }

  _checkGameEnd() {
    if (this.ended) return true;
    const active = this.getActivePlayers();
    if (active.length <= 1) {
      if (active.length === 1) {
        const last = active[0];
        if (last.hand.length > 0) {
          this.loserReveal = { playerId: last.id, name: last.name, cards: sortHand(last.hand.slice()) };
        }
        last.status = 'finished';
        last.rank = this.nextTopRank <= this.nextBottomRank ? this.nextTopRank : this.nextBottomRank;
      }
      this.ended = true;
      this._clearTurnTimer();
      this._clearActionTimer();
      this._clearBotTimer();
      this._clearConfirmTimers();
      this.pendingConfirm = null;
      this._pushLog('ゲーム終了！');
      this.emit('gameEnd', this._rankingSummary());
      this.emit('update');
      return true;
    }
    return false;
  }

  _finalizePlay(player, playedCards, { skipRevolutionEtc }) {
    const ctx = this.finalContext || { playerId: player.id, playedCards, nextTurnId: this._nextActivePlayerId(player.id), fieldFlowedByEight: false };

    // 上がり判定（直接プレイによるもの）
    // ♠3は常に禁止ではなく、ジョーカー単体へのスペ3返しで上がった場合のみ反則とする
    if (player.hand.length === 0 && player.status === 'active') {
      const isForbidden = !!ctx.spade3Return || playedCards.some((c) => {
        if (c.joker) return true;
        if (c.rank === 8) return true;
        if (c.rank === 11) return true;
        if (isStrongestNormalRank(c.rank, this.revolution)) return true;
        return false;
      });
      if (isForbidden) {
        this._pushLog(ctx.spade3Return
          ? `${player.name} はスペ3返しで上がったため反則負けです。`
          : `${player.name} は禁止カードで上がったため反則負けです。`);
        this._faultFinish(player.id, 'foul');
        this.finalContext = null;
        this.emit('update');
        return { ok: true, foul: true };
      }
      this._finishPlayer(player.id, { legit: true });
    }

    if (this.ended) {
      this.finalContext = null;
      this.emit('update');
      return { ok: true };
    }

    // ターン進行（自分が上がった/反則負けした場合は「再開」せず次の走者へ）
    const continuesSelf = ctx.fieldFlowedByEight && player.status === 'active';
    const nextId = continuesSelf ? player.id : this._nextActivePlayerId(player.id);
    this.currentPlayerId = nextId;
    this.finalContext = null;
    if (this.currentPlayerId) this._startTurnTimer();
    this.emit('update');
    return { ok: true };
  }

  _concludeTurn() {
    const ctx = this.finalContext;
    if (!ctx) return;
    const player = this.getPlayer(ctx.playerId);
    this._finalizePlay(player, ctx.playedCards, { skipRevolutionEtc: true });
  }

  pass(playerId) {
    if (this.ended) return { ok: false, error: 'ゲームは終了しています' };
    if (this.pendingAction) return { ok: false, error: '特殊効果の処理待ちです' };
    if (this.pendingConfirm) return { ok: false, error: '確認待ちです' };
    if (this.currentPlayerId !== playerId) return { ok: false, error: 'あなたの番ではありません' };
    if (!this.field.hand) return { ok: false, error: '場が空のときはパスできません' };
    const player = this.getPlayer(playerId);
    if (!player || player.status !== 'active') return { ok: false, error: '操作できません' };

    this._clearTurnTimer();
    this._pushLog(`${player.name} がパスしました。`);
    this._pushEffect('pass', player.id);
    this.passCount += 1;

    const active = this.getActivePlayers();
    const ownerActive = this.field.ownerId && this.getPlayer(this.field.ownerId)?.status === 'active';
    const required = ownerActive ? active.length - 1 : active.length;

    if (this.passCount >= Math.max(required, 1)) {
      const ownerId = this.field.ownerId;
      this._flowField();
      const nextId = ownerActive ? ownerId : this._nextActivePlayerId(playerId);
      this.currentPlayerId = nextId;
      this._pushLog('場が流れました。');
      this._pushEffect('flow', nextId);
    } else {
      this.currentPlayerId = this._nextActivePlayerId(playerId);
    }

    if (!this._checkGameEnd() && this.currentPlayerId) this._startTurnTimer();
    this.emit('update');
    return { ok: true };
  }

  _handleTurnTimeout() {
    if (this.ended || this.pendingAction || this.pendingConfirm) return;
    const playerId = this.currentPlayerId;
    const player = this.getPlayer(playerId);
    if (!player) return;
    if (this.field.hand) {
      this._pushLog(`${player.name} は時間切れのため自動パスしました。`);
      this._pushEffect('timeout', player.id, { what: 'pass' });
      this.pass(playerId);
    } else {
      // 場が空：最弱の単騎を自動で出す
      const lowest = player.hand.filter((c) => !c.joker).sort((a, b) => a.rank - b.rank)[0] || player.hand[0];
      this._pushLog(`${player.name} は時間切れのため自動でカードを出しました。`);
      this._pushEffect('timeout', player.id, { what: 'play' });
      if (lowest) this.playCards(playerId, [lowest.id]);
    }
  }

  // ---------- 離脱・切断 ----------

  voluntaryLeave(playerId) {
    const p = this.getPlayer(playerId);
    if (!p || p.status !== 'active') return;
    this._faultFinish(playerId, 'left');
    this.emit('update');
  }

  setConnected(playerId, connected) {
    const p = this.getPlayer(playerId);
    if (!p) return;
    p.connected = connected;
    if (this.pendingConfirm) this._scheduleAutoConfirm();
    this.emit('update');
  }

  setAutoMode(playerId, autoMode) {
    const p = this.getPlayer(playerId);
    if (!p) return;
    p.autoMode = autoMode;
    this.emit('update');
    // 自動プレイになったら、その人の番（または選択待ち・確認待ち）をすぐコンピューターに任せる
    this._scheduleBot();
    if (this.pendingConfirm) this._scheduleAutoConfirm();
  }

  destroy() {
    this._clearTurnTimer();
    this._clearActionTimer();
    this._clearBotTimer();
    this._clearConfirmTimers();
  }
}

module.exports = Game;

'use strict';

// コンピューター（CPU）の思考ルーチン。
// Game の状態を読んで「次に打つ手」を返すだけで、状態は一切書き換えない（実際に打つのは Game#runBotStep）。
//
// 考え方:
//   1. 手札を「役の組み合わせ（手組み）」に分け、手組みの重さ（あと何手で上がれそうか）を evalHand で数値にする。
//      見えていないカード（相手が持っているかもしれないカード）と比べて、場を取り切れる役ほど軽い。
//      8切り・7わたし・10捨て・Qボンバー・革命・上がり禁止カードもここで考える。
//   2. 出せる手ごとに「出した後の手組みの重さ」と「場を取れる見込み」を比べて一番良い手を選ぶ。
//   3. 迷う場面（候補が複数あるとき）は、相手の手札を見えている情報と矛盾しないようにランダムに配り直して
//      最後まで打ち合う先読み（モンテカルロ法）で、実際に順位が良くなる手を選ぶ。
//
// 相手の手札は覗かない。使うのは、自分の手札・全員に見えた捨て札（Game#goneCardIds）・
// 7わたしやカード交換で自分が知った持ち主（Game#knownHoldings）・各プレイヤーの枚数だけ。

const { createDeck, JOKER_RANK } = require('./cards');
const { classifyHand, canBeat } = require('./handEvaluator');

const ALL_NORMAL_RANKS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const SUITS = ['S', 'H', 'D', 'C'];
const FULL_DECK = createDeck();
const CARD_BY_ID = new Map(FULL_DECK.map((c) => [c.id, c]));

// 調整用の係数（対戦シミュレーションで決めた値）
const PARAMS = {
  singleDecay: 0.32, // 単体：自分より強い未知のカード1枚あたりの弱まり方
  multiDecay: 0.55, // 複数：自分より強い組を作れそうな数字1つあたりの弱まり方
  stairsDecay: 0.6,
  meldBase: 0.12, // 場を取り切れる役でも1手は使う分の重さ
  eightCost: 0.04, // 8切りは出しても親が続くのでほぼ重さゼロ
  forbidPenalty: 1.6, // 上がれる役（禁止カード以外）が残っていないときの重さ
  leadValue: 0.55, // 親（場が空の状態で出す権利）を取る価値の係数
  holdPremium: 0.25, // 確実に場を取れる札を急いで使わない分
  defense: 0.9, // 上がりそうな相手に親を渡さない重み
  qOppWeight: 0.12, // Qボンバーで相手の強いカードを捨てさせる価値
  shedQ: 0.8,
};

// 先読み（モンテカルロ）の予算。サーバーの他の処理を止めすぎないよう時間で打ち切る。
const SEARCH = {
  timeBudgetMs: 180,
  maxCandidates: 6,
  minRollouts: 8,
  maxRollouts: 400,
};

// ---------------------------------------------------------------
// 強さの基本
// ---------------------------------------------------------------

// rank の強さ（数値が大きいほど強い）。rev = 革命 XOR Jバック
function rv(rank, rev) {
  if (rank === JOKER_RANK) return 1000;
  return rev ? 18 - rank : rank;
}

function strongestRank(revolution) {
  return revolution ? 3 : 15;
}

// ---------------------------------------------------------------
// 見えていないカードの集計（相手が持っている可能性があるカード）
// ---------------------------------------------------------------

function buildView(game, viewerId) {
  const me = game.getPlayer(viewerId);
  const mine = new Set(me.hand.map((c) => c.id));
  const gone = game.goneCardIds || new Set();
  const known = (game.knownHoldings && game.knownHoldings.get(viewerId)) || new Map();
  const unknownIds = [];
  for (const c of FULL_DECK) {
    if (mine.has(c.id) || gone.has(c.id)) continue;
    // 自分が渡した・受け取ったカードで、持ち主がもう上がった／抜けたなら場から消えている
    const holder = known.get(c.id);
    if (holder) {
      const hp = game.getPlayer(holder);
      if (hp && hp.status !== 'active') continue;
    }
    unknownIds.push(c.id);
  }
  return makeCounts(unknownIds);
}

function fastViewOf(view) {
  if (!view._fast) view._fast = { ...view, fast: true, memo: new Map(), costCache: view.costCache };
  return view._fast;
}

function makeCounts(unknownIds) {
  const uRank = new Array(17).fill(0);
  const uSuitRank = {};
  for (const s of SUITS) uSuitRank[s] = new Array(17).fill(0);
  let uJ = 0;
  let uS3 = false;
  for (const id of unknownIds) {
    const c = CARD_BY_ID.get(id);
    if (c.joker) {
      uJ++;
      continue;
    }
    uRank[c.rank]++;
    uSuitRank[c.suit][c.rank] = 1;
    if (c.suit === 'S' && c.rank === 3) uS3 = true;
  }
  return { unknownIds, uRank, uSuitRank, uJ, uS3, memo: new Map(), costCache: new Map() };
}

// ---------------------------------------------------------------
// 役（メルド）の強さ：見えていないカードでどれだけ負けうるか
// ---------------------------------------------------------------

// meld: { kind, length, rank, maxRank, minRank, suit, cards }
function meldThreat(meld, view, rev) {
  const { uRank, uJ } = view;
  if (meld.kind === 'single') {
    if (meld.rank === JOKER_RANK) return view.uS3 ? 0.6 : 0; // ♠3返しだけが怖い
    const v = rv(meld.rank, rev);
    let t = uJ;
    for (let q = 3; q <= 15; q++) if (rv(q, rev) > v) t += uRank[q];
    return t;
  }
  if (meld.kind === 'multi') {
    if (meld.rank === JOKER_RANK) return 0;
    const n = meld.length;
    const v = rv(meld.rank, rev);
    let t = 0;
    for (let q = 3; q <= 15; q++) {
      if (rv(q, rev) <= v) continue;
      if (uRank[q] >= n) t += 1;
      else if (uRank[q] + uJ >= n) t += 0.4;
    }
    if (n === 3) t *= 0.35;
    else if (n >= 4) t *= 0.12;
    return t;
  }
  // 階段
  const n = meld.length;
  const v = rev ? 18 - meld.maxRank : meld.maxRank;
  let t = 0;
  for (const s of SUITS) {
    const row = view.uSuitRank[s];
    for (let lo = 3; lo + n - 1 <= 15; lo++) {
      const hi = lo + n - 1;
      if ((rev ? 18 - hi : hi) <= v) continue;
      let have = 0;
      for (let r = lo; r <= hi; r++) have += row[r];
      const missing = n - have;
      if (missing <= 0) t += 1;
      else if (missing <= uJ && have > 0) t += 0.4;
    }
  }
  return t;
}

function meldStrength(meld, view, rev) {
  const t = meldThreat(meld, view, rev);
  if (t <= 0) return 1;
  const k = meld.kind === 'single' ? PARAMS.singleDecay : meld.kind === 'multi' ? PARAMS.multiDecay : PARAMS.stairsDecay;
  return Math.exp(-k * t);
}

function meldHasRank(meld, rank) {
  if (meld.kind === 'stairs') return rank >= meld.minRank && rank <= meld.maxRank;
  return meld.rank === rank;
}

function meldEffectCount(meld, rank) {
  if (meld.kind === 'stairs') return meldHasRank(meld, rank) ? 1 : 0;
  return meld.rank === rank ? meld.length : 0;
}

function isRevolutionMeld(meld) {
  if (meld.kind === 'stairs') return meld.length >= 4;
  return meld.kind === 'multi' && meld.length >= 4 && meld.rank !== JOKER_RANK;
}

// この役で手札を0枚にすると反則になるか（8・J・ジョーカー・最強札）。revAfter は出した後の革命状態。
function meldForbiddenAsLast(meld, revAfter) {
  if (meld.cards.some((c) => c.joker)) return true;
  if (meldHasRank(meld, 8) || meldHasRank(meld, 11)) return true;
  if (meldHasRank(meld, strongestRank(revAfter))) return true;
  return false;
}

// ---------------------------------------------------------------
// 手札の評価（手組みを探して「重さ」を最小化）
// ---------------------------------------------------------------

function stairsWindows(cards, forEval) {
  // 同じスートで連続する3枚以上（ジョーカーで穴埋め・延長可）をすべて列挙
  const jokers = cards.filter((c) => c.joker);
  const J = jokers.length;
  const out = [];
  for (const s of SUITS) {
    const bySuit = new Map();
    for (const c of cards) if (!c.joker && c.suit === s) bySuit.set(c.rank, c);
    if (bySuit.size === 0 || bySuit.size + J < 3) continue;
    for (let lo = 3; lo <= 13; lo++) {
      for (let hi = lo + 2; hi <= 15; hi++) {
        let missing = 0;
        let real = 0;
        for (let r = lo; r <= hi; r++) {
          if (bySuit.has(r)) real++;
          else missing++;
        }
        if (missing > J) break; // hi を伸ばすほど穴は増える
        if (real === 0) continue;
        // 手札の評価では、ジョーカーで端を伸ばすだけの窓は3枚にするとき以外は省く（計算量を抑えるため）
        if (forEval && missing > 0 && (!bySuit.has(lo) || !bySuit.has(hi)) && !(real === 2 && hi - lo === 2)) continue;
        const cs = [];
        for (let r = lo; r <= hi; r++) if (bySuit.has(r)) cs.push(bySuit.get(r));
        for (let i = 0; i < missing; i++) cs.push(jokers[i]);
        const realRanks = cs.filter((c) => !c.joker).map((c) => c.rank);
        const realMin = Math.min(...realRanks);
        out.push({
          kind: 'stairs',
          length: hi - lo + 1,
          minRank: lo,
          maxRank: hi,
          suit: s,
          cards: cs,
          jokersUsed: missing,
          choice: { extendDown: realMin - lo },
        });
      }
    }
  }
  return out;
}

function meldCost(meld, view, rev) {
  if (meldHasRank(meld, 8)) return PARAMS.eightCost;
  const key = meld.kind === 'stairs'
    ? `s${meld.maxRank}:${meld.length}:${rev ? 1 : 0}`
    : `${meld.kind[0]}${meld.rank}:${meld.length}:${rev ? 1 : 0}`;
  let c = view.costCache.get(key);
  if (c === undefined) {
    const s = meldStrength(meld, view, rev);
    c = 1 - (1 - PARAMS.meldBase) * s;
    view.costCache.set(key, c);
  }
  return c;
}

// 手札 cards を評価する。小さいほど良い（＝早く上がれる）。
// revolution: その時点の革命状態。extra: { shed, shedRanks } この直後に追加で捨てられる枚数（7わたし・10捨て・Qボンバー）
function evalHand(cards, view, revolution, extra) {
  if (cards.length === 0) return -5;
  const ex = extra || {};
  const key = handKey(cards) + (revolution ? 'R' : 'N') + '|' + (ex.shed || 0) + '|' + (ex.shedRanks || 0);
  const memo = view.memo;
  if (memo.has(key)) return memo.get(key);
  const res = searchDecomposition(cards, view, revolution, ex);
  memo.set(key, res.cost);
  return res.cost;
}

function handKey(cards) {
  return cards.map((c) => c.id).sort().join(',');
}

function searchDecomposition(cards, view, revolution, ex) {
  const jokers = cards.filter((c) => c.joker);
  // 手札が多いとき・先読みの中（view.fast）は探す範囲を絞る
  const big = cards.length > 13;
  const fast = !!view.fast;
  const windows = fast ? stairsWindows(cards, true).filter((w) => w.jokersUsed === 0) : stairsWindows(cards, true);
  const maxSets = fast ? 4 : big ? 8 : 24;
  // 長い階段・ジョーカーを使わない階段から試す
  windows.sort((a, b) => (a.jokersUsed - b.jokersUsed) || (b.length - a.length));
  let best = { cost: Infinity, melds: null };

  // 階段の選び方（重ならない組み合わせ）を列挙
  const stairsSets = [];
  const pick = (start, chosen, usedIds, jokersUsed) => {
    stairsSets.push(chosen.slice());
    if (stairsSets.length > maxSets) return;
    for (let i = start; i < windows.length; i++) {
      const w = windows[i];
      if (jokersUsed + w.jokersUsed > jokers.length) continue;
      if (w.cards.some((c) => !c.joker && usedIds.has(c.id))) continue;
      const nextUsed = new Set(usedIds);
      for (const c of w.cards) if (!c.joker) nextUsed.add(c.id);
      chosen.push(w);
      pick(i + 1, chosen, nextUsed, jokersUsed + w.jokersUsed);
      chosen.pop();
    }
  };
  pick(0, [], new Set(), 0);

  for (const st of stairsSets) {
    const used = new Set();
    let jUsed = 0;
    for (const w of st) {
      for (const c of w.cards) if (!c.joker) used.add(c.id);
      jUsed += w.jokersUsed;
    }
    // 階段で使ったジョーカーを割り当て直す
    const stMelds = st.map((w) => {
      const real = w.cards.filter((c) => !c.joker);
      return { ...w, cards: real.concat(jokers.slice(0, 0)) , _jokers: w.jokersUsed };
    });
    let jokerIdx = 0;
    for (const m of stMelds) {
      const js = jokers.slice(jokerIdx, jokerIdx + m._jokers);
      jokerIdx += m._jokers;
      m.cards = m.cards.concat(js);
    }
    const freeJokers = jokers.slice(jokerIdx);
    const rest = cards.filter((c) => !c.joker && !used.has(c.id));
    const groups = new Map();
    for (const c of rest) {
      if (!groups.has(c.rank)) groups.set(c.rank, []);
      groups.get(c.rank).push(c);
    }
    const ranks = Array.from(groups.keys());

    // ジョーカーの使い方：単体／2枚組／どこかの数字に足す。
    // 足す先は、革命になる数字と、弱い順に3つの数字だけに絞る（手札が多いときの計算量を抑えるため）
    const fj = freeJokers.length;
    const weakOrder = ranks.slice().sort((a, b) => rv(a, revolution) - rv(b, revolution));
    const attachTargets = new Set(fast ? [] : weakOrder.slice(0, big ? 1 : 3));
    for (const r of ranks) if (groups.get(r).length + fj >= 4 && groups.get(r).length >= 2) attachTargets.add(r);
    const targets = Array.from(attachTargets);
    const jokerPlans = [];
    if (fj === 0) jokerPlans.push([]);
    else if (fj === 1) {
      jokerPlans.push([{ type: 'single' }]);
      for (const r of targets) jokerPlans.push([{ type: 'attach', rank: r }]);
    } else {
      jokerPlans.push([{ type: 'pair' }]);
      jokerPlans.push([{ type: 'single' }, { type: 'single' }]);
      for (const r of targets) {
        jokerPlans.push([{ type: 'single' }, { type: 'attach', rank: r }]);
        jokerPlans.push([{ type: 'attach', rank: r }, { type: 'attach', rank: r }]);
      }
      for (let i = 0; i < targets.length; i++) {
        for (let j = i + 1; j < targets.length; j++) {
          jokerPlans.push([{ type: 'attach', rank: targets[i] }, { type: 'attach', rank: targets[j] }]);
        }
      }
    }

    for (const plan of jokerPlans) {
      const melds = stMelds.slice();
      const attach = new Map();
      let jk = 0;
      for (const step of plan) {
        if (step.type === 'single') {
          melds.push({ kind: 'single', length: 1, rank: JOKER_RANK, cards: [freeJokers[jk++]] });
        } else if (step.type === 'pair') {
          melds.push({ kind: 'multi', length: 2, rank: JOKER_RANK, cards: [freeJokers[jk++], freeJokers[jk++]] });
        } else {
          if (!attach.has(step.rank)) attach.set(step.rank, []);
          attach.get(step.rank).push(freeJokers[jk++]);
        }
      }
      const quads = [];
      for (const r of ranks) {
        const base = groups.get(r);
        const add = attach.get(r);
        const g = add ? base.concat(add) : base;
        if (g.length === 4 && !add) quads.push(melds.length);
        melds.push({ kind: g.length === 1 ? 'single' : 'multi', length: g.length, rank: r, cards: g });
      }
      // 4枚組は「革命として出す」か「2枚ずつに分ける」を両方試す（4枚組は多くても2つまで試す）
      const qn = Math.min(quads.length, 2);
      for (let mask = 0; mask < (1 << qn); mask++) {
        let all = melds;
        if (mask) {
          all = melds.slice();
          for (let b = 0; b < qn; b++) {
            if (!(mask & (1 << b))) continue;
            const m = melds[quads[b]];
            all[quads[b]] = { kind: 'multi', length: 2, rank: m.rank, cards: m.cards.slice(0, 2) };
            all.push({ kind: 'multi', length: 2, rank: m.rank, cards: m.cards.slice(2) });
          }
        }
        const cost = scoreMelds(all, view, revolution, ex);
        if (cost < best.cost) best = { cost, melds: all };
      }
    }
  }
  return best;
}

function scoreMelds(melds, view, revolution, ex) {
  // 革命の役を含むなら、それ以外の役は革命後の強さで数える
  let revCount = 0;
  for (const m of melds) if (isRevolutionMeld(m)) revCount++;
  const revAfter = revCount % 2 === 1 ? !revolution : revolution;
  let total = 0;
  let shed = ex.shed || 0;
  let shedRanks = ex.shedRanks || 0;
  const singleCosts = [];
  const rankCosts = [];
  let hasFinisher = false;
  for (const m of melds) {
    const rev = isRevolutionMeld(m) ? revolution : revAfter;
    const c = meldCost(m, view, rev);
    total += c;
    if (!meldHasRank(m, 8) && !isRevolutionMeld(m)) {
      if (m.kind === 'single' && m.rank !== JOKER_RANK) singleCosts.push(c);
      if (m.kind !== 'stairs' && m.rank !== JOKER_RANK) rankCosts.push(c);
    }
    shed += meldEffectCount(m, 7) + meldEffectCount(m, 10);
    shedRanks += meldEffectCount(m, 12);
    if (!meldForbiddenAsLast(m, revAfter)) hasFinisher = true;
  }
  // 7わたし・10捨てで、いらない単体を手放せる
  if (shed > 0 && singleCosts.length > 0) {
    singleCosts.sort((a, b) => b - a);
    for (let i = 0; i < Math.min(shed, singleCosts.length); i++) total -= singleCosts[i] * 0.95;
  }
  // Qボンバーで自分の弱い数字をまとめて捨てられる
  if (shedRanks > 0 && rankCosts.length > 0) {
    rankCosts.sort((a, b) => b - a);
    for (let i = 0; i < Math.min(shedRanks, rankCosts.length); i++) total -= rankCosts[i] * PARAMS.shedQ * 0.7;
  }
  if (!hasFinisher) total += PARAMS.forbidPenalty + (melds.length <= 2 ? 1 : 0);
  return total;
}

function bestMelds(cards, view, revolution) {
  const key = 'M' + handKey(cards) + (revolution ? 'R' : 'N');
  const memo = view.memo;
  if (memo.has(key)) return memo.get(key);
  const melds = searchDecomposition(cards, view, revolution, {}).melds || [];
  memo.set(key, melds);
  return melds;
}

// ---------------------------------------------------------------
// 出せる手の列挙
// ---------------------------------------------------------------

function combos(arr, k) {
  const out = [];
  const rec = (start, acc) => {
    if (acc.length === k) {
      out.push(acc.slice());
      return;
    }
    for (let i = start; i < arr.length; i++) {
      acc.push(arr[i]);
      rec(i + 1, acc);
      acc.pop();
    }
  };
  rec(0, []);
  return out;
}

// 手札から作れる役の候補。follow を渡すと、その種類・枚数の役だけを作る。
function generateCandidates(hand, follow) {
  const jokers = hand.filter((c) => c.joker);
  const J = jokers.length;
  const groups = new Map();
  for (const c of hand) {
    if (c.joker) continue;
    if (!groups.has(c.rank)) groups.set(c.rank, []);
    groups.get(c.rank).push(c);
  }
  const out = [];
  const leading = !follow;
  const wantKind = follow ? follow.kind : null;
  const wantLen = follow ? follow.length : null;

  // 単体
  if (leading || wantKind === 'single') {
    for (const c of hand) if (!c.joker) out.push({ cards: [c] });
    if (J > 0) out.push({ cards: [jokers[0]] });
  }
  // 複数（同じ数字）
  if (leading || wantKind === 'multi') {
    for (const [, g] of groups) {
      const maxK = g.length + J;
      for (let k = 2; k <= maxK; k++) {
        if (!leading && k !== wantLen) continue;
        for (let j = 0; j <= Math.min(J, k - 1); j++) {
          const real = k - j;
          if (real < 1 || real > g.length) continue;
          // 親のときはスートの選び方は1通りで十分（縛りがないため）。付いていくときは縛りに合わせて全通り。
          const sets = leading ? [g.slice(0, real)] : combos(g, real);
          for (const s of sets) out.push({ cards: s.concat(jokers.slice(0, j)) });
        }
      }
    }
    if (J === 2 && (leading || wantLen === 2)) out.push({ cards: jokers.slice() });
  }
  // 階段
  if (leading || wantKind === 'stairs') {
    for (const w of stairsWindows(hand)) {
      if (!leading && w.length !== wantLen) continue;
      out.push({ cards: w.cards, stairsChoice: w.choice });
    }
  }
  return out;
}

function suitsOf(cards) {
  const s = new Set();
  for (const c of cards) if (!c.joker) s.add(c.suit);
  return s;
}

// Game#playCards と同じ条件で合法な手だけを返す（状態は変えない）
function legalPlays(game, playerId) {
  const player = game.getPlayer(playerId);
  const field = game.field.hand;
  const cands = generateCandidates(player.hand, field ? { kind: field.kind, length: field.length } : null);
  const out = [];
  const seen = new Set();
  for (const cand of cands) {
    const hand = classifyHand(cand.cards, cand.stairsChoice);
    if (!hand.ok) continue;
    const key = cand.cards.map((c) => c.id).sort().join(',') + '|' + (cand.stairsChoice ? cand.stairsChoice.extendDown : '');
    if (seen.has(key)) continue;
    const isSpade3Return = !!(field && field.kind === 'single' && field.rank === JOKER_RANK &&
      hand.kind === 'single' && cand.cards[0].suit === 'S' && cand.cards[0].rank === 3);
    if (!isSpade3Return) {
      if (field && !canBeat(field, hand, game.reversed)) continue;
      if (game.chain.mandatorySuits) {
        const present = suitsOf(cand.cards);
        let missing = 0;
        for (const s of game.chain.mandatorySuits) if (!present.has(s)) missing++;
        const jc = cand.cards.filter((c) => c.joker).length;
        if (missing > jc) continue;
      }
    }
    seen.add(key);
    out.push({ cards: cand.cards, stairsChoice: cand.stairsChoice, hand, isSpade3Return });
  }
  return out;
}

// ---------------------------------------------------------------
// 1手の評価
// ---------------------------------------------------------------

function toMeld(play) {
  const h = play.hand;
  if (h.kind === 'stairs') return { kind: 'stairs', length: h.length, minRank: h.minRank, maxRank: h.maxRank, suit: h.suit, cards: play.cards };
  return { kind: h.kind, length: h.length, rank: h.rank, cards: play.cards };
}

function removeCards(hand, cards) {
  const ids = new Set(cards.map((c) => c.id));
  return hand.filter((c) => !ids.has(c.id));
}

function opponentsInfo(game, playerId) {
  const opps = game.players.filter((p) => p.id !== playerId && p.status === 'active');
  let minCount = Infinity;
  for (const p of opps) minCount = Math.min(minCount, p.hand.length);
  return { opps, minCount };
}

// 手を1つ打った後の見込み（小さいほど良い）
function scorePlay(game, playerId, play, view) {
  const me = game.getPlayer(playerId);
  const meld = toMeld(play);
  const rest = removeCards(me.hand, play.cards);
  const revAfter = isRevolutionMeld(meld) ? !game.revolution : game.revolution;
  const leading = !game.field.hand;
  const { minCount } = opponentsInfo(game, playerId);

  // 上がり
  if (rest.length === 0) {
    if (play.isSpade3Return || meldForbiddenAsLast(meld, revAfter)) return 50; // 反則負けになる
    return -100;
  }

  // この手で起きる追加の捨て（7わたし・10捨て・Qボンバー）
  const shed = meldEffectCount(meld, 7) + meldEffectCount(meld, 10);
  const shedRanks = meldEffectCount(meld, 12);
  // 7わたし・10捨てで残りを全部手放せるなら、そのまま上がれる
  if (shed >= rest.length) return -90;
  let after = evalHand(rest, view, revAfter, { shed, shedRanks });

  // 場を取れる見込み
  const eightCut = meldHasRank(meld, 8);
  let pWin;
  if (eightCut || play.isSpade3Return) pWin = 1;
  else {
    const jflip = meldHasRank(meld, 11);
    const trickRev = (revAfter !== (game.jbackActive !== jflip));
    pWin = meldStrength(meld, view, trickRev);
  }
  // 親を取ったら、いちばん重い役を処理できる
  const melds = bestMelds(rest, view, revAfter);
  let worst = 0;
  for (const m of melds) worst = Math.max(worst, meldCost(m, view, revAfter));
  const lv = PARAMS.leadValue * worst + 0.08;
  after -= lv * pWin;

  // 確実に場を取れる札は、付いていく場面で急いで使わない（上がり間近の相手がいないとき）
  if (!leading && pWin >= 0.999 && !eightCut && minCount > 2) after += PARAMS.holdPremium;

  // 上がりそうな相手がいるとき、親を相手に渡す単体・ペアの先出しは危ない
  if (leading && minCount <= 2 && pWin < 0.999) {
    if (meld.kind === 'single' && minCount === 1) after += PARAMS.defense * (1 - pWin);
    else if (meld.length <= minCount) after += PARAMS.defense * 0.5 * (1 - pWin);
  }
  return after;
}

function scorePass(game, playerId, view) {
  const me = game.getPlayer(playerId);
  let s = evalHand(me.hand, view, game.revolution, {});
  const owner = game.field.ownerId ? game.getPlayer(game.field.ownerId) : null;
  if (owner && owner.status === 'active' && owner.id !== playerId && owner.hand.length <= 2) {
    // 場の持ち主が上がり間近。パスすると親を渡してしまう
    s += PARAMS.defense * (owner.hand.length === 1 ? 1.2 : 0.6);
  }
  return s;
}

// 確実に場を取れる役だけを先に出し、最後に上がれる役で上がる道があるか
function findGoOut(game, playerId, view) {
  const me = game.getPlayer(playerId);
  if (game.field.hand) return null;
  const melds = bestMelds(me.hand, view, game.revolution);
  if (melds.length === 0 || melds.length > 7) return null;
  const order = [];
  const used = new Array(melds.length).fill(false);
  let found = null;
  const dfs = (rev) => {
    if (found) return;
    const left = [];
    for (let i = 0; i < melds.length; i++) if (!used[i]) left.push(i);
    if (left.length === 1) {
      const m = melds[left[0]];
      const revAfter = isRevolutionMeld(m) ? !rev : rev;
      if (!meldForbiddenAsLast(m, revAfter)) found = order.concat([left[0]]);
      return;
    }
    for (const i of left) {
      const m = melds[i];
      const sure = meldHasRank(m, 8) || meldThreat(m, view, rev) <= 0;
      if (!sure) continue;
      used[i] = true;
      order.push(i);
      dfs(isRevolutionMeld(m) ? !rev : rev);
      order.pop();
      used[i] = false;
      if (found) return;
    }
  };
  dfs(game.revolution);
  if (!found) return null;
  return melds[found[0]];
}

function playFromMeld(game, playerId, meld) {
  const plays = legalPlays(game, playerId);
  const ids = meld.cards.map((c) => c.id).sort().join(',');
  return plays.find((p) => p.cards.map((c) => c.id).sort().join(',') === ids) || null;
}

// ヒューリスティックだけで手を選ぶ（先読みの中でも使う）
function rankMoves(game, playerId, view) {
  let plays = legalPlays(game, playerId);
  if (plays.length > 20 && !view.fast) {
    // 候補が多いとき（2〜3人戦の序盤など）は、まず軽い評価で絞ってからきちんと比べる
    const quick = fastViewOf(view);
    plays = plays
      .map((p) => ({ p, s: scorePlay(game, playerId, p, quick) }))
      .sort((a, b) => a.s - b.s)
      .slice(0, 14)
      .map((x) => x.p);
  }
  const scored = plays.map((p) => ({ type: 'play', play: p, score: scorePlay(game, playerId, p, view) }));
  if (game.field.hand) scored.push({ type: 'pass', score: scorePass(game, playerId, view) });
  scored.sort((a, b) => a.score - b.score);
  return scored;
}

function moveToAction(m) {
  if (!m || m.type === 'pass') return { type: 'pass' };
  return { type: 'play', cardIds: m.play.cards.map((c) => c.id), stairsChoice: m.play.stairsChoice };
}

// ---------------------------------------------------------------
// 先読み（決定化モンテカルロ）
// ---------------------------------------------------------------

// 相手の手札を、見えている情報（枚数・知っている持ち主）と矛盾しないようにランダムに配り直したコピーを作る
function determinize(game, playerId, rng) {
  const g = game.clone();
  const me = g.getPlayer(playerId);
  const known = (game.knownHoldings && game.knownHoldings.get(playerId)) || new Map();
  const view = buildView(game, playerId);
  const pool = view.unknownIds.slice();
  const opps = g.players.filter((p) => p.id !== playerId && p.status === 'active');
  const need = new Map(opps.map((p) => [p.id, p.hand.length]));
  const newHands = new Map(opps.map((p) => [p.id, []]));
  // 持ち主を知っているカードは先にその人へ
  const poolSet = new Set(pool);
  for (const [cid, holder] of known) {
    if (!poolSet.has(cid) || !need.has(holder)) continue;
    if (newHands.get(holder).length >= need.get(holder)) continue;
    newHands.get(holder).push(CARD_BY_ID.get(cid));
    poolSet.delete(cid);
  }
  const rest = Array.from(poolSet);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  let k = 0;
  for (const p of opps) {
    const h = newHands.get(p.id);
    while (h.length < need.get(p.id) && k < rest.length) h.push(CARD_BY_ID.get(rest[k++]));
    p.hand = h;
  }
  me.hand = me.hand.slice();
  return g;
}

// 先読みの中で使う速い方策（全員が同じ考え方で打つと仮定）
function rolloutPolicy(g, actorId, cache) {
  const pa = g.pendingAction;
  if (pa) {
    if (pa.type === 'qbomber') return g.resolveQBomber(actorId, chooseQBomber(g, actorId, true));
    if (pa.type === 'sevenGive') return g.resolveSevenGive(actorId, chooseSevenGive(g, actorId, true));
    if (pa.type === 'tenDiscard') return g.resolveTenDiscard(actorId, chooseTenDiscard(g, actorId, true));
    if (pa.type === 'classExchange') return g.resolveClassExchange(actorId, chooseClassExchange(g, actorId, true));
    return null;
  }
  const view = rolloutView(g, actorId, cache);
  const go = findGoOut(g, actorId, view);
  let best = null;
  if (go) {
    const p = playFromMeld(g, actorId, go);
    if (p) best = { type: 'play', play: p };
  }
  if (!best) {
    const ranked = rankMoves(g, actorId, view);
    best = ranked[0];
  }
  if (!best || best.type === 'pass') return g.pass(actorId);
  return g.playCards(actorId, best.play.cards.map((c) => c.id), best.play.stairsChoice);
}

// 先読み中の各プレイヤーの視点：自分以外の残り手札すべてを「見えていないカード」とみなす
function rolloutView(g, actorId, cache) {
  const ids = [];
  for (const p of g.players) {
    if (p.id === actorId || p.status !== 'active') continue;
    for (const c of p.hand) ids.push(c.id);
  }
  const key = actorId + ':' + ids.length + ':' + ids.join(',');
  if (cache.has(key)) return cache.get(key);
  const v = makeCounts(ids);
  v.fast = true;
  cache.set(key, v);
  return v;
}

function finalRankScore(g, playerId) {
  const p = g.getPlayer(playerId);
  const n = g.totalPlayers;
  if (p.status === 'foul' || p.status === 'left') return 0;
  if (p.rank) return (n - p.rank) / Math.max(1, n - 1); // 1位=1, 最下位=0
  return 0.5;
}

function simulateToEnd(g, playerId, maxSteps) {
  const cache = new Map();
  let steps = 0;
  while (!g.ended && steps < maxSteps) {
    const me = g.getPlayer(playerId);
    if (me.status !== 'active') break;
    const actorId = g.pendingAction ? g.pendingAction.by : g.currentPlayerId;
    if (!actorId) break;
    const r = rolloutPolicy(g, actorId, cache);
    if (!r || !r.ok) {
      // 念のため：先読みで打てない手になったら時間切れ扱いで進める
      if (g.pendingAction) g._handleActionTimeout();
      else g._handleTurnTimeout();
    }
    steps++;
  }
  const me = g.getPlayer(playerId);
  if (me.status === 'active' && !g.ended) {
    // 打ち切り：残り枚数の少なさで順位を見積もる
    const active = g.getActivePlayers();
    const better = active.filter((p) => p.id !== playerId && p.hand.length < me.hand.length).length;
    const n = g.totalPlayers;
    const estRank = g.nextTopRank + better;
    return (n - estRank) / Math.max(1, n - 1);
  }
  return finalRankScore(g, playerId);
}

function makeRng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function applyMove(g, playerId, m) {
  if (m.type === 'pass') return g.pass(playerId);
  return g.playCards(playerId, m.play.cards.map((c) => c.id), m.play.stairsChoice);
}

function monteCarloChoose(game, playerId, ranked, opts) {
  const budget = (opts && opts.timeBudgetMs) || SEARCH.timeBudgetMs;
  const cands = ranked.slice(0, SEARCH.maxCandidates);
  // ヒューリスティックで明らかに悪い手は外す
  const bestScore = cands[0].score;
  const pool = cands.filter((c, i) => i === 0 || c.score - bestScore < 1.2);
  if (pool.length <= 1) return pool[0];
  const stats = pool.map(() => ({ sum: 0, n: 0 }));
  const rng = makeRng((Date.now() ^ (game.effectSeq * 2654435761)) >>> 0);
  const start = Date.now();
  let rounds = 0;
  while (rounds < SEARCH.maxRollouts) {
    // 同じ配り直しで全候補を比べる（ばらつきを抑えるため）
    const seed = Math.floor(rng() * 1e9);
    const vals = [];
    let aborted = false;
    for (let i = 0; i < pool.length; i++) {
      // 手札が多い（2〜3人戦の序盤など）と1回の先読みが重いので、時間を超えたらその回は捨てて打ち切る
      if (Date.now() - start > budget * 2) {
        aborted = true;
        break;
      }
      const g = determinize(game, playerId, makeRng(seed));
      const r = applyMove(g, playerId, pool[i]);
      vals.push(!r || !r.ok ? 0 : simulateToEnd(g, playerId, 400));
    }
    if (aborted) break;
    for (let i = 0; i < pool.length; i++) {
      stats[i].sum += vals[i];
      stats[i].n += 1;
    }
    rounds++;
    if (rounds >= SEARCH.minRollouts && Date.now() - start > budget) break;
  }
  // 先読みが少なすぎるときは当てにせず、ヒューリスティックの一番手にする
  if (rounds < SEARCH.minRollouts) return pool[0];
  let bestIdx = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < pool.length; i++) {
    // 同点に近いときはヒューリスティックの順を優先する
    const v = stats[i].sum / Math.max(1, stats[i].n) - i * 0.002;
    if (v > bestVal) {
      bestVal = v;
      bestIdx = i;
    }
  }
  return pool[bestIdx];
}

// ---------------------------------------------------------------
// 公開：手番の手
// ---------------------------------------------------------------

// 戻り値: { type: 'play', cardIds, stairsChoice } | { type: 'pass' }
// opts.search === false なら先読みしない（弱めのCPUや先読み内部で使う）
function chooseMove(game, playerId, opts = {}) {
  const view = buildView(game, playerId);
  const go = findGoOut(game, playerId, view);
  if (go) {
    const p = playFromMeld(game, playerId, go);
    if (p) return moveToAction({ type: 'play', play: p });
  }
  const ranked = rankMoves(game, playerId, view);
  if (ranked.length === 0) return { type: 'pass' };
  // 上がれる手があれば即決
  if (ranked[0].score <= -50) return moveToAction(ranked[0]);
  if (opts.search === false || ranked.length === 1) return moveToAction(ranked[0]);
  return moveToAction(monteCarloChoose(game, playerId, ranked, opts));
}

// ---------------------------------------------------------------
// 公開：特殊効果の選択
// ---------------------------------------------------------------

function viewFor(game, playerId, fast) {
  if (!fast) return buildView(game, playerId);
  const ids = [];
  for (const p of game.players) {
    if (p.id === playerId || p.status !== 'active') continue;
    for (const c of p.hand) ids.push(c.id);
  }
  return makeCounts(ids);
}

// 手札から count 枚を手放すとき、残りが一番良くなる組み合わせを1枚ずつ選ぶ
function pickCardsToShed(hand, count, view, revolution) {
  let rest = hand.slice();
  const picked = [];
  for (let k = 0; k < count && rest.length > 0; k++) {
    let best = null;
    let bestVal = Infinity;
    const tried = new Set();
    for (const c of rest) {
      // 同じ数字・同じ扱いのカードは1回だけ試す（スートは縛り以外で差がほぼない）
      const sig = c.joker ? 'J' : c.rank + ':' + (rest.filter((x) => !x.joker && x.suit === c.suit && Math.abs(x.rank - c.rank) <= 2).length > 1 ? c.suit : '');
      if (tried.has(sig)) continue;
      tried.add(sig);
      const v = evalHand(removeCards(rest, [c]), view, revolution, {});
      if (v < bestVal) {
        bestVal = v;
        best = c;
      }
    }
    picked.push(best);
    rest = removeCards(rest, [best]);
  }
  return picked;
}

function chooseQBomber(game, playerId, fast) {
  const pa = game.pendingAction;
  const count = pa.count;
  const me = game.getPlayer(playerId);
  const view = viewFor(game, playerId, fast);
  const myRanks = new Set(me.hand.filter((c) => !c.joker).map((c) => c.rank));
  const hasJoker = me.hand.some((c) => c.joker);
  // 自分の手札が全部消える指定があれば、それで上がる（Qボンバーでの上がりは反則にならない）
  if (!hasJoker && myRanks.size > 0 && myRanks.size <= count) {
    const picks = Array.from(myRanks);
    for (const r of rankByOpponentLoss(view, game.revolution)) {
      if (picks.length >= count) break;
      if (!picks.includes(r)) picks.push(r);
    }
    return picks.slice(0, count);
  }
  // 相手の強いカードが消えるほど良い、弱いカードが消えるのは相手の得
  const oppEffect = (r) => view.uRank[r] * ((rv(r, game.revolution) - 3) / 12 - 0.45) * PARAMS.qOppWeight * 2;
  // 1つずつ、それまでに選んだ数字と合わせて一番良くなる数字を足していく（上がり禁止カードだけが残る選び方を避けるため）
  const picks = [];
  let hand = me.hand.slice();
  for (let k = 0; k < count; k++) {
    const base = evalHand(hand, view, game.revolution, {});
    let best = null;
    let bestScore = -Infinity;
    for (const r of ALL_NORMAL_RANKS) {
      if (picks.includes(r)) continue;
      const rest = hand.filter((c) => c.joker || c.rank !== r);
      const myGain = rest.length === hand.length ? 0 : base - evalHand(rest, view, game.revolution, {});
      const sc = myGain + oppEffect(r);
      if (sc > bestScore) {
        bestScore = sc;
        best = r;
      }
    }
    picks.push(best);
    hand = hand.filter((c) => c.joker || c.rank !== best);
  }
  return picks;
}

function rankByOpponentLoss(view, revolution) {
  return ALL_NORMAL_RANKS.slice().sort((a, b) => (view.uRank[b] * rv(b, revolution)) - (view.uRank[a] * rv(a, revolution)));
}

function chooseSevenGive(game, playerId, fast) {
  const pa = game.pendingAction;
  const me = game.getPlayer(playerId);
  const view = viewFor(game, playerId, fast);
  const count = pa.count;
  const cards = count >= me.hand.length ? me.hand.slice() : pickCardsToShed(me.hand, count, view, game.revolution);
  // 上がりに近い相手ほど渡して足止めする（同じなら席が近い順）
  const opps = game.players.filter((p) => p.id !== playerId && p.status === 'active');
  opps.sort((a, b) => a.hand.length - b.hand.length);
  const allocation = [];
  const given = new Map();
  for (const c of cards) {
    // 一番枚数が少ない相手へ。ただし1人に偏りすぎないよう、渡した後の枚数で比べる
    let target = opps[0];
    let bestCount = Infinity;
    for (const p of opps) {
      const n = p.hand.length + (given.get(p.id) || 0);
      if (n < bestCount) {
        bestCount = n;
        target = p;
      }
    }
    given.set(target.id, (given.get(target.id) || 0) + 1);
    allocation.push({ cardId: c.id, toPlayerId: target.id });
  }
  return allocation;
}

function chooseTenDiscard(game, playerId, fast) {
  const pa = game.pendingAction;
  const me = game.getPlayer(playerId);
  const view = viewFor(game, playerId, fast);
  if (pa.count >= me.hand.length) return me.hand.map((c) => c.id);
  return pickCardsToShed(me.hand, pa.count, view, game.revolution).map((c) => c.id);
}

function chooseClassExchange(game, playerId, fast) {
  const pa = game.pendingAction;
  const me = game.getPlayer(playerId);
  const view = viewFor(game, playerId, fast);
  return pickCardsToShed(me.hand, pa.count, view, game.revolution).map((c) => c.id);
}

module.exports = {
  chooseMove,
  chooseQBomber,
  chooseSevenGive,
  chooseTenDiscard,
  chooseClassExchange,
  // テスト・調整用
  _internal: { legalPlays, evalHand, buildView, bestMelds, rankMoves, PARAMS, SEARCH },
};

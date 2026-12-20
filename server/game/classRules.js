'use strict';

// 階級制（連続対戦オプション）まわりの純粋関数群。
// ゲーム状態は一切参照せず、「前回の順位配列」から「今回の階級」「カード交換プラン」を計算するだけ。

const CLASS_LABEL = {
  daifugo: '大富豪',
  fugo: '富豪',
  heimin: '平民',
  hinmin: '貧民',
  daihinmin: '大貧民',
};

// orderedIds: 前回の順位が良い順（1位, 2位, ...）に並んだプレイヤーID配列
// 人数に応じて富豪/貧民は4人以上のときのみ出現する（3人以下は 大富豪/平民/大貧民 のみ）。
function assignClasses(orderedIds) {
  const n = orderedIds.length;
  const map = new Map();
  orderedIds.forEach((id, idx) => {
    const rank = idx + 1;
    let cls;
    if (rank === 1) cls = 'daifugo';
    else if (rank === n) cls = 'daihinmin';
    else if (n >= 4 && rank === 2) cls = 'fugo';
    else if (n >= 4 && rank === n - 1) cls = 'hinmin';
    else cls = 'heimin';
    map.set(id, cls);
  });
  return map;
}

// 前回の順位と今回の参加者から、今回の階級を決める。
// lastOrderedIds: 前回の順位が良い順のプレイヤーID。rosterIds: 今回の参加者ID（席順）。
// - 前回から続けて参加する人だけで順位を詰め直す（大富豪が抜けたら富豪が大富豪になる、など）
// - 前回いなかった人（途中から入った人・新しく入った人）は平民
// - 階級の数は今回の人数で決まる（富豪・貧民は4人以上のときだけ）。続けて参加する人が足りない分は平民
function assignClassesForRoster(lastOrderedIds, rosterIds) {
  const roster = new Set(rosterIds);
  const cont = lastOrderedIds.filter((id) => roster.has(id));
  const n = rosterIds.length;
  const c = cont.length;
  const map = new Map();
  for (const id of rosterIds) map.set(id, 'heimin');
  if (c >= 2) {
    map.set(cont[0], 'daifugo');
    map.set(cont[c - 1], 'daihinmin');
  }
  if (n >= 4 && c >= 4) {
    map.set(cont[1], 'fugo');
    map.set(cont[c - 2], 'hinmin');
  }
  return map;
}

// classAssignments: assignClasses() / assignClassesForRoster() の戻り値。
// 戻り値: [{ giverId, receiverId, tributeCount, returnCount }]
//   giverId が receiverId へ tributeCount 枚を献上し、receiver は returnCount 枚を選んで返す。
function buildExchangePlan(classAssignments) {
  const byClass = {};
  for (const [id, cls] of classAssignments) byClass[cls] = id;

  const plan = [];
  if (byClass.daifugo && byClass.daihinmin) {
    plan.push({ giverId: byClass.daihinmin, receiverId: byClass.daifugo, tributeCount: 2, returnCount: 2 });
  }
  if (byClass.fugo && byClass.hinmin) {
    plan.push({ giverId: byClass.hinmin, receiverId: byClass.fugo, tributeCount: 1, returnCount: 1 });
  }
  return plan;
}

module.exports = { CLASS_LABEL, assignClasses, assignClassesForRoster, buildExchangePlan };

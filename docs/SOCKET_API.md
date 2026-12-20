# Socket.IO 通信仕様

クライアント⇔サーバー間はすべて Socket.IO のイベントで通信する（REST APIは存在しない）。実装は [`server/index.js`](../server/index.js) と [`public/main.js`](../public/main.js)。

サーバーは各接続の `socket.data.roomCode` / `socket.data.playerId` に現在の所属ルームとプレイヤーIDを紐づけており、`room:join` / `room:rejoin` のいずれかを送るまでは他のイベントは実質何もしない（ルーム・プレイヤーが特定できないため）。

## クライアント → サーバー

### ロビー系

| イベント | ペイロード | 説明 |
|---|---|---|
| `room:join` | `{ name: string, avatar?: Avatar \| null }` | ルームに入る。ルームは1つだけ（コード `MAIN`）なのでIDは不要（送られても無視する）。最初に入った人がオーナー。対戦中に入った人はその対戦を観戦し、次の対戦から加わる（`LobbyState.players[].waiting`）。人が8人いるときは満員で `error` |
| `room:create` | `room:join` と同じ | 古い画面からの接続用に残している別名。新しくルームは作らず、`room:join` と同じく1つのルームに入る |
| `room:rejoin` | `{ roomCode: string, playerId: string }` | 切断・リロード後の復帰。`localStorage` に保存したセッションから自動送信される |
| `room:start` | なし | ゲーム開始（オーナーのみ、2人以上必要）。結果画面からの「もう一度プレイ」もこのイベントを再送する |
| `room:leave` | なし | ルーム退出。対戦中なら `voluntaryLeave` 扱いで即座に最下位確定 |
| `player:avatar` | `{ avatar: Avatar \| null }` | 自分のアイコン（プリセット写真＋パン・ズーム）を変更する。ロビー・対戦中いつでも送信可能。サーバーは値を正規化して `room:state` を再送するのみで、ゲームロジックには一切関与しない |
| `room:options` | `{ classRule?: boolean, miyakoOchi?: boolean }` | 連続対戦オプション（階級制・都落ち）のオン/オフ。オーナーのみ・非対戦中のみ有効（`error`で拒否）。`classRule` をオフにすると `miyakoOchi` も自動でオフになる |
| `room:addBot` | なし | コンピューター（CPU）の席を1つ追加する。オーナーのみ・非対戦中のみ・8人未満のときのみ有効（`error`で拒否）。名前は `CPU1`, `CPU2`… |
| `room:removeBot` | `{ playerId: string }` | コンピューターの席を外す。オーナーのみ・非対戦中のみ有効 |

### ゲーム系

| イベント | ペイロード | 説明 |
|---|---|---|
| `game:play` | `{ cardIds: string[], stairsChoice?: { extendDown: number } }` | カードを出す。`stairsChoice` は階段でジョーカーの延長方向が一意に決まらない場合のみ、`game:needsChoice` を受けて再送する |
| `game:pass` | なし | パス（場が空のときは不可） |
| `game:qbomber` | `{ numbers: number[] }` | Qボンバーで捨てさせる数字を指定（ランク数値、下表参照） |
| `game:sevenGive` | `{ allocation: { cardId: string, toPlayerId: string }[] }` | 7わたしで渡すカードと相手の組み合わせ |
| `game:tenDiscard` | `{ cardIds: string[] }` | 10捨てで自分の手札から捨てるカード |
| `game:classExchange` | `{ cardIds: string[] }` | 階級制のカード交換で、大富豪/富豪が大貧民/貧民へ返す（下賜する）カード |
| `game:confirm` | なし | 自分宛ての確認（`myConfirm`）にOKする。7わたしで渡された人・Qボンバーで捨てた人・カード交換で献上する人／返された人が送る |
| `game:forfeit` | なし | ゲーム棄権（対戦中に即座に最下位確定。ルームからは退出しない） |

`game:play` / `game:pass` / `game:qbomber` / `game:sevenGive` / `game:tenDiscard` / `game:classExchange` はいずれも失敗時に `error` イベントで理由を返す（同期的な戻り値はない）。`game:play` のみ、階段のジョーカー割り当てが曖昧な場合は `error` の代わりに `game:needsChoice` を返す。

## サーバー → クライアント

| イベント | ペイロード | 説明 |
|---|---|---|
| `joined` | `{ playerId, roomCode, name }` | `room:join` / `room:rejoin` 成功時に本人だけに送られる |
| `session:expired` | なし | `room:rejoin` で前の席が見つからなかった（サーバーの再起動など）。画面はセッションを消してホームに戻る |
| `room:state` | `LobbyState`（下記） | ルーム内の全員に送信。参加/退出/ゲーム開始/終了のたびに再送 |
| `game:state` | `PublicGameState`（下記） | ゲーム中の全プレイヤーに**個別**送信（`myHand` が本人のものだけになるため） |
| `game:needsChoice` | `{ choiceType: 'stairsJokerExtend', suit, options, cardIds }` | 階段のジョーカー役割を選ばせるモーダル表示用 |
| `error` | `{ message: string }` | 直前の操作が拒否された理由（トースト表示のみ、システムエラーではない） |

## データ形状

### Card

```ts
{ id: string, suit: 'S'|'H'|'D'|'C'|null, rank: number, joker: boolean }
```

- `rank` は3〜15の数値（3=3, …, 11=J, 12=Q, 13=K, 14=A, 15=2）。ジョーカーは `rank: 16` で `suit: null`。
- `id` はジョーカー以外 `${suit}${rank}`（例: `S15` = ♠2）、ジョーカーは `JOKER1` / `JOKER2`。

### LobbyState（`room:state`）

```ts
{
  roomCode: string,
  ownerId: string | null,
  started: boolean,   // ゲーム中か
  gameOver: boolean,  // ゲームが終了し結果画面を出すべきか
  players: { id, name, connected, isOwner, avatar: Avatar | null, isBot: boolean, waiting: boolean }[], // isBot: コンピューターの席。waiting: 対戦中に入って次の対戦を待っている人
  minPlayers: 2,
  maxPlayers: 8,
  classRule: boolean,   // 階級制オプションのオン/オフ
  miyakoOchi: boolean,  // 都落ちオプションのオン/オフ（classRuleがfalseなら常にfalse）
}
```

### Avatar

```ts
{ image: string }  // 'data:image/jpeg;base64,...'（jpeg / png / webp）
```

- 各プレイヤーが端末の写真を選び、アイコン設定画面のドラッグ・ズームで決めた円形の範囲を、クライアント側で160px四方に切り抜いてJPEG圧縮した data URL。コードやサーバーに写真のURLは持たない。
- クライアントは `localStorage`（`daifugo_avatar`）に保存し、`room:create` / `room:join` / `player:avatar` のたびに送る。サーバーはルームのメモリに置くだけでディスクには書かない（Renderの無料プランで再起動・スリープしても、次の参加時に端末から再送される）。
- サーバー（`server/roomManager.js` の `normalizeAvatar`）は、`data:image/(jpeg|png|webp);base64,` で始まること、base64以外の文字を含まないこと、長さが90,000文字以内であることだけを確かめ、それ以外は `null` に正規化する。旧形式（`avatarId` によるプリセット写真）も `null` になる。
- `avatar` が `null` のプレイヤーは、`public/main.js` 側で名前の頭文字による従来のイニシャルバッジにフォールバックする（ゲームロジックとは無関係の表示専用データなので `Game.js`/`game:state` は関知しない。同一プレイヤーの `avatar` は `game:state` ではなく `room:state`（`players[].avatar`）経由で全員に伝わり、`public/main.js` がプレイヤーIDをキーに `game:state` の描画へマージする）。

### PublicGameState（`game:state`、`Game.getPublicState(viewerId)`）

```ts
{
  players: {
    id, name, handCount, status,      // 'active'|'finished'|'foul'|'left'|'miyakoOchi'（都落ち）
    rank: number | null, connected, autoMode, isBot, isCurrentTurn, // isBot: コンピューターの席。autoMode: 切断して自動プレイ中の人
    class: 'daifugo'|'fugo'|'heimin'|'hinmin'|'daihinmin' | null, // 階級制が有効なゲームでのみ設定。このゲーム開始時点の階級で、ゲーム中は変化しない
  }[],
  field: { cards: Card[], kind: 'single'|'multi'|'stairs'|null, ownerId },
  revolution: boolean,
  jbackActive: boolean,
  reversed: boolean,              // revolution XOR jbackActive（表示用の実効反転フラグ）
  shibari: string[] | null,       // マーク縛りで必須のスート配列（例: ['S','H']）
  currentPlayerId: string,
  turnDeadline: number | null,    // Date.now() 基準のUnixミリ秒
  pendingAction: PendingAction | null,
  confirm: { waitingFor: string[], deadline: number } | null, // 確認待ち（誰のOKを待っているか）。全員に見える
  myConfirm: ConfirmNotice | null, // 自分宛ての確認の中身（本人だけ）
  exchangeReceived: Card[] | null, // カード交換で返すカードを選んでいる本人にだけ、献上で受け取ったカード
  myHand: Card[],                 // 自分の手札のみ。他人の手札は handCount しか見えない
  log: { message: string, at: number }[],  // 直近30件。7わたし・カード交換のログは当事者以外には「◯枚」表記に差し替えられる（件数は全員同じ）
  effects: Effect[],              // 直近24件の演出イベント（特殊効果と、パス・受け渡し・捨て札などの行動。「誰が何をしたか」の表示用）
  ended: boolean,
  finalRanking: { id, name, rank, status }[] | null,  // ended時のみ
  loserReveal: { playerId, name, cards: Card[] } | null,  // ended時、最下位が残していた手札（全員に公開）。手札0枚で終局した場合はnull
}
```

### Effect

```ts
{
  seq: number,        // ゲーム内で単調増加する通し番号。クライアントは前回見た seq より大きいものだけ演出する
  type: 'revolution'|'revolutionReturn'|'eightCut'|'jback'|'shibari'|'qbomber'
      | 'sevenGive'|'tenDiscard'|'spade3'|'agari'|'foul'|'miyakoOchi'
      // 以下は席と場の上の小さな演出（カットインは出さない）
      | 'pass'|'flow'|'give'|'exchange'|'discard'|'bomb'|'timeout'|'leave',
  playerId: string,   // 効果を起こしたプレイヤー（flow は次に出す人）
  at: number,         // Date.now()
  // type ごとの補足（あるものだけ）
  stairs?: boolean,   // revolution / revolutionReturn: 階段での革命か
  active?: boolean,   // jback: Jバックが始まったか（false は終了）
  suits?: string[],   // shibari: 縛られたスート
  count?: number,     // qbomber: 指定した数字の数 / sevenGive・tenDiscard: 枚数
  rank?: number,      // agari / foul / leave / miyakoOchi: 順位
  toPlayerId?: string, // give / exchange: 受け取った人
  kind?: 'tribute'|'return', // exchange: 献上か返却か
  cards?: Card[],     // give / exchange: 当事者2人にだけ入る。discard（10捨て）: 全員に入る
  reason?: 'ten'|'qbomber', // discard: 10捨てか、Qボンバーで捨てさせられたか
  numbers?: number[], // bomb: Qボンバーで指定した数字
  what?: 'pass'|'play'|'qbomber'|'sevenGive'|'tenDiscard'|'classExchange', // timeout: 時間切れで自動で行われたこと
}
```

- 表示専用のデータで、ルール判定には使わない。`Game#_pushEffect(type, playerId, detail, { visibleTo, publicDetail })` が各効果の確定時に積み、最大60件を保持して `getPublicState` で直近24件を返す。`visibleTo` に含まれない人には `detail` の代わりに `publicDetail` を返す（7わたし・カード交換で渡したカードの中身は当事者2人だけに見せ、他の人には枚数だけを見せる）。
- クライアント（`public/fx.js`）は読み込み直後の最初の状態では演出を再生せず seq だけ覚える（リロード時に過去の演出がまとめて流れないようにするため）。新しいゲームで seq が小さくなったらリセットする。

### PendingAction

```ts
// Qボンバー
{ type: 'qbomber', by: string, count: number, deadline: number, options: number[] }
// 7わたし
{ type: 'sevenGive', by: string, count: number, deadline: number }
// 10捨て
{ type: 'tenDiscard', by: string, count: number, deadline: number }
// カード交換（階級制）: by（大富豪/富豪）が targetId（大貧民/貧民）へ返すカードを count 枚選ぶ
{ type: 'classExchange', by: string, targetId: string, count: number, deadline: number }
```

`pendingAction` がセットされている間、`playCards` / `pass` は常に拒否される（特殊効果の解決が最優先）。

### ConfirmNotice（`myConfirm`）

```ts
// 7わたしで渡された（渡された人）
{ kind: 'sevenReceive', fromPlayerId: string, cards: Card[] }
// Qボンバーで捨てた（ボンバーを出した本人以外で、手札を捨てた人）。finished: 捨てて手札が0枚になり上がった
{ kind: 'qbomber', fromPlayerId: string, numbers: number[], cards: Card[], finished: boolean }
// カード交換で献上する（貧民・大貧民）。OKしてから実際に渡る
{ kind: 'tributeGive', toPlayerId: string, myClass: string, toClass: string, cards: Card[] }
// カード交換で返された（貧民・大貧民）。OKのあと対戦が始まる
{ kind: 'returnReceive', fromPlayerId: string, fromClass: string, cards: Card[] }
```

`confirm` がある間も `playCards` / `pass` は拒否される。全員がOK（`game:confirm`）するか、30秒たつと次へ進む。コンピューター・自動プレイ中・切断中の人は少し待って自動でOKする。

## 典型的なやり取りの例

**カードを出す（通常）**
```
client → game:play { cardIds: ["S15", "H15"] }
server → game:state（全員へ、個別に myHand を差し替えて）
```

**階段でジョーカーの延長方向が曖昧な場合**
```
client → game:play { cardIds: ["S10","S11","JOKER1"] }
server → game:needsChoice { choiceType: 'stairsJokerExtend', suit: 'S', options: [...], cardIds: [...] }
client → game:play { cardIds: ["S10","S11","JOKER1"], stairsChoice: { extendDown: 1 } }
server → game:state
```

**Qボンバー発動**
```
client → game:play { cardIds: ["S12"] }          // Qを1枚出す
server → game:state（pendingAction: { type:'qbomber', count:1, by: 自分 }）
client → game:qbomber { numbers: [15] }           // 2を指定
server → game:state（pendingAction が null に戻り、全員の該当ランクが手札から消える）
```

**階級制でのカード交換（「もう一度プレイ」直後）**
```
client(オーナー) → room:start
server → game:state（confirm: 大貧民・貧民。本人には myConfirm: { kind:'tributeGive', cards: 渡すカード }）
client(大貧民・貧民) → game:confirm               // 「渡す」を押す。全員押すと献上される
server → game:state（pendingAction: { type:'classExchange', by: 大富豪, targetId: 大貧民, count:2 }、大富豪には exchangeReceived）
client(大富豪) → game:classExchange { cardIds: ["S3","H3"] }
server → game:state（富豪⇔貧民の交換があれば続けて pendingAction がセットされる）
server → game:state（confirm: 返された大貧民・貧民。本人には myConfirm: { kind:'returnReceive' }）
client(大貧民・貧民) → game:confirm               // 全員OKすると、♠3を持っている人の番で対戦が始まる
```

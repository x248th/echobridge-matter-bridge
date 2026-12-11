// subscriptions: 起動のあとの「前の購読の張り直し」を新しい順に試す（案2）＋ 購読の maxInterval を60秒にする（案1）。
//
// ★なぜ（⑦機 2026-12-10〜11 に再現）: matter.js 0.17.6 は、前の実行で有効になった購読を古い順に保存し
// （SubscriptionsServer.js:138 の push）、起動のあとに保存の順で張り直す。相手（ハブ）が1件目を
// InvalidSubscription で断ると、同じ相手の残りは試さない（:228-230 の break）。ネットワークが途切れると、
// こちらは相手を見失ってセッションを閉じるが、購読は「相手が取り消した」印なしで閉じるので保存に残り
// （:140-148 は印のあるときだけ消す）、ハブは新しく購読し直す。するとその後の最初の再起動で、
// 保存は [古い番号, 生きている番号] になり、古い番号が断られて break → 生きている購読を試さない →
// ハブが自分で購読し直すまで（maxInterval＝約3分）ホームアプリへ状態の知らせが届かない。
// 新しい順に試せば、生きている購読が先に張り直される（古い番号はそのあと断られて break で止まる）。
//
// ★maxInterval: 既定は3分＋揺らぎ10秒（ServerSubscription.js:92・:94・:242-259）。ハブは知らせが
// maxInterval 来ないと購読し直すので、張り直せない場面（ハブの側で全部が無効・起動時にハブへつながらない）や
// 動作中の途切れのあと、知らせが戻るまでの時間はこれで決まる。60秒にすると約1分＋揺らぎになる。
// 生存の知らせは maxInterval の0.8倍（1分未満のとき・:212-214）＝約48〜56秒ごと。
// ★張り直した購読は保存した maxInterval をそのまま使う（InteractionServer.js:654）。60秒が効くのは、
// ハブが新しく購読したときから。
//
// ★matter.js を上げるときに見直す場所: SubscriptionsServer.js:155-243（張り直しの手順と break・
// internal.formerSubscriptions の名前）、ServerSubscription.js:92-104（既定と設定の口）・:242-259
// （maxInterval の式）、InteractionServer.js:616-683（張り直しの送り方）。tests/subscriptions.test.js が
// 名前と break の形を見張る（変われば落ちる）。
import { Seconds, ServerNode, SubscriptionsServer } from "@matter/main";

export const SUBSCRIPTION_MAX_INTERVAL = Seconds(60);

/** 保存の写し（古い順）を新しい順に並べた新しい配列を返す。入力は変えない。 */
export function newestFirst(subscriptions) {
  return [...subscriptions].reverse();
}

export class NewestFirstSubscriptionsServer extends SubscriptionsServer {
  // ★基底の状態の型（subscriptions に保存の印 quality N）を明示して引き継ぐ。無いと、基底がまだ型を作っていない
  // とき（本番の順）に matter.js が型を引き継がず、購読が保存に一度も書かれない（v1.2.3 の後退・⑦機 2026-12-11。
  // Behavior.js:251-253 は自分の schema を持つときだけそれを使い、ClassSemantics.js:65-83 は基底の型が
  // まだ無ければ引き継がない）。tests/subscriptions_persist.test.js が見張る。
  static schema = SubscriptionsServer.schema;

  async reestablishFormerSubscriptions() {
    this.internal.formerSubscriptions = newestFirst(this.internal.formerSubscriptions);
    return super.reestablishFormerSubscriptions();
  }
}

// root の subscriptions を差し替えた型（同じ id "subscriptions" なので置き換わる）。
export const BridgeRootEndpoint = ServerNode.RootEndpoint.with(NewestFirstSubscriptionsServer);

/** ServerNode.create に渡す network の設定。 */
export function networkOptions(port) {
  return { port, subscriptionOptions: { maxInterval: SUBSCRIPTION_MAX_INTERVAL } };
}

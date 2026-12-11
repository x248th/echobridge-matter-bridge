// upstream: 本体の API（:8099）とつながっているか（status.json の upstream_ok）を決める（v1.2.5・1）。
//
// 契約（~/app/API_CONTRACT.md）:
//   §6-3 upstream_ok: ★意味は「本体の API（:8099）とつながっているか」で、WTY に届くかではない。確かめ方は
//     アドオンに任せる。HTTP なら GET /health が軽く、定期的に叩いてよい。**一度の失敗で false にしないこと**。
//   §3 GET /health: 件数を数えるだけ・WTY に問い合わせず錠も取らない・記録にも残らない。目安は60秒に1回。
//     200 は本体の API のプロセスが応答したことだけを示す。更新・再起動などの間は数秒〜数分拒否されうる。
//
// ★v1.2.4 までは全同期（/api/states）の成否で決めていた。/api/states は機器（WTY）へ問い合わせるので、
//   WTY だけが止まっても1回の失敗で false になっていた（⑦機 第6便 L-1）。全同期の失敗はもう使わない
//   （sync.js はログに1行残すだけ）。
//
// ■ 決め方（2026-12-11・人間の決定＝ir-bridge v0.4.0 と同じ数字）
//   - 60秒ごとに GET /health（3秒で切る・client.js）。2回続けて失敗したら false、1回成功したら true。
//     本体の API が止まってから false になるまでは約60〜126秒（接続がすぐ拒否されるなら約60〜120秒。
//     確かめは前の確かめが終わってから60秒あと・時間切れなら1回3秒）。1分未満の停止は2回の確かめに
//     またがれないので false にならない。本体の管理画面は30秒ごとに取り直すので、表示はさらに最大30秒遅れる。
//   - 失敗の種類（拒否・時間切れ・200 以外）は分けない。
//   - 起動時は true（index.js: getLights/getScenes が成功してからここへ来る）。最初の確かめは60秒後。
//   - lastOkAt（status.json の upstream_last_ok_at）は「最後に /health が成功した時刻」。成功のたびに
//     メモリ上で進むが、status.json を書かせる（onChange）のは真偽が変わったときだけ（SD の消耗・DEV_LOG M11）。
//   - ログ: false になったとき WARN を1行（永続ログ）、true に戻ったとき1行。1回だけの失敗は書かない。
import { ts } from "./logtime.js";

export const HEALTH_INTERVAL_MS = 60_000;
export const FAIL_THRESHOLD = 2;

const log = (...a) => console.log(`[${ts()}]`, ...a);
const warn = (...a) => console.warn(`[${ts()}]`, ...a);

export class UpstreamMonitor {
  /**
   * @param client     EchoBridgeClient（health({signal}) だけを使う）
   * @param upstream   共有ホルダ { ok, lastOkAt }（index.js が status.js と共有する）
   * @param onChange   真偽が変わったときだけ呼ぶ（status.json の書き直し）
   */
  constructor(client, { upstream, onChange = null, intervalMs = HEALTH_INTERVAL_MS } = {}) {
    this._client = client;
    this._upstream = upstream;
    this._onChange = onChange;
    this._intervalMs = intervalMs;
    this._fails = 0;
    this._stopped = false;
    this._abort = null;
    this._loop = null;
  }

  start() {
    this._abort = new AbortController();
    this._loop = this._run();
  }

  async stop() {
    this._stopped = true;
    this._abort?.abort();
    try {
      await this._loop;
    } catch {
      /* noop */
    }
  }

  async _run() {
    while (!this._stopped) {
      await this._sleep(this._intervalMs);
      if (this._stopped) return;
      const ok = await this._client.health({ signal: this._abort.signal });
      if (this._stopped) return;
      this.record(ok);
    }
  }

  /** 1回の確かめの結果を入れる。 */
  record(ok) {
    const before = this._upstream.ok;
    if (ok) {
      this._fails = 0;
      this._upstream.lastOkAt = new Date().toISOString();
      this._upstream.ok = true;
    } else {
      this._fails++;
      if (this._fails >= FAIL_THRESHOLD) this._upstream.ok = false;
    }
    const after = this._upstream.ok;
    if (after === before) return;
    if (after === false) {
      warn(
        `WARN [upstream] 本体の API（:8099）に接続できない（GET /health が ${this._fails}回続けて失敗）— 最終接続 ${this._upstream.lastOkAt ?? "無し"}`,
      );
    } else {
      log("[upstream] 本体の API（:8099）に接続できるようになった（GET /health が成功）");
    }
    try {
      this._onChange?.();
    } catch {
      /* status 更新の失敗で確かめを止めない */
    }
  }

  // 待ち終えたら abort リスナーを外す（sync.js の _sleep と同じ・M15・G1）。
  _sleep(ms) {
    return new Promise((resolve) => {
      const signal = this._abort?.signal;
      let timer;
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

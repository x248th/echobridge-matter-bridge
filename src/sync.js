// sync: 本体 /api/events(SSE) を購読し外部操作の状態変化をMatterタイルへ反映する。
// 契約（移植元 hap-bridge/hap_bridge/sync.py）: SSE購読 → 切断時 指数バックオフ再接続 →
// つながるたびに全同期 → 5分保険。切断中の取りこぼしは、つながったときの全同期で回収。
// ★v1.2.5: 全同期を出す係を1つにし、SSE のループの外で動かす（理由は下の「全同期の係」）。
//   SSE は全同期の成否を待たずにつなぎ、つながったら全同期を頼む。本体の API につながっているか
//   （upstream_ok）は、ここでは決めない（upstream.js が GET /health で決める）。
import { performance } from "node:perf_hooks";

import { ClientError } from "./client.js";
import { ts } from "./logtime.js";

// SSE が切れたときのつなぎ直しの待ち（1秒から倍々・30秒まで）。v1.2.4 から変えていない。
export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
const FULL_SYNC_INTERVAL_MS = 300_000; // 5分保険
// 全同期の係（v1.2.5）。どの理由で頼まれても、前の試みが終わってから最短30秒は空ける
// （v1.2.4 の最悪＝失敗の間 keepalive ごと＝30秒ごと、より多くは投げない）。
export const MIN_GAP_MS = 30_000;
// 失敗が続く間の次の試みまでの間: 30秒→1分→2分→4分→5分（5分＝保険の間隔で頭打ち）。
export const RETRY_START_MS = 30_000;
// 照明が「到達できない」から戻ったとき、全同期を頼むまで待つ時間（同じころに戻る灯を1回にまとめる）。
export const RECOVERY_DELAY_MS = 2_000;
// 保険の間隔は単調時計で測る（M-5）。壁時計だと、時計が戻った分だけ保険の全同期が止まる。
const monotonicNow = () => performance.now();

const log = (...a) => console.log(`[${ts()}]`, ...a);
// WARN相当は stderr へ（systemd の StandardError=append:data/error_addon.log に載る）。
// ★時刻と WARN を付ける（M15・C2）。以前はここだけ素の console.warn で、永続ログに
//   時刻の無い行が残っていた（M14 で実測）。
const warn = (...a) => console.warn(`[${ts()}]`, ...a);

/** n 回続けて失敗したあと、次の試みまでの間（n>=1）。 */
export function retryDelayMs(n, { startMs = RETRY_START_MS, maxMs = FULL_SYNC_INTERVAL_MS } = {}) {
  return Math.min(startMs * 2 ** (n - 1), maxMs);
}

export class StateSync {
  constructor(
    client,
    lightsByInstance,
    {
      fullSyncIntervalMs = FULL_SYNC_INTERVAL_MS,
      minGapMs = MIN_GAP_MS,
      retryStartMs = RETRY_START_MS,
      recoveryDelayMs = RECOVERY_DELAY_MS,
      backoffStartMs = BACKOFF_START_MS,
      now = monotonicNow,
    } = {},
  ) {
    this._client = client;
    this._lights = lightsByInstance;
    this._fullSyncIntervalMs = fullSyncIntervalMs;
    this._minGapMs = minGapMs;
    this._retryStartMs = retryStartMs;
    this._recoveryDelayMs = recoveryDelayMs;
    this._backoffStartMs = backoffStartMs;
    this._stopped = false;
    this._abort = null;
    this._now = now;
    this._loop = null;
    this._syncLoop = null;
    // 既に警告した未知instance（M11・S2-1候補②-1）。同一instanceの2回目以降は黙る。
    this._unknownReported = new Set();
    // --- 全同期の係の状態（v1.2.5）---
    // 保険の起点。最初の全同期は SSE がつながったときに頼む（_run）ので、ここでは「いま」から数える
    // （SSE がつながらないままでも、5分後には保険が走る）。
    this._lastFullSync = this._now(); // 最後に成功した時刻（単調時計）
    this._lastAttemptEnd = -Infinity; // 最後の試みが終わった時刻（成否を問わない）
    this._failStreak = 0; // 続けて失敗した回数
    this._requestDue = null; // 頼まれた時刻のうち最も早いもの（null＝頼まれていない）
    this._requestReason = null;
    this._inFlight = false;
    this._wake = null; // 係の待ちを起こす（頼まれたとき）
    // --- 古い値で上書きしない見張り（v1.2.5・5）---
    this._eventSeq = 0; // SSE の知らせを受けるたびに進める通し番号
    this._lastEventSeq = new Map(); // instance → 最後に知らせを受けた番号
  }

  start() {
    this._abort = new AbortController();
    this._loop = this._run();
    this._syncLoop = this._runSyncLoop();
  }

  async stop() {
    this._stopped = true;
    this._abort?.abort(); // SSE と、待ち中の /api/states（client.js の signal）を打ち切る
    this._wake?.();
    for (const p of [this._loop, this._syncLoop]) {
      try {
        await p;
      } catch {
        /* noop */
      }
    }
  }

  // ---- SSE ----
  async _run() {
    let backoff = this._backoffStartMs;
    while (!this._stopped) {
      try {
        // ★全同期の成否を待たずにつなぐ（v1.2.5・2）。v1.2.4 までは先に全同期を通していたため、WTY が
        //   止まっている間に SSE が切れる（本体の再起動など）と、全同期が10秒で失敗し続けて SSE にも
        //   つながらなかった。取りこぼした分は、つながったときに頼む全同期で拾う（§3 の契約どおり）。
        let connected = false;
        for await (const event of this._client.streamEvents({ signal: this._abort.signal })) {
          if (this._stopped) return;
          if (!connected) {
            connected = true;
            backoff = this._backoffStartMs; // 接続成功＝バックオフリセット
            log("[sync] SSE購読開始");
            this.requestFullSync("SSE接続"); // 最初の1行（: connected）で頼む＝初回もつなぎ直しも
          }
          if (event === null) continue; // connected/keepalive
          // 全同期が失敗している最中に照明の知らせが届いた＝機器への道が戻った印。待ちを切り上げて試す。
          if (this._failStreak > 0) this.requestFullSync("失敗中に照明の知らせ");
          await this._applyEvent(event);
        }
        // ストリーム正常終了（本体close）→ 下でバックオフ後に再接続
      } catch (e) {
        if (this._stopped) return;
        const msg = e instanceof ClientError ? e.message : `想定外: ${e?.message ?? e}`;
        // ★予定（「N秒後に再接続」）は書かない（M15・J2）。止められれば再接続は起きない。
        // 起きた事だけを書き、待ち終えたことは下で別の行にする（CLAUDE.md §10）。
        log(`[sync] SSE切断/エラー: ${msg}`);
      }
      if (this._stopped) return;
      await this._sleep(backoff);
      if (this._stopped) return;
      log(`[sync] 切断後の待機 ${Math.round(backoff / 1000)}秒が明けた`);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }

  async _applyEvent(event) {
    const light = this._lights.get(event.instance);
    if (!light) {
      // ★instanceごとに初回1回だけ警告する（M11・S2-1候補②-1）。
      // エンドポイント構成は起動時に1回だけ構築され以後更新されないため、本体側で灯が
      // 増設されるとその灯がイベントを出すたびに永続ログ(error_addon.log)へ無制限に
      // 積もっていた（S2-1が特定した唯一の非有界経路）。初回のみに絞れば痕跡を残したまま
      // 累積が止まる。Setは再起動でクリアされる＝再発時は再度1行出る。
      // ★文言は事実だけにする（M15・J1）。以前は「反映には再起動が必要」と対処まで書いて
      //   いたが、本体の一覧に無い instance なら再起動しても現れない（M14 で実測: 永続ログに
      //   残る instance 11/12 は、いまの /api/lights に無い）。灯の増減への追従は、本体が
      //   「設定の再取得」の成功後に稼働中のアドオンを再起動することで担保される。
      if (!this._unknownReported.has(event.instance)) {
        this._unknownReported.add(event.instance);
        warn(
          `WARN [sync] 本体の一覧に無い instance のイベントを捨てた（この instance の警告は初回のみ）: ${JSON.stringify(event)}`,
        );
      }
      return;
    }
    // 部分更新は undefined 透過（含まれない=無変更）。
    // 通し番号は受けた時点で進める（applyState の順番待ちより前）。全同期は、自分の番が来たときに
    // この番号を見て、全同期を始めたあとに知らせが来た照明を飛ばす（_fullSync）。
    const seq = ++this._eventSeq;
    this._lastEventSeq.set(event.instance, seq);
    const result = await light.applyState({ is_on: event.is_on, brightness: event.brightness });
    if (result?.recovered) {
      // ★到達できないから戻った（v1.2.5・3）。明るさだけの知らせなら点灯は消灯のまま残るので、
      //   本体の値を取り直す。同じころに戻る灯を1回にまとめるため少し待つ。
      log(`[sync] light ${event.instance} が到達できない状態から戻った`);
      this.requestFullSync("照明が到達できない状態から戻った", this._recoveryDelayMs);
    }
  }

  // ---- 全同期の係（v1.2.5）----
  // ★なぜ1つにまとめて SSE の外へ出すか:
  //   (5) v1.2.4 までは保険の全同期を SSE のループの中で await していたため、全同期を待つ最大10秒の間、
  //       届いた知らせが処理されなかった。
  //   (D) 失敗すると記録を進めず SSE の行ごと（keepalive＝30秒ごと）に試し直していた。/api/states は
  //       機器へ問い合わせるので、WTY が止まっている間ずっと、打ち切った要求を本体が錠の中で処理し続ける
  //       （⑦機 第6便 L-1・本体の BrokenPipeError）。失敗の間は間を延ばす。
  //   同時に出すのは1本だけ。どの契機でも、前の試みが終わってから最短 MIN_GAP_MS は空ける。
  //   全同期の失敗はログに1行残すだけで、upstream_ok には使わない（upstream.js）。

  /** 全同期を頼む（delayMs 後より前には走らない。最短の間は _requestReadyAt が守る）。 */
  requestFullSync(reason, delayMs = 0) {
    const due = this._now() + delayMs;
    if (this._requestDue === null || due < this._requestDue) {
      this._requestDue = due;
      this._requestReason = reason;
    }
    this._wake?.();
  }

  /** 頼まれた分が走れる時刻（頼まれていなければ null）。前の試みが終わってから最短 MIN_GAP_MS は空ける。 */
  _requestReadyAt() {
    if (this._requestDue === null) return null;
    return Math.max(this._requestDue, this._lastAttemptEnd + this._minGapMs);
  }

  /** 次に全同期を始める時刻（単調時計）。 */
  _nextDue() {
    const regular =
      this._failStreak > 0
        ? this._lastAttemptEnd + retryDelayMs(this._failStreak, { startMs: this._retryStartMs, maxMs: this._fullSyncIntervalMs })
        : this._lastFullSync + this._fullSyncIntervalMs;
    const requested = this._requestReadyAt();
    return requested === null ? regular : Math.min(regular, requested);
  }

  /** いま始める1回の契機（ログ用）。頼まれた分の時刻が来ていればその理由、でなければ定期の分。 */
  _nextReason() {
    const requested = this._requestReadyAt();
    if (requested !== null && requested <= this._now()) return this._requestReason;
    return this._failStreak > 0 ? "失敗のあとの再試行" : "5分保険";
  }

  async _runSyncLoop() {
    while (!this._stopped) {
      const wait = this._nextDue() - this._now();
      if (wait > 0) {
        await this._sleep(Math.min(wait, this._fullSyncIntervalMs), { wakeable: true });
        continue; // 起こされたら測り直す
      }
      await this._attemptFullSync();
    }
  }

  /** 1回試す（係の中からだけ呼ぶ＝同時に1本）。 */
  async _attemptFullSync() {
    const reason = this._nextReason();
    // 始める前に頼まれていた分は、この1回で満たす。走っている間に頼まれた分は残り、終わったあと最短の間を空けて走る。
    this._requestDue = null;
    this._requestReason = null;
    this._inFlight = true;
    try {
      await this._fullSync(reason);
      this._failStreak = 0;
    } catch (e) {
      if (this._stopped) return;
      this._failStreak++;
      const msg = e instanceof ClientError ? e.message : `想定外: ${e?.message ?? e}`;
      // ★次の予定（「N秒後に再試行」）は書かない（CLAUDE.md §10・M15 J2）。起きた事だけ。
      log(`[sync] 全同期に失敗（${this._failStreak}回続けて・契機: ${reason}）: ${msg}`);
    } finally {
      this._inFlight = false;
      this._lastAttemptEnd = this._now();
    }
  }

  async _fullSync(reason = "") {
    const startSeq = this._eventSeq;
    const states = await this._client.getStates({ signal: this._abort?.signal });
    let skipped = 0;
    for (const st of states) {
      const light = this._lights.get(st.instance);
      if (!light) continue;
      const state = st.brightness === -1 ? { is_on: false, brightness: -1 } : { is_on: st.is_on, brightness: st.brightness };
      // ★全同期を始めたあとにこの照明の知らせが来ていれば、全同期の値を入れない（v1.2.5・5）。
      //   知らせは照明の変化ごとに来るので、知らせの値のほうが新しいか同じ。-1 の行も同じく飛ばす
      //   （知らせが来たこと自体が到達できる証拠）。知らせが溢れて落ちた分（§3）は次の全同期で拾う。
      const r = await light.applyState(state, {
        skipIf: () => (this._lastEventSeq.get(st.instance) ?? 0) > startSeq,
      });
      if (r?.skipped) skipped++;
    }
    this._lastFullSync = this._now();
    const notes = [reason && `契機: ${reason}`, skipped && `${skipped}灯は全同期の間に知らせが来たので入れなかった`].filter(Boolean);
    log(`[sync] 全同期実行: ${states.length}灯${notes.length ? `（${notes.join("・")}）` : ""}`);
  }

  // ★待ち終えたら abort リスナーを外す（M15・G1）。
  // { once:true } は「発火したら外れる」だけなので、発火しない限り AbortController に
  // 溜まり続けていた（本体が落ちている間は30秒ごとに1件・実測1件約531B＝1日約1.5MB）。
  // MaxListenersExceededWarning は出ない（Node 22 で実測）ので、ログでは気付けなかった。
  // wakeable: 全同期の係の待ち。requestFullSync（_wake）で起こせる。SSE のバックオフは起こさない。
  _sleep(ms, { wakeable = false } = {}) {
    return new Promise((resolve) => {
      const signal = this._abort?.signal;
      let timer;
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        if (wakeable && this._wake === finish) this._wake = null;
        resolve();
      };
      timer = setTimeout(finish, ms);
      signal?.addEventListener("abort", finish, { once: true });
      if (wakeable) this._wake = finish;
    });
  }
}

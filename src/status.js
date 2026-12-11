// status: 本体WebUIが読む契約ファイル data/status.json と data/qr.svg を書き出す。
// 契約（本体側で確定・本体が読むのはこの2ファイルのみ）:
//   必須 service / display_name / version（いずれか欠ける・versionが"unknown"だとカードが出ない）。
//   任意（汎用描画） paired_clients / pin / pairing_window_open / pairing_stuck（＋本体不読の pairing_stuck_reason）。xhm_uri・bridge_name は本体が読まない＝書かない。
//   ★pin は登録を受け付けるとき（未登録）だけ書く（M13）。§6-3 では pin が無ければ本体は
//   ペアリングコードも QR も出さない。登録済みのときの元のコードは使えないので出さない。
//   updated_at はデバッグ用（本体不読）。走査はリクエスト毎評価＝置けばリロードでカードが出る。
//   QRは稼働中のみ /api/addon/{id}/qr が data/qr.svg を配信する（無ければ404）。
// 移植元の流儀（hap_bridge/main.py）: tmp+rename のアトミック置換・chmod 600・差分時のみ書く。
import { existsSync } from "node:fs";
import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import QRCode from "qrcode";

import { ts } from "./logtime.js";
import { NODE_ID } from "./paths.js";

// service は systemdユニット名かつ本体の ADDON_SERVICE_WHITELIST と一致必須（不一致＝トグル不能）。
const SERVICE = "matter-bridge";
// display_name は本体の走査ベース表示に使う種別名（HAP版アドオンの "HomeKit" と対の位置づけ）。
// ★これは本体WebUI上の「製品UIの表示名」専用。未認証状態で "Matter" ブランドを製品UIに
// 掲出しないため M10 で "スマートホーム連携（β版）" へ変更した。
// Matterプロトコル上の名前（basicInformation の vendorName/productName/nodeLabel）は
// src/identity.js が単一集約点で、ここと定数を共有しない＝連動しない。プロトコル名を
// 変えるとペアリング済みfabricへ影響し再ペアリングを要する恐れがあるため、意図的に不変。
const DISPLAY_NAME = "スマートホーム連携（β版）";
// Apple Keychain（CSA登録VID 0x1384）: iOSがペアリング資格情報の保管用に張る帳簿fabric。
// ホーム構成/ハブ/家族共有とは無関係で、1ホームのペアリングでも必ず1つ増える（M4でfabric#2=0x1384
// を実測・当時は正体不明だった）。「ペアリングシステム数」からは除外して数える。
// 同種の帳簿fabricが将来見つかれば KEYCHAIN_VENDOR_IDS に追記する（単一集約点）。
const KEYCHAIN_VENDOR_IDS = [0x1384];
// 本体W3で描画予定のラベル文言（status.json に載せて本体が読む）。
const PAIRED_LABEL = "ペアリングシステム数";
// AdministratorCommissioning クラスタの windowStatus の「閉じている」値
// （@matter/types clusters/administrator-commissioning.d.ts の CommissioningWindowStatus:
//   WindowNotOpen=0 / EnhancedWindowOpen=1 / BasicWindowOpen=2）。
// status.js は @matter/* を import しない（テストで ServerNode を作らずに済ませるため）ので数値で持つ。
const WINDOW_NOT_OPEN = 0;
// ① 工場出荷リセット待ちの時間切れ（判断52）。decommissioned のあと、この時間たっても
// リセットが始まらなければ、プロセスを終えて systemd に起動し直させる。
// 正常な待ちは約2秒（⑦機の実測: 2026-11-06 14:21:19→21・2026-12-08 17:02:58.892→17:03:01.006）。
// 止まる形（削除の瞬間に別のセッションがやり取りを抱えていると、matter.js がそのセッションの
// 終わりを待ち続ける・CommissioningServer.js:110-112）は、⑦機で 2026-12-08・12-09 の2回観測した。
export const RESET_STALL_MS = 10_000;
// pairing_stuck（§6-3）を立てるまでに、同じ理由の状態が続いていなければならない時間。
// 正常な道でも一瞬は同じ形になる（M-1 が Keychain を消すまでの paired 0・total 1 は⑦機 2026-12-08 で
// 約0.6秒、正常なリセット待ちは約2秒）ので、続いたものだけを「詰まっている」と言う。
export const STUCK_AFTER_MS = 30_000;

const log = (...a) => console.log(`[${ts()}]`, ...a);
// WARN相当は stderr へ（systemd の StandardError=append:data/error_addon.log に載る）。
const warn = (...a) => console.warn(`[${ts()}]`, ...a);

/** VERSIONファイル（リポジトリ直下・1行）を読む。不在/空は "unknown"（起動は止めない）。 */
export async function readVersion(repoRoot) {
  try {
    const val = (await readFile(join(repoRoot, "VERSION"), "utf8")).trim();
    return val || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * manualPairingCode を人が読み書きする表示形へ整形する。
 * Matterの標準手動コードは11桁＝Apple Homeの入力欄と同じ 4-3-4 区切りにする。
 * 長形式(21桁)や想定外桁は区切りを発明せずそのまま返す。
 */
export function formatPin(manualPairingCode) {
  const digits = String(manualPairingCode ?? "");
  if (!/^\d{11}$/.test(digits)) return digits;
  return `${digits.slice(0, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
}

/**
 * fabrics 配列から「ペアリングシステム数」を数える。
 * Keychain等の帳簿fabric（KEYCHAIN_VENDOR_IDS）を除外した数＝実際にこのブリッジを
 * 登録したエコシステム数（Apple Homeのみ=1・他エコシステムへ共有すると+1）。
 * vendorId は matter.js のブランド型なので Number() で素の数値に落として比較する。
 */
export function countPairedClients(fabrics) {
  return (fabrics ?? []).filter((f) => !KEYCHAIN_VENDOR_IDS.includes(Number(f.vendorId))).length;
}

/**
 * 「このままでは新しい登録を受け付けられない」形の理由（§6-3 pairing_stuck_reason）。無ければ null。
 * ★この形が STUCK_AFTER_MS 続いたときだけ pairing_stuck を立てる（判定は startStatusWriter）。
 *   reset_stalled: 工場出荷リセット待ちのまま（decommissioned のあと online が来ない）。
 *   keychain_only: fabric はあるのに、登録あり（Keychain 以外）が0（ホームアプリから削除したあと
 *                  Keychain だけが残った形。M-1 が消せなかった場合と、v1.1.x 以前の名残）。
 * 登録手続き中かどうかはここでは見ない（手続き中は時計を数え直す・startStatusWriter）。
 */
export function stuckReasonOf({ fabrics, resetPending, isCommissioned }) {
  if (resetPending && !isCommissioned) return "reset_stalled";
  const list = fabrics ?? [];
  if (list.length > 0 && countPairedClients(list) === 0) return "keychain_only";
  return null;
}

/**
 * status.json の中身（updated_at を除く）。差分判定の対象でもある。
 * upstream_ok / upstream_last_ok_at は M11 で追加（S2-1候補④のmatter半分）。
 * 本体WebUI側の描画は別セッション(W12)の管轄で、ここは**フィールドを供給するのみ**。
 * 本体が読まなくても壊れない（本体は既知キーだけを見て未知キーは無視する契約）。
 */
export function buildStatus({
  version,
  pairedClients,
  fabricsTotal,
  pin,
  upstream,
  pairingWindowOpen = false,
  pairingStuck = false,
  pairingStuckReason = null,
}) {
  const status = {
    service: SERVICE,
    display_name: DISPLAY_NAME,
    version,
    paired_clients: pairedClients,
    // paired_label は本体W3で数字の横に描画予定の文言。fabrics_total は生の総数（本体不読・デバッグ用）。
    paired_label: PAIRED_LABEL,
    fabrics_total: fabricsTotal,
    // 外から開けられた登録受付の窓が開いているか（§6-3・M17）。★常に bool で書く＝閉じたら false に
    //   書き直す（キー無しと同じく本体は何も出さない）。起動時は新しいプロセスの実態（窓は閉じている）
    //   で上書きされるので、前のプロセスの true は残らない。
    pairing_window_open: pairingWindowOpen === true,
    // このままでは新しい登録を受け付けられない状態が続いているか（§6-3・2026-12-09）。★常に bool で
    //   書く（本体は === true だけを見る）。起動時も実態で書くので、前のプロセスの true は残らない。
    //   ★true は「~/addon-data/matter-bridge を丸ごと消して起動し直せば登録を受け付ける」という宣言。
    pairing_stuck: pairingStuck === true,
  };
  // 理由は true のときだけ（本体は読まない・§6-3。journal の行と照らすため）。
  if (pairingStuck === true && pairingStuckReason) status.pairing_stuck_reason = pairingStuckReason;
  // ★値が無ければキーごと書かない（M15・I1）。§6-3 の型は upstream_ok=bool・
  //   upstream_last_ok_at=非空str で、null は型違い（本体が「取得できません」を出す余地がある）。
  //   pin と同じ流儀に揃える。
  // 本体API(:8099)とつながっているか。GET /health が2回続けて失敗したら false、1回成功したら true
  // （v1.2.5・upstream.js。WTY に届くかではない＝§6-3）。
  // アドオンだけ生きていて本体が落ちている状態を本体WebUIから見分けるための供給。
  if (upstream?.ok != null) status.upstream_ok = upstream.ok;
  // 最後に GET /health が成功した時刻(ISO8601)。不達中も「いつまで生きていたか」を保つ。
  if (upstream?.lastOkAt != null) status.upstream_last_ok_at = upstream.lastOkAt;
  // pin は登録を受け付けるときだけ（null/undefined ならキーごと書かない＝本体はコードも QR も出さない）。
  if (pin != null) status.pin = pin;
  return status;
}

/**
 * 外から開けられた登録受付の窓（AdministratorCommissioning の windowStatus）が開いているか（M17）。
 * windowStatus が変わるのは、登録済みのコントローラ（ホームアプリの「ほかのアプリに追加」等）が
 * クラスタのコマンドで窓を開けたとき（AdministratorCommissioningServer.js:183）と、閉じたとき
 * （時間切れ・登録完了・取り消し・PASE失敗の上限のいずれも同 :218-229 の #endCommissioning へ来る）だけ。
 * ★未登録時に matter.js が自動で開く最初の窓（CommissioningServer.enterCommissionableMode）は
 *   クラスタを通らないので、ここでは false のまま（そのときは pin の側で案内する）。
 * windowStatus は非永続（書込不可・N 品質なし）で、プロセスごとに WindowNotOpen から始まる。
 */
export function isPairingWindowOpen(server) {
  const status = server.state.administratorCommissioning?.windowStatus;
  return status != null && Number(status) !== WINDOW_NOT_OPEN;
}

/**
 * 起動時に journal へ出すペアリング関連の行を組み立てる（M15・C1）。
 * ★登録済みのときはコードを出さない。status.json に pin を書かない M13 の方針と揃える
 *   （journal は揮発だが、出さないと決めたものを別の口から出さない）。
 *   M14 の実測では、登録済みでも起動のたびに実コードが journal に出ていた。
 */
export function pairingLogLines(server) {
  if (server.lifecycle.isCommissioned) {
    return ["commissioned = true（登録済みのためペアリングコードと QR 文字列は出さない）"];
  }
  const { manualPairingCode, qrPairingCode } = server.state.commissioning.pairingCodes;
  return ["commissioned = false", `manual pairing code: ${manualPairingCode}`, `QR pairing code string: ${qrPairingCode}`];
}

/**
 * tmp→rename でアトミック置換。読み手（本体WebUI）が半端な中身を見ることはない。
 * ★tmp は最初から mode 600 で作る（M15・B2）。以前は mode 無しで作ってから chmod して
 *   いたため、tmp に 644 の瞬間があった（data/ は 0755・tmp には pin が入りうる）。
 *   残っていた tmp を開き直す場合は open(w) が mode を変えないので chmod も残す。
 */
async function writeFileAtomic(path, data) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

async function writeStatus(dataDir, status) {
  const payload = { ...status, updated_at: new Date().toISOString() };
  await writeFileAtomic(join(dataDir, "status.json"), `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * qrPairingCode(MT:…) から data/qr.svg を生成（未登録のときだけ・冪等に上書き）。
 * ★status.json と同じく tmp→rename にする（M15・B1）。以前は最終パスへ直接書いており、
 *   ファイル先頭のコメントが言う「移植元の流儀: tmp+rename のアトミック置換」と食い違って
 *   いた（新規作成時は 600 が立つまで 644 の瞬間があり、読み手が途中のSVGを読む余地もあった）。
 */
export async function writeQr(dataDir, qrPairingCode) {
  const path = join(dataDir, "qr.svg");
  // 白地固定: 透過だとダークUI上でカメラが読めないことがある（HAP版の background="#fff" と同趣旨）。
  const svg = await QRCode.toString(qrPairingCode, {
    type: "svg",
    margin: 2,
    width: 256,
    color: { dark: "#000000", light: "#ffffff" },
  });
  await writeFileAtomic(path, svg);
  log(`QR書き出し: ${path}`);
}

/**
 * 登録を受け付けない状態（登録済み／リセット待ち）へ移ったら、古い qr.svg を消す（M15・C4）。
 * 本体はカードには出さない（pin が無いため）が、稼働中は /api/addon/{id}/qr が
 * ファイルそのものを配る設計なので、出さないと決めたコードのQRを残さない。
 * 消したら true、元から無ければ false。
 */
export async function removeQr(dataDir) {
  try {
    await unlink(join(dataDir, "qr.svg"));
    return true;
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

/**
 * 状態ファイル群（status.json・qr.svg）の書き出しを開始する。
 * 起動完了後（server.start 後）に1回評価し、以後は次の契機で評価し直す（定期的には書かない）:
 *   fabric の変化 / 登録済み⇔未登録の変化 / オンラインになった（工場出荷リセット後の再始動を含む）/
 *   本体接続状態の反転（upstream.js が refresh を呼ぶ・v1.2.5）/ 外から開けられた窓の開閉（windowStatus の変化・M17）。
 * 差分が無ければ書かない（本体の書き込み抑制思想に合わせSD消耗を避ける）。
 *
 * ★pin（と QR）は未登録のときだけ出す（M13）。登録済みの間は元のコードでは登録できない
 *   （fabric が残っていると commissioning window を開かない・DEV_LOG M12 第1段3.）。
 * ★fabric が0件になると、matter.js は工場出荷リセットでストレージを消し、
 *   PIN と QR を作り直す（@matter/node CommissioningServer.js の handleFabricChange →
 *   #triggerFactoryReset → ServerNode.erase。作り直しは M13 の start しない試験で確かめ、
 *   全段は⑦機の実機で通った〔2026-11-06・人間の報告〕）。decommissioned の時点の
 *   コードはリセットで捨てられる古いものなので、リセット後にオンラインへ戻るまで pin を出さない。
 *   ★Apple Home はブリッジを削除しても Keychain の fabric（0x1384）を残すので、それだけでは0件に
 *   ならない。残りが Keychain だけになったら keychain_cleanup.js が消して0件にする（M-1）。
 * ★onResetComplete: 工場出荷リセットのあと再びオンラインになり、新しい PIN/QR を
 *   status.json・qr.svg へ書き終えてから1回だけ呼ぶ（M15・S1）。呼び出し側（index.js）は
 *   ここでプロセスを終えて systemd に起動し直させ、エンドポイントの購読を貼り直す。
 * ★onResetStalled（① 判断52）: decommissioned のあと resetStallMs たっても工場出荷リセットが
 *   始まらなければ1回だけ呼ぶ。呼び出し側（index.js）は onResetComplete と同じ終了コード 75 で終える。
 *   時計を止めるのは: リセットが始まった（goingOffline＝ServerNode.eraseWithMutex が最初に通る
 *   Node.cancelWithMutex・Node.js:203。ServerNode.js:126-129 で "resetting to factory defaults" より前）
 *   ／endpoint の reset ／オンラインへ戻った／再び登録された／stop()。
 *   ★結果は人の restart と同じ（ストレージは消えない・コードは前のまま・fabricIndex は続き）。
 * ★pairing_stuck（§6-3）: stuckReasonOf の形が stuckAfterMs 続いたら true。形が変われば数え直し、
 *   形が無くなれば false。登録手続き中（inCommissioning）は true にせず数え直す。旧置き場所
 *   （legacyStorage・〜1.0.2）が在る機体では書かない（丸ごと消すと exit 78 で起動しなくなるため・storage.js）。
 *   「続いた」を書くために時計で評価し直す（ほかの書き直しは出来事だけが契機）。
 * 返り値: { stop: 購読解除と時計の停止, refresh: 再評価して差分があれば書く }。
 */
export async function startStatusWriter({
  server,
  repoRoot,
  dataDir,
  upstream = null,
  onResetComplete = null,
  onResetStalled = null,
  inCommissioning = () => false,
  legacyStorage = join(dataDir, NODE_ID),
  // 時計（試験では模擬を渡す）。unref: この時計だけでプロセスを生かし続けない（稼働中は matter.js が生かす）。
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout: (h) => clearTimeout(h) },
  resetStallMs = RESET_STALL_MS,
  stuckAfterMs = STUCK_AFTER_MS,
}) {
  const version = await readVersion(repoRoot);
  if (version === "unknown") {
    warn("WARN VERSIONファイルを読めず version=unknown（本体はこのカードを描画しない）");
  }

  let last = null;
  let lastQr = null; // このプロセスで書いた QR の中身（同じなら書き直さない）
  let resetPending = false; // decommissioned 〜 リセット後にオンラインへ戻るまで
  let stopped = false; // stop() のあとは時計を仕掛けない（列に残った評価が仕掛け直さないように）

  // ■ ① リセット待ちの時計
  let stallTimer = null;
  const stopStallClock = () => {
    if (stallTimer === null) return;
    timers.clearTimeout(stallTimer);
    stallTimer = null;
  };
  const startStallClock = () => {
    if (stopped || !onResetStalled || stallTimer !== null) return;
    stallTimer = timers.setTimeout(() => {
      stallTimer = null;
      if (!resetPending) return;
      warn(`WARN 工場出荷リセットが${resetStallMs / 1000}秒たっても始まらないので、プロセスを終えて起動し直す（ストレージは消さない）`);
      onResetStalled();
    }, resetStallMs);
  };

  // ■ pairing_stuck の時計
  let stuckCandidate = null; // いま見えている形（stuckReasonOf）
  let stuckTimer = null;
  let stuckHeld = false; // 同じ形が stuckAfterMs 続いた
  let legacyNoted = false;
  const stopStuckClock = () => {
    if (stuckTimer === null) return;
    timers.clearTimeout(stuckTimer);
    stuckTimer = null;
  };
  const startStuckClock = () => {
    stopStuckClock();
    if (stopped) return;
    stuckTimer = timers.setTimeout(() => {
      stuckTimer = null;
      stuckHeld = true;
      run();
    }, stuckAfterMs);
  };
  // update の中で呼ぶ（評価は1本の列なので、ここでの状態の変化は順に起きる）。
  const evaluateStuck = (fabrics) => {
    const reason = stuckReasonOf({ fabrics, resetPending, isCommissioned: server.lifecycle.isCommissioned });
    if (reason !== stuckCandidate) {
      stuckCandidate = reason;
      stuckHeld = false;
      if (reason) startStuckClock();
      else stopStuckClock();
    }
    if (!stuckHeld) return { stuck: false, reason: null };
    if (inCommissioning()) {
      // 手続き中は立てない。終わったことを知らせる出来事が来ないこともあるので、時計で数え直す。
      stuckHeld = false;
      startStuckClock();
      return { stuck: false, reason: null };
    }
    if (existsSync(legacyStorage)) {
      if (!legacyNoted) {
        legacyNoted = true;
        log(`旧置き場所にペアリング情報が残っているので pairing_stuck を立てない（${reason}・${legacyStorage}）`);
      }
      return { stuck: false, reason: null };
    }
    return { stuck: true, reason };
  };

  const update = async () => {
    // fabrics 生配列から算出: paired_clients=Keychain除外数 / fabrics_total=総数。
    const fabrics = server.state.operationalCredentials.fabrics ?? [];
    const acceptsCommissioning = !server.lifecycle.isCommissioned && !resetPending;
    // ログに書く pin の扱い（判断29）。出さない理由は2通り: 工場出荷リセット待ち（resetPending）と
    // 登録済み（isCommissioned）。以前は両方を「登録済み」と書いていた（§10 に反する）。
    // ★ここで決めておく（下の await の間に resetPending が変わっても、判定したときの理由を書く）。
    // ★両方が真になることは無い（decommissioned で isCommissioned が先に false になる・
    //   @matter/node NodeLifecycle.js:31-33）が、もし重なればリセット待ちを書く。
    const pinNote = acceptsCommissioning
      ? "出す（未登録）"
      : resetPending
        ? "出さない（工場出荷リセット待ち）"
        : "出さない（登録済み）";
    let pin = null;
    if (acceptsCommissioning) {
      const { manualPairingCode, qrPairingCode } = server.state.commissioning.pairingCodes;
      pin = formatPin(manualPairingCode);
      if (qrPairingCode !== lastQr) {
        try {
          await writeQr(dataDir, qrPairingCode);
          lastQr = qrPairingCode;
        } catch (e) {
          warn(`WARN qr.svg書き出しに失敗（継続）: ${e?.message ?? e}`);
        }
      }
    } else {
      // 登録済み／リセット待ち: 古い qr.svg を残さない（M15・C4）。
      try {
        if (await removeQr(dataDir)) log("登録を受け付けない状態になったので qr.svg を消した");
        lastQr = null;
      } catch (e) {
        warn(`WARN qr.svg の削除に失敗（継続）: ${e?.message ?? e}`);
      }
    }
    const stuck = evaluateStuck(fabrics);
    const current = buildStatus({
      version,
      pairedClients: countPairedClients(fabrics),
      fabricsTotal: fabrics.length,
      pin,
      upstream,
      pairingWindowOpen: isPairingWindowOpen(server),
      pairingStuck: stuck.stuck,
      pairingStuckReason: stuck.reason,
    });
    if (JSON.stringify(current) === JSON.stringify(last)) return;
    try {
      await writeStatus(dataDir, current);
      last = current; // 書けた時だけ更新＝失敗は次の変化で再試行される
      const stuckNote = current.pairing_stuck ? `true（${current.pairing_stuck_reason}）` : "false";
      log(
        `status.json更新: paired_clients=${current.paired_clients} fabrics_total=${current.fabrics_total} version=${current.version} pin=${pinNote} pairing_window_open=${current.pairing_window_open} pairing_stuck=${stuckNote}`,
      );
    } catch (e) {
      warn(`WARN status.json書き出しに失敗（継続）: ${e?.message ?? e}`);
    }
  };
  // ★評価は1本の列で順に行う（M13）。decommissioned と fabricsChanged は同期で続けて来るため、
  // 並行に走らせると同じ status.json.tmp を2者が書いて片方の rename が ENOENT で失敗する
  // （M13 のテストで再現）。順に行えば後の評価は差分無しで書かない。
  let queue = Promise.resolve();
  const run = () => {
    queue = queue.then(update).catch((e) => warn(`WARN status更新に失敗（継続）: ${e?.message ?? e}`));
    return queue;
  };

  await run();

  // fabric変化（追加/削除/更新）。定期ポーリング不要。
  const onFabricsChanged = () => run();
  const onCommissioned = () => {
    stopStallClock(); // 再び登録された
    run();
  };
  const onDecommissioned = () => {
    resetPending = true; // この時点のコードはリセットで捨てられる
    startStallClock();
    run();
  };
  // リセットが始まった（またはプロセスを終えるところ）。① の時計を止めるだけで、評価はしない。
  const onResetStarted = () => stopStallClock();
  const onOnline = () => {
    const afterReset = resetPending; // リセット後の再始動（新しいコードが読める）
    resetPending = false;
    stopStallClock();
    const done = run();
    // ★新しい PIN/QR を書き終えてから知らせる（M15・S1）。
    if (afterReset && onResetComplete) {
      done.then(() => onResetComplete()).catch((e) => warn(`WARN リセット後の通知に失敗（継続）: ${e?.message ?? e}`));
    }
  };
  server.events.commissioning.fabricsChanged.on(onFabricsChanged);
  server.lifecycle.commissioned.on(onCommissioned);
  server.lifecycle.decommissioned.on(onDecommissioned);
  server.lifecycle.online.on(onOnline);
  server.lifecycle.goingOffline.on(onResetStarted);
  server.lifecycle.reset.on(onResetStarted);
  // 外から開けられた窓の開閉（時間切れで閉じた場合を含む）。★停止時は stop() で先に外すので、
  //   server.close() が窓を閉じても status.json は書き直さない（install.sh の起動確認は mtime を見る）。
  const onWindowStatus = () => run();
  server.events.administratorCommissioning.windowStatus$Changed.on(onWindowStatus);
  return {
    stop: () => {
      stopped = true;
      server.events.commissioning.fabricsChanged.off(onFabricsChanged);
      server.lifecycle.commissioned.off(onCommissioned);
      server.lifecycle.decommissioned.off(onDecommissioned);
      server.lifecycle.online.off(onOnline);
      server.lifecycle.goingOffline.off(onResetStarted);
      server.lifecycle.reset.off(onResetStarted);
      server.events.administratorCommissioning.windowStatus$Changed.off(onWindowStatus);
      stopStallClock();
      stopStuckClock();
    },
    // upstream.js が本体接続状態の反転時に呼ぶ（v1.2.5。以前は sync）。失敗しても呼び出し元へ投げ返さない。
    refresh: run,
  };
}

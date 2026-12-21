#!/usr/bin/env bash
# echobridge-addon-install-contract: 2
# EchoBridge Matter Bridge インストーラ（冪等・再実行安全）。
# 依存導入・data/と~/addon-data/matter-bridge/の準備・systemd unitを実パスに置換して配置・sudoers配置・enable/startまで行う。
# 構成はHAP版 install.sh の踏襲（venv/pip → Node/npm ci に翻案）。
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
# ■ 契約2（2026-12-09・上の宣言の1行と対。本体の新しい導入ヘルパーはこの行が無い install.sh を拒む）
# 本体の新しい導入ヘルパーは、root 専有の作業場所（/var/tmp の 0700）から install.sh を実行し、
# root の作業が全部終わってから最終の置き場所へ移して本体ユーザーに渡し、そのあとで起動する。
#   ECHOBRIDGE_ADDON_DIR         最終の置き場所（unit に書くパス・data/status.json・旧置き場所の検査の基準）。
#                                既定は $REPO_DIR＝旧ヘルパー（最終の置き場所で直接実行）と同じ動き。
#   ECHOBRIDGE_ADDON_DEFER_START 1 なら unit・sudoers・daemon-reload・enable までで止め、起動しない
#                                （起動はヘルパーが移してから行う）。既定 0＝今までどおり起動して確かめる。
# data/ は実行した場所（$REPO_DIR）に作る＝木と一緒に最終の置き場所へ移る。
ADDON_DIR="${ECHOBRIDGE_ADDON_DIR:-$REPO_DIR}"
DEFER_START="${ECHOBRIDGE_ADDON_DEFER_START:-0}"
case "$ADDON_DIR" in
    /*) ;;
    *) echo "!! ECHOBRIDGE_ADDON_DIR は絶対パスで渡すこと: $ADDON_DIR" >&2; exit 2 ;;
esac
# unit へは sed で埋める（区切りは |）。sed の置換文字列で意味を持つ & と \、区切りの |、改行は受け付けない。
if [[ "$ADDON_DIR" == *[\|\&\\]* || "$ADDON_DIR" == *$'\n'* ]]; then
    echo "!! ECHOBRIDGE_ADDON_DIR に使えない文字（| & \\ 改行）が入っている: $ADDON_DIR" >&2
    exit 2
fi
case "$DEFER_START" in
    0|1) ;;
    *) echo "!! ECHOBRIDGE_ADDON_DEFER_START は 0 か 1: $DEFER_START" >&2; exit 2 ;;
esac
# 別の場所から実行して、ここで起動まですると、unit は最終の置き場所を指すのに中身はまだ無い。
if [ "$ADDON_DIR" != "$REPO_DIR" ] && [ "$DEFER_START" != "1" ]; then
    echo "!! ECHOBRIDGE_ADDON_DIR（$ADDON_DIR）が実行した場所（$REPO_DIR）と違うときは、ECHOBRIDGE_ADDON_DEFER_START=1 で呼ぶこと（移す前に起動しない）。" >&2
    exit 2
fi
USER_NAME="$(id -un)"
UNIT_SRC="$REPO_DIR/systemd/matter-bridge.service"
UNIT_DST="/etc/systemd/system/matter-bridge.service"
# 一時ファイルは mktemp で作る（M15・H2）。$$ は予測できる名前で、root が書く先を
# 先回りして用意されると、sudoers の検証（visudo -c）と配置（install）の間に中身を
# 差し替えられる余地があった。EXIT トラップで必ず片付ける。
UNIT_TMP="$(mktemp "${TMPDIR:-/tmp}/matter-bridge.service.XXXXXX")"
# sudoers: 本体WebUIがアドオンを起動/停止/再起動するための最小権限（手動visudo工程を廃止）。
# 命名はアドオンidのフル形 echobridge-addon-<id> に正規化（旧短名 echobridge-addon-matter は下で撤去）。
SUDOERS_DST="/etc/sudoers.d/echobridge-addon-matter-bridge"
SUDOERS_TMP="$(mktemp "${TMPDIR:-/tmp}/echobridge-addon-matter-bridge.XXXXXX")"
trap 'rm -f "$UNIT_TMP" "$SUDOERS_TMP"' EXIT
# 移行: 旧短名 sudoers を撤去（M5でフルidへ正規化・冪等）。
SUDOERS_OLD="/etc/sudoers.d/echobridge-addon-matter"
SYSTEMCTL="$(command -v systemctl)"
NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm)"
STATUS_JSON="$ADDON_DIR/data/status.json"
# 起動確認のタイムアウト（秒）。dev 機・2026-07-21 実測≈5秒（ActiveEnter→status.json 書込≈5.6秒・
# DEV_LOG M9。機種は当時の記録に無い）に対する余裕を見て90秒。環境変数で上書き可（検証用）。
STARTUP_TIMEOUT="${MATTER_BRIDGE_STARTUP_TIMEOUT:-90}"
# §6-1 の id（~/addon-data/<id>/）と、matter.js がその下に作るストレージの名前。
# src/paths.js の ADDON_ID / NODE_ID と同じ値にしておくこと（シェルの関数で使うので二重に持つ）。
# ★食い違えば、下の NODE_STORAGE（src/paths.js から読む）との照合で、何も変える前に止まる（v1.2.6）。
ADDON_ID="matter-bridge"
NODE_ID="echobridge-matter-bridge"

# ~/addon-data/matter-bridge/（ペアリング情報の置き場所。アンインストールしても残る）を用意する。
# API_CONTRACT.md §6-1: 作成と所有者は install.sh の責務（本体は作らない）。
#   親 ~/addon-data/ は他のアドオンと共有する。**無いときだけ**作ってユーザへ渡し、在れば触らない。
#   子 ~/addon-data/matter-bridge/ もユーザ所有。**中身には触れない**（再インストールで引き継ぐ）。
#   2回目以降の実行では、親は触らず、子は chown が同じ値を書くだけ。
# ★危険2（2026-12-09）: ~/addon-data は本体ユーザーが書ける場所なので、root のまま mkdir・chmod・chown を
#   撃つと、本体ユーザーが置いたシンボリックリンクを辿って任意のパスを本体ユーザーの持ち物にされうる。
#   そこで (1) 親・子がリンクなら何もせずに止め、(2) 作る・mode をそろえる・group をそろえるは本体ユーザーの
#   権限で行う（as_user。リンクを辿っても、本体ユーザーが元々変えられる物しか変わらない）。
#   (3) root でしかできないのは「所有者が本体ユーザーでない子を本体ユーザーへ直す」だけで、それは
#   fix_child_owner がリンクを辿らない形で行う。
as_user() {
    local user="$1"
    shift
    if [ "$(id -u)" -eq 0 ]; then
        runuser -u "$user" -- "$@"
    else
        "$@" # root でない＝本体ユーザーが自分で実行している（runuser は root 専用）
    fi
}

# 所有者が本体ユーザーでない子を、root で本体ユーザーへ直す。★リンクを辿らない:
#   親へ cd -P で入り、入った先が本当に <ホーム>/addon-data であることを確かめてから、子をその場からの
#   相対名で chown -h する。cd したあとで親をリンクへすり替えられても、cwd は元の親のまま。
#   子がリンクへすり替えられても、chown -h はリンクそのものしか変えない。
fix_child_owner() {
    local user="$1" home="$2" home_phys
    home_phys="$(cd -P -- "$home" && pwd)"
    (
        cd -P -- "$home_phys/addon-data"
        if [ "$(pwd)" != "$home_phys/addon-data" ] || [ -L "$ADDON_ID" ] || [ ! -d "$ADDON_ID" ]; then
            echo "!! $home_phys/addon-data/$ADDON_ID が途中でリンク等に差し替えられた。所有者は直さずに止める。" >&2
            exit 1
        fi
        chown -h "$user:$user" -- "$ADDON_ID"
    )
}

prepare_addon_data() {
    local user="$1" home="$2"
    local root="$home/addon-data"
    local dir="$root/$ADDON_ID"
    local other_owner="" p
    for p in "$root" "$dir"; do
        if [ -L "$p" ]; then
            echo "!! シンボリックリンクになっているので、何も変えずに止める: $p" >&2
            echo "!! リンクを取り除いて本体ユーザー（$user）のディレクトリにしてから、もう一度 install.sh を実行すること。" >&2
            return 1
        fi
    done
    if [ ! -d "$root" ]; then
        as_user "$user" mkdir -p "$root"
        echo "==> 作成: $root（所有者 $user）"
    fi
    if [ ! -d "$dir" ]; then
        as_user "$user" mkdir -m 700 "$dir"
        echo "==> 作成: $dir"
    else
        # 既に在る子は**中身に触れない**が、パーミッションは 700 にそろえる（M15・H1）。
        # 旧い移行案内の `mkdir -p` は umask 既定（0755）で作るため、その手順を踏んだ機体では
        # 子が 0755 のまま残り、matter.js が 0644 で置く passcode や NOC 秘密鍵が
        # 同一機の他ユーザから読めていた（M12 第2段の記録に実例がある）。
        # 所有者がサービス実行ユーザでないときは、パーミッションと中身を変えず、所有者と group だけを
        # 下の chown で直す（§6-1: 所有者はサービス実行ユーザ）。
        local owner mode
        owner="$(stat -c %U "$dir" 2>/dev/null || echo "")"
        if [ "$owner" = "$user" ]; then
            mode="$(stat -c %a "$dir" 2>/dev/null || echo "")"
            if [ "$mode" != "700" ]; then
                as_user "$user" chmod 700 "$dir"
                echo "==> パーミッションをそろえた: $dir（$mode → 700）"
            fi
        else
            other_owner=1
            echo "==> 所有者が ${owner:-不明} で $user ではないので、パーミッションは変えない: $dir" >&2
        fi
    fi
    if [ -n "$other_owner" ]; then
        fix_child_owner "$user" "$home"
        # set -e なので、ここまで来れば chown は成功している（§10: 起きた事だけを書く）。
        echo "==> 所有者と group を $user に直した: $dir（中身は変えていない）" >&2
    else
        # 所有者は本体ユーザーのまま、group だけを本体ユーザーへそろえる（R-8。本体ユーザーの権限でできる）。
        as_user "$user" chown "$user:$user" "$dir"
    fi
    echo "==> ペアリング情報の置き場所: $dir（アンインストールしても残る）"
}

# 移行漏れの検出: 旧版（〜1.0.2）は data/ の下にペアリング情報を置いていた。旧い場所にだけ在る
# 状態で再起動すると、アドオンは起動を拒む（src/storage.js・終了コード78）。再起動の前にここで止め、
# 移行の手順を案内する（ホームアプリの登録を壊さないため。自動では動かさない）。
check_legacy_storage() {
    local legacy="$1" current="$2"
    if [ -d "$legacy" ] && [ ! -d "$current" ]; then
        echo "!! 旧い置き場所にだけペアリング情報がある: $legacy" >&2
        echo "!! 新しい置き場所 $current が無い。このまま再起動するとホームアプリの登録が応答しなくなる。" >&2
        echo "!! サービスを止めてから、サービス実行ユーザで次のように移し、もう一度 install.sh を実行すること:" >&2
        echo "!!     mkdir -m 700 -p \"$(dirname "$current")\"" >&2
        echo "!!     mv \"$legacy\" \"$current\"" >&2
        return 1
    fi
    return 0
}

# 起動確認: data/status.json が「確認開始時刻より後に」書き直されるのを待つ。
# systemctl is-active 等の起動直後判定では、起動後に遅れてクラッシュする故障
# （S1初出荷ゲート検証ではUDP 5540の占有によるバインド失敗）が確認をすり抜ける偽陽性窓があり、
# rc=0でインストール成功扱い→クラッシュループ→status.json不在の半導入状態、という袋小路を生む。
# アドオンは起動完了時に必ず status.json を書く（src/status.js の startStatusWriter）ので、
# その新規書き込みを「プロセスが実際に立ち上がりきった」ことの実証に使う。
# 既存ファイル（前回導入時のもの）での誤検知を避けるため、restart より前に置いたマーカーと
# mtime を比較する（-nt＝マーカーより新しい）。
wait_for_started() {
    local status_path="$1" marker="$2" timeout="$3" waited=0
    echo "==> 起動確認: $status_path の新規書き込みを待つ（最大 ${timeout}秒）"
    while [ "$waited" -lt "$timeout" ]; do
        if [ -e "$status_path" ] && [ "$status_path" -nt "$marker" ]; then
            echo "==> 起動確認OK: ${waited}秒でアドオンが status.json を書き直した（起動完了）"
            return 0
        fi
        sleep 1
        waited=$((waited + 1))
    done
    echo "!! 起動確認に失敗: ${timeout}秒以内に status.json が書き直されなかった。" >&2
    echo "!! アドオンが起動できていない（または起動直後にクラッシュした）可能性が高い。" >&2
    echo "!! 本体(:8099)に繋がらない間、アドオンは終了せずに待つ（data/error_addon.log に「起動を待機中」）。" >&2
    echo "!! ログを確認すること:" >&2
    echo "!!     journalctl -u matter-bridge -n 50 --no-pager" >&2
    echo "!!     systemctl status matter-bridge" >&2
    return 1
}

echo "==> REPO=$REPO_DIR ADDON_DIR=$ADDON_DIR DEFER_START=$DEFER_START USER=$USER_NAME NODE=$NODE_BIN"

# sudo で実行された場合、$USER_NAME は root になる（unitのUser=とsudoers対象がrootになり不正）。
# 実ユーザ(SUDO_USER)へ倒す＝「sudo ./install.sh」で正しい所有者が入る。
if [ "$USER_NAME" = "root" ] && [ -n "${SUDO_USER:-}" ]; then
    USER_NAME="$SUDO_USER"
    echo "==> sudo実行を検出: USER=$USER_NAME を対象にする"
fi

if [ -z "$NODE_BIN" ] || [ -z "$NPM_BIN" ]; then
    echo "!! node/npm が見つからない。Node.js（運用目標 22 LTS）を先に入れること。" >&2
    exit 1
fi
# root で走るときは、本体ユーザーの領域を本体ユーザーとして触る（as_user・危険2）ので runuser が要る。
if [ "$(id -u)" -eq 0 ] && ! command -v runuser >/dev/null; then
    echo "!! runuser が見つからない（util-linux）。本体ユーザーの領域を root のまま触らないために要る。" >&2
    exit 1
fi

# ホームは $HOME ではなくパスワードDBから取る（sudo／本体ヘルパー経由では $HOME が root のことがある）。
USER_HOME="$(getent passwd "$USER_NAME" | cut -d: -f6)"
if [ -z "$USER_HOME" ] || [ ! -d "$USER_HOME" ]; then
    echo "!! $USER_NAME のホームディレクトリが分からない（getent passwd）。" >&2
    exit 1
fi
STORAGE_DIR="$USER_HOME/addon-data/$ADDON_ID"
# matter.js のストレージの場所（unit の起動前に錠を消す行が使う・v1.2.6）。
# ★src/index.js が実際に使う場所と同じ出どころ（src/paths.js の NODE_STORAGE）から読む。
#   unit とずれると、消す行は黙って何もしなくなるため。index.js は systemd の下で
#   HOME＝User= のホーム（パスワードDB）・MATTER_BRIDGE_STORAGE_DIR なしで動くので、同じ条件で読む。
#   （data/env で MATTER_BRIDGE_STORAGE_DIR を足した機体では index.js だけが動き、消す行は既定の場所を
#   見て何もしない＝v1.2.5 までと同じ動きに戻るだけ。お客さんの機体では使わない変数。）
NODE_STORAGE="$(cd / && env -u MATTER_BRIDGE_STORAGE_DIR -u MATTER_BRIDGE_DATA_DIR HOME="$USER_HOME" \
    "$NODE_BIN" --input-type=module -e 'import { pathToFileURL } from "node:url"; const p = await import(pathToFileURL(process.argv[1]).href); process.stdout.write(p.NODE_STORAGE);' \
    "$REPO_DIR/src/paths.js")" || NODE_STORAGE=""
if [ "$NODE_STORAGE" != "$STORAGE_DIR/$NODE_ID" ]; then
    echo "!! ストレージの場所が src/paths.js（${NODE_STORAGE:-読めない}）と install.sh（$STORAGE_DIR/$NODE_ID）で食い違う。何も変えずに止める。" >&2
    exit 1
fi
# unit の ExecStartPre は引数をシェルを通さずに分ける（空白・引用符・% に意味がある）。sed の | & \ も含め、
# 安全な文字だけのときに限る（お客さんの機体は /home/<ユーザー> で、ここに当たらない）。
if [[ ! "$NODE_STORAGE" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
    echo "!! ストレージの場所に unit へ書けない文字が入っている: $NODE_STORAGE（何も変えずに止める）" >&2
    exit 1
fi
# 何かを変える前に、移行漏れを確かめる（旧 data/ にだけペアリング情報があるなら中断）。
# 旧置き場所は最終の置き場所の data/ の下（別の場所から実行されても、見るのは今の導入の data/）。
if ! check_legacy_storage "$ADDON_DIR/data/$NODE_ID" "$STORAGE_DIR/$NODE_ID"; then
    exit 1
fi

# 1. 依存（node_modules 不在時のみ npm ci。@matter/main は package-lock.json で完全固定）
if [ ! -d "$REPO_DIR/node_modules" ]; then
    # 別の場所（root 専有の作業場所）から実行されたときは、本体ユーザーは中に入れず npm ci が通らない。
    # 配布物（tarball）には node_modules が入っているので、無いのは配り方の誤り＝試さずに止める。
    if [ "$ADDON_DIR" != "$REPO_DIR" ]; then
        echo "!! node_modules が無い: $REPO_DIR/node_modules" >&2
        echo "!! 最終の置き場所（$ADDON_DIR）とは別の場所から実行されたので、npm ci はしない。配布物（tarball）をそのまま展開して渡すこと。" >&2
        exit 1
    fi
    echo "==> 依存インストール（npm ci）"
    (cd "$REPO_DIR" && sudo -u "$USER_NAME" "$NPM_BIN" ci --no-fund --no-audit)
else
    echo "==> node_modules 既存 → npm ci はスキップ"
fi

# 2. data/（status.json・qr.svg・error_addon.log の置き場。gitignore済み。アンインストールで消える）
#    ペアリング/fabric 等の永続状態は data/ ではなく下の 2b（~/addon-data/matter-bridge/）に置く。
mkdir -p "$REPO_DIR/data"
chown "$USER_NAME:$USER_NAME" "$REPO_DIR/data"
# error_addon.log の所有権と権限を揃える（M11）。
# systemd の StandardError=append: は mode を指定できず、systemd が新規作成すると
# root:root 644 になる（status.json・qr.svg は 600 なので非対称だった）。
# unit側の ExecStartPre でも 600 を立てるが、そちらは User= 権限で走るため
# 旧版が root所有で作った既存ファイルには chmod できない。ここ（root権限）で移行させる。
touch "$REPO_DIR/data/error_addon.log"
chown "$USER_NAME:$USER_NAME" "$REPO_DIR/data/error_addon.log"
chmod 600 "$REPO_DIR/data/error_addon.log"

# data/env（本体を別機に置く構成のトークン）は在れば 600 にする（M15・H3）。
# data/ は 0755 なので、644 のままだと同一機の他ユーザからトークンが読める。
# 作りはしない（同一機運用では不在が既定）。
if [ -f "$REPO_DIR/data/env" ]; then
    chown "$USER_NAME:$USER_NAME" "$REPO_DIR/data/env"
    chmod 600 "$REPO_DIR/data/env"
    echo "==> data/env の権限をそろえた（600）"
fi

# 2b. ~/addon-data/matter-bridge/（ペアリング/fabric 等の永続状態。アンインストールしても残る）
prepare_addon_data "$USER_NAME" "$USER_HOME"

# 3. unitテンプレートのプレースホルダを実パスに置換 → 配置
#    ★%REPO% は最終の置き場所（契約2）。実行した場所（作業場所かもしれない）は書かない。
echo "==> systemd unit配置: $UNIT_DST"
sed -e "s|%REPO%|$ADDON_DIR|g" -e "s|%USER%|$USER_NAME|g" -e "s|%NODE%|$NODE_BIN|g" -e "s|%NODE_STORAGE%|$NODE_STORAGE|g" "$UNIT_SRC" > "$UNIT_TMP"
# mktemp は 600 で作るので、配置時に権限と所有者を明示する（cp だと 600 のまま置かれる）。
sudo install -m 0644 -o root -g root "$UNIT_TMP" "$UNIT_DST"
rm -f "$UNIT_TMP"

# 4. sudoers 自動配置（本体WebUIのアドオン起動/停止/再起動をNOPASSWDで許可）
#    一時ファイルに生成 → visudo -c で構文検証 → 合格時のみ配置（検証失敗なら配置せず中断）。
#    絶対パスの systemctl・matter-bridge.service 完全形（本体WebUIの呼び方に一致）・3動詞限定。
#    本体が撃つ完全形に一致させる（enable/disable は W2の恒久トグル・restart は W3の再取得後自動再起動用）:
#      systemctl enable --now  matter-bridge.service
#      systemctl disable --now matter-bridge.service
#      systemctl restart       matter-bridge.service
echo "==> sudoers生成・検証: $SUDOERS_DST"
cat > "$SUDOERS_TMP" <<SUDO
# EchoBridge Matterアドオン: 本体WebUIがアドオンを起動/停止/再起動するための最小権限。
# install.sh が visudo -c 検証を通してから配置する（手動 visudo 工程は不要）。
$USER_NAME ALL=(root) NOPASSWD: $SYSTEMCTL enable --now matter-bridge.service, $SYSTEMCTL disable --now matter-bridge.service, $SYSTEMCTL restart matter-bridge.service
SUDO
if sudo visudo -c -f "$SUDOERS_TMP" >/dev/null; then
    # install=cp相当＋権限を原子的に設定（sudoers.dは0440/root:root必須）。冪等（毎回上書き）。
    sudo install -m 0440 -o root -g root "$SUDOERS_TMP" "$SUDOERS_DST"
    rm -f "$SUDOERS_TMP"
    echo "==> sudoers配置: $SUDOERS_DST（visudo -c 合格）"
    # 旧短名を撤去（フルidへの正規化移行・存在しなければ無害）。
    if [ -e "$SUDOERS_OLD" ]; then
        sudo rm -f "$SUDOERS_OLD"
        echo "==> 旧短名sudoers撤去: $SUDOERS_OLD"
    fi
else
    rm -f "$SUDOERS_TMP"
    echo "!! sudoers構文検証(visudo -c)に失敗。配置せず中断する。" >&2
    exit 1
fi

# 5. 反映＋自動起動有効化（ここまでは常に行う）＋起動（DEFER_START=1 なら呼び出し側へ任せる）
sudo systemctl daemon-reload
sudo systemctl enable matter-bridge

if [ "$DEFER_START" = "1" ]; then
    # 契約2: 起動は呼び出し側（本体の導入ヘルパー）が、最終の置き場所へ移してから行う。
    echo "==> 起動はしない（ECHOBRIDGE_ADDON_DEFER_START=1）: unit は $ADDON_DIR を指している。移してから起動すること"
else
    # 起動確認の基準時刻マーカーは restart より前に置く（これより新しい status.json だけを
    # 「今回の起動が書いたもの」と認める）。失敗時は exit 1＝本体インストールヘルパーの
    # 自動ロールバックが発火する側へ倒す（半導入状態の袋小路を構造的に消す）。
    STARTUP_MARKER="$(mktemp "${TMPDIR:-/tmp}/matter-bridge-startmark.XXXXXX")"
    sudo systemctl restart matter-bridge
    if ! wait_for_started "$STATUS_JSON" "$STARTUP_MARKER" "$STARTUP_TIMEOUT"; then
        rm -f "$STARTUP_MARKER"
        exit 1
    fi
    rm -f "$STARTUP_MARKER"
fi

if [ "$DEFER_START" = "1" ]; then
    DONE_NOTE="インストールの準備まで完了（起動はしていない・呼び出し側が $ADDON_DIR へ移してから起動する）。"
else
    DONE_NOTE="インストール完了。"
fi
cat <<EOF

==> $DONE_NOTE
    状態:     systemctl status matter-bridge
    ログ:     journalctl -u matter-bridge -f
    異常ログ: $ADDON_DIR/data/error_addon.log（WARN以上のみ・1MB超で.oldへローテ〔稼働中も〕）
    ペアリング情報: $STORAGE_DIR（アンインストールしても残る）
    ペアリング: 本体の管理画面の「スマートホーム連携（β版）」カードに
                QRとPINが出ます（未登録のときだけ。登録済みなら出ません）
                （PINは $ADDON_DIR/data/status.json にも入ります・QRは $ADDON_DIR/data/qr.svg）

    本体と同じ機体で動かす場合、トークンの設定は不要です（本体のトークン認証が
    ON/OFF どちらでも）。本体を別の機体に置く構成のときだけ $ADDON_DIR/data/env に
    ECHOBRIDGE_URL= と ECHOBRIDGE_TOKEN= を書いて chmod 600（詳細は README）。
EOF

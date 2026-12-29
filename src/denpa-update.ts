/**
 * denpa 本体の更新。
 *
 * 用語ガイド:
 *   transient unit … unit ファイルを置かず、その場で定義して起動する
 *                    systemd の unit。終われば消えるので、ホストに常駐も
 *                    ファイルも残らない。
 *   install.sh     … denpa 公式のインストールスクリプト。もう一度流すと
 *                    最新リリースへの上げ直しになる。
 *
 * 仕組み: 既にマウントしてある system bus ソケット経由で systemd に
 * transient unit の起動を頼み、ホスト上で denpa を入れたユーザーとして
 * install.sh を流す。実行内容はここに固定してあり、画面やAPIから
 * コマンドを差し替えることはできない。
 *
 * 詳しいログは journal に残る (journalctl -u denpa-wake-denpa-update.service)。
 * 画面には成否と終了コードだけ出す。
 */

import {
  dbusSystemBusSocketPath,
  denpaUpdateHome,
  denpaUpdateUser,
  dryRun,
} from "./config.ts";
import { DbusError, MessageWriter, SystemBusConnection } from "./dbus.ts";

/** 更新用 transient unit の名前。固定して状態を追えるようにする。 */
export const denpaUpdateUnitName = "denpa-wake-denpa-update.service";

const systemdDestination = "org.freedesktop.systemd1";
const systemdObjectPath = "/org/freedesktop/systemd1";
const systemdManagerInterface = "org.freedesktop.systemd1.Manager";

/** 更新が固まったまま電源オフを止め続けないよう、30分で打ち切る。 */
const updateTimeoutMicroseconds = 30n * 60n * 1000n * 1000n;

/** 画面とAPIへ出す更新の状態。 */
export interface DenpaUpdateStatus {
  /** DENPA_UPDATE_USER が設定されていて更新機能が使えるか。 */
  configured: boolean;
  state: "idle" | "running" | "succeeded" | "failed" | "unknown";
  message: string;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  exitStatus: number | null;
}

/** このプロセスが起動した更新の記録。unit の状態と合わせて使う。 */
let lastStartedAtMs: number | null = null;
let lastFinishedAtMs: number | null = null;
let updateRunningInThisProcess = false;

/** 更新実行ユーザーの設定が妥当か。 */
export function isDenpaUpdateConfigured(): boolean {
  return /^[a-z_][a-z0-9_-]*$/.test(denpaUpdateUser);
}

/** systemd の Manager メソッドを呼ぶ小道具。 */
async function callManagerMethod(
  connection: SystemBusConnection,
  memberName: string,
  bodySignature: string,
  writeBody: ((writer: MessageWriter) => void) | null,
): Promise<unknown[]> {
  return connection.callMethod({
    destination: systemdDestination,
    objectPath: systemdObjectPath,
    interfaceName: systemdManagerInterface,
    memberName,
    bodySignature,
    writeBody,
  });
}

/** unit のオブジェクトパスを引く。無ければ null。 */
async function findUnitObjectPath(connection: SystemBusConnection): Promise<string | null> {
  try {
    const values = await callManagerMethod(connection, "GetUnit", "s", (writer) =>
      writer.writeString(denpaUpdateUnitName),
    );
    return typeof values[0] === "string" ? values[0] : null;
  } catch (error) {
    if (error instanceof DbusError && error.errorName.endsWith("NoSuchUnit")) return null;
    throw error;
  }
}

/** unit のプロパティを1つ読む。 */
async function readUnitProperty(
  connection: SystemBusConnection,
  unitObjectPath: string,
  interfaceName: string,
  propertyName: string,
): Promise<unknown> {
  const values = await connection.callMethod({
    destination: systemdDestination,
    objectPath: unitObjectPath,
    interfaceName: "org.freedesktop.DBus.Properties",
    memberName: "Get",
    bodySignature: "ss",
    writeBody: (writer) => {
      writer.writeString(interfaceName);
      writer.writeString(propertyName);
    },
  });
  const variant = values[0] as { signature: string; value: unknown } | undefined;
  return variant?.value;
}

/** unit の生の状態。 */
interface RawUnitState {
  activeState: string;
  subState: string;
  result: string;
  exitStatus: number | null;
}

/** 更新 unit の生の状態を読む。unit が無ければ null。 */
async function readRawUnitState(connection: SystemBusConnection): Promise<RawUnitState | null> {
  const unitObjectPath = await findUnitObjectPath(connection);
  if (unitObjectPath === null) return null;
  const unitInterface = "org.freedesktop.systemd1.Unit";
  const serviceInterface = "org.freedesktop.systemd1.Service";
  const [activeState, subState, result, exitStatus] = await Promise.all([
    readUnitProperty(connection, unitObjectPath, unitInterface, "ActiveState"),
    readUnitProperty(connection, unitObjectPath, unitInterface, "SubState"),
    readUnitProperty(connection, unitObjectPath, serviceInterface, "Result"),
    readUnitProperty(connection, unitObjectPath, serviceInterface, "ExecMainStatus"),
  ]);
  return {
    activeState: typeof activeState === "string" ? activeState : "",
    subState: typeof subState === "string" ? subState : "",
    result: typeof result === "string" ? result : "",
    exitStatus: typeof exitStatus === "number" ? exitStatus : null,
  };
}

/** 生の状態が「実行中」かどうか。oneshot の完了後は active/exited になる。 */
function isRunningState(rawState: RawUnitState): boolean {
  if (rawState.activeState === "activating" || rawState.activeState === "reloading") return true;
  return rawState.activeState === "active" && rawState.subState !== "exited";
}

/**
 * 更新の状態を返す。D-Bus に届かないときは unknown にして、
 * 状態API全体を落とさない。
 */
export async function getDenpaUpdateStatus(): Promise<DenpaUpdateStatus> {
  const configured = isDenpaUpdateConfigured();
  if (!configured) {
    return {
      configured,
      state: "idle",
      message: "DENPA_UPDATE_USER が未設定のため更新機能は無効です",
      startedAtMs: null,
      finishedAtMs: null,
      exitStatus: null,
    };
  }
  let connection: SystemBusConnection | null = null;
  try {
    connection = await SystemBusConnection.connect(dbusSystemBusSocketPath);
    const rawState = await readRawUnitState(connection);
    if (rawState === null) {
      updateRunningInThisProcess = false;
      return {
        configured,
        state: "idle",
        message: "更新は実行されていません",
        startedAtMs: lastStartedAtMs,
        finishedAtMs: lastFinishedAtMs,
        exitStatus: null,
      };
    }
    if (isRunningState(rawState)) {
      updateRunningInThisProcess = true;
      return {
        configured,
        state: "running",
        message: "denpaを更新中です",
        startedAtMs: lastStartedAtMs,
        finishedAtMs: null,
        exitStatus: null,
      };
    }
    updateRunningInThisProcess = false;
    if (lastStartedAtMs === null) {
      // このプロセスで開始していない完了済み unit は、前回起動時や
      // 前の更新の残り。今回の結果ではないので idle として扱う。
      return {
        configured,
        state: "idle",
        message: "更新は実行されていません",
        startedAtMs: null,
        finishedAtMs: null,
        exitStatus: null,
      };
    }
    if (lastFinishedAtMs === null) {
      lastFinishedAtMs = Date.now();
    }
    // 成功の表示は10分で消す。失敗は気づけるよう再起動まで残す。
    if (
      rawState.activeState !== "failed" &&
      rawState.result === "success" &&
      Date.now() - lastFinishedAtMs > 10 * 60 * 1000
    ) {
      return {
        configured,
        state: "idle",
        message: "更新は実行されていません",
        startedAtMs: lastStartedAtMs,
        finishedAtMs: lastFinishedAtMs,
        exitStatus: rawState.exitStatus,
      };
    }
    if (rawState.activeState === "failed" || rawState.result !== "success") {
      return {
        configured,
        state: "failed",
        message:
          `denpaの更新に失敗しました (終了コード ${rawState.exitStatus ?? "不明"})。` +
          `詳しくは journalctl -u ${denpaUpdateUnitName} を見てください`,
        startedAtMs: lastStartedAtMs,
        finishedAtMs: lastFinishedAtMs,
        exitStatus: rawState.exitStatus,
      };
    }
    return {
      configured,
      state: "succeeded",
      message: "denpaの更新が終わりました",
      startedAtMs: lastStartedAtMs,
      finishedAtMs: lastFinishedAtMs,
      exitStatus: rawState.exitStatus,
    };
  } catch (error) {
    return {
      configured,
      state: updateRunningInThisProcess ? "running" : "unknown",
      message: `更新の状態を確認できません: ${error instanceof Error ? error.message : String(error)}`,
      startedAtMs: lastStartedAtMs,
      finishedAtMs: lastFinishedAtMs,
      exitStatus: null,
    };
  } finally {
    connection?.close();
  }
}

/** 更新が実行中かどうか。自動電源オフと手動電源オフの抑止に使う。 */
export async function isDenpaUpdateRunning(): Promise<boolean> {
  if (!isDenpaUpdateConfigured()) return false;
  const status = await getDenpaUpdateStatus();
  return status.state === "running";
}

/** StartTransientUnit の本体 (ss a(sv) a(sa(sv))) を書く。 */
function writeStartTransientUnitBody(writer: MessageWriter): void {
  const shellCommand =
    "set -o pipefail; " +
    "curl -fsSL https://raw.githubusercontent.com/danything/denpa/main/install.sh | " +
    "bash -s -- --no-open";
  writer.writeString(denpaUpdateUnitName);
  writer.writeString("fail"); // 同名 unit があれば失敗させる
  writer.writeArray(8, () => {
    const writeStringProperty = (propertyName: string, propertyValue: string): void => {
      writer.writeStruct(() => {
        writer.writeString(propertyName);
        writer.writeVariant("s", 4, () => writer.writeString(propertyValue));
      });
    };
    writeStringProperty("Description", "denpa update from denpa-wake");
    writeStringProperty("Type", "oneshot");
    writeStringProperty("User", denpaUpdateUser);
    writeStringProperty("WorkingDirectory", denpaUpdateHome);
    // 終わった後も状態と終了コードを読めるよう残す。次回開始前に片付ける。
    writer.writeStruct(() => {
      writer.writeString("RemainAfterExit");
      writer.writeVariant("b", 4, () => writer.writeBoolean(true));
    });
    writer.writeStruct(() => {
      writer.writeString("TimeoutStartUSec");
      writer.writeVariant("t", 8, () => writer.writeUint64(updateTimeoutMicroseconds));
    });
    // HOME と PATH は手で流したときと同じになるよう明示する。
    writer.writeStruct(() => {
      writer.writeString("Environment");
      writer.writeVariant("as", 4, () => {
        writer.writeArray(4, () => {
          writer.writeString(`HOME=${denpaUpdateHome}`);
          writer.writeString(
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          );
        });
      });
    });
    // ExecStart: a(sasb) = [実行ファイル, 引数配列, 失敗を無視するか] の配列
    writer.writeStruct(() => {
      writer.writeString("ExecStart");
      writer.writeVariant("a(sasb)", 4, () => {
        writer.writeArray(8, () => {
          writer.writeStruct(() => {
            writer.writeString("/bin/bash");
            writer.writeArray(4, () => {
              writer.writeString("/bin/bash");
              writer.writeString("-c");
              writer.writeString(shellCommand);
            });
            writer.writeBoolean(false);
          });
        });
      });
    });
  });
  // 補助 unit の配列 a(sa(sv)) は空。
  writer.writeArray(8, () => {});
}

/** 前回の更新 unit が残っていれば片付ける。実行中なら例外にする。 */
async function clearPreviousUpdateUnit(connection: SystemBusConnection): Promise<void> {
  const rawState = await readRawUnitState(connection);
  if (rawState === null) return;
  if (isRunningState(rawState)) {
    throw new Error("denpaの更新が既に実行中です");
  }
  // 完了・失敗で残っている unit を止めて、失敗状態も消す。
  // transient unit は止めると消える。消え切るまで少し待つ。
  try {
    await callManagerMethod(connection, "StopUnit", "ss", (writer) => {
      writer.writeString(denpaUpdateUnitName);
      writer.writeString("fail");
    });
  } catch {
    // 既に消えていればそれでよい。
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const currentState = await readRawUnitState(connection);
    if (currentState === null) return;
    if (currentState.activeState === "failed") {
      try {
        await callManagerMethod(connection, "ResetFailedUnit", "s", (writer) =>
          writer.writeString(denpaUpdateUnitName),
        );
      } catch {
        // 消えていればそれでよい。
      }
      return;
    }
    if (currentState.activeState === "inactive") return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * denpa の更新を開始する。録画中かどうか等の判定は呼び出し側で行う。
 * ここでは設定・dry-run・二重実行だけを見る。
 */
export async function startDenpaUpdate(): Promise<void> {
  if (dryRun) {
    throw new Error("dry-run中なのでdenpaの更新は実行しません");
  }
  if (!isDenpaUpdateConfigured()) {
    throw new Error("DENPA_UPDATE_USER が未設定のため更新できません");
  }
  const connection = await SystemBusConnection.connect(dbusSystemBusSocketPath);
  try {
    await clearPreviousUpdateUnit(connection);
    await callManagerMethod(
      connection,
      "StartTransientUnit",
      "ssa(sv)a(sa(sv))",
      writeStartTransientUnitBody,
    );
    lastStartedAtMs = Date.now();
    lastFinishedAtMs = null;
    updateRunningInThisProcess = true;
    console.log(`denpaの更新を開始した (unit: ${denpaUpdateUnitName}, user: ${denpaUpdateUser})`);
  } finally {
    connection.close();
  }
}

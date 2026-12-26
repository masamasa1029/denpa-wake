/**
 * D-Bus クライアント (system bus 専用、必要最小限)。
 *
 * 用語ガイド:
 *   D-Bus       … Linux のプロセス間通信の仕組み。systemd は system bus 上で
 *                 org.freedesktop.systemd1 という名前で待ち受けている。
 *   system bus  … 機械全体で1つの D-Bus。ソケットは
 *                 /run/dbus/system_bus_socket で、compose でコンテナへ
 *                 マウントしてある (電源オフの logind 呼び出しと共用)。
 *   variant     … 型シグネチャと値を組にした入れ物。systemd のプロパティは
 *                 たいてい variant で受け渡しする。
 *   シグネチャ  … 引数の型を表す文字列。s=文字列、o=オブジェクトパス、
 *                 a=配列、(…)=構造体、v=variant など。
 *
 * dbus-send では StartTransientUnit の引数 a(sv) を表現しにくく、busctl は
 * Alpine イメージに入っていないため、Node.js 標準ライブラリだけで
 * メッセージの組み立てと読み取りを手書きしている。扱う型はこの用途に
 * 要るものだけに絞ってある。
 */

import net from "node:net";

/** D-Bus のエラー応答。エラー名 (例: org.freedesktop.DBus.Error.AccessDenied) を持つ。 */
export class DbusError extends Error {
  readonly errorName: string;

  constructor(errorName: string, message: string) {
    super(message);
    this.errorName = errorName;
  }
}

/**
 * D-Bus メッセージを組み立てるための書き込み器。
 * 配置 (alignment) はメッセージ先頭からの絶対位置で決まるため、
 * 常に全体の長さを見ながら詰め物を入れる。
 */
export class MessageWriter {
  private chunks: Buffer[] = [];
  private length = 0;

  /** 指定した境界に合うまでゼロ詰めする。 */
  align(boundary: number): void {
    const paddingLength = (boundary - (this.length % boundary)) % boundary;
    if (paddingLength > 0) this.writeRaw(Buffer.alloc(paddingLength));
  }

  private writeRaw(buffer: Buffer): void {
    this.chunks.push(buffer);
    this.length += buffer.length;
  }

  writeByte(value: number): void {
    this.writeRaw(Buffer.from([value]));
  }

  writeBoolean(value: boolean): void {
    this.align(4);
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value ? 1 : 0);
    this.writeRaw(buffer);
  }

  writeUint32(value: number): void {
    this.align(4);
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    this.writeRaw(buffer);
  }

  writeUint64(value: bigint): void {
    this.align(8);
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(value);
    this.writeRaw(buffer);
  }

  /** 文字列 (s) とオブジェクトパス (o) は同じ形。 */
  writeString(value: string): void {
    const encoded = Buffer.from(value, "utf8");
    this.writeUint32(encoded.length);
    this.writeRaw(encoded);
    this.writeByte(0);
  }

  /** 型シグネチャ (g)。1バイトの長さ + 本体 + 終端ゼロ。 */
  writeSignature(value: string): void {
    const encoded = Buffer.from(value, "ascii");
    this.writeByte(encoded.length);
    this.writeRaw(encoded);
    this.writeByte(0);
  }

  /**
   * 配列を書く。長さ欄には要素部分のバイト数を入れる
   * (長さ欄の直後の詰め物は数えない)。
   */
  writeArray(elementAlignment: number, writeElements: () => void): void {
    this.align(4);
    const lengthPlaceholderIndex = this.chunks.length;
    this.writeRaw(Buffer.alloc(4));
    this.align(elementAlignment);
    const elementsStartLength = this.length;
    writeElements();
    const lengthBuffer = Buffer.alloc(4);
    lengthBuffer.writeUInt32LE(this.length - elementsStartLength);
    this.chunks[lengthPlaceholderIndex] = lengthBuffer;
  }

  /** 構造体は8バイト境界に合わせる。 */
  writeStruct(writeFields: () => void): void {
    this.align(8);
    writeFields();
  }

  /** variant はシグネチャを書いてから、中身の型の境界に合わせて値を書く。 */
  writeVariant(signature: string, valueAlignment: number, writeValue: () => void): void {
    this.writeSignature(signature);
    this.align(valueAlignment);
    writeValue();
  }

  /** 組み立て途中の長さ。ヘッダの本体長を後から埋めるために使う。 */
  get currentLength(): number {
    return this.length;
  }

  /** 指定位置の4バイトを差し替える (長さ欄の後埋め用)。 */
  patchUint32(position: number, value: number): void {
    let scannedLength = 0;
    for (let index = 0; index < this.chunks.length; index += 1) {
      if (scannedLength === position) {
        const buffer = Buffer.alloc(4);
        buffer.writeUInt32LE(value);
        this.chunks[index] = buffer;
        return;
      }
      scannedLength += this.chunks[index].length;
    }
    throw new Error("差し替え位置が見つからない");
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** 型1つ分の配置境界を返す。 */
function alignmentForType(type: string): number {
  const firstCharacter = type[0];
  if (firstCharacter === "y" || firstCharacter === "g" || firstCharacter === "v") return 1;
  if (firstCharacter === "x" || firstCharacter === "t" || firstCharacter === "d") return 8;
  if (firstCharacter === "(" || firstCharacter === "{") return 8;
  return 4;
}

/** シグネチャから完全な型を1つ切り取る。 */
function takeOneType(signature: string, startIndex: number): { type: string; nextIndex: number } {
  const firstCharacter = signature[startIndex];
  if (firstCharacter === "a") {
    const element = takeOneType(signature, startIndex + 1);
    return { type: `a${element.type}`, nextIndex: element.nextIndex };
  }
  if (firstCharacter === "(" || firstCharacter === "{") {
    const closingCharacter = firstCharacter === "(" ? ")" : "}";
    let depth = 0;
    for (let index = startIndex; index < signature.length; index += 1) {
      if (signature[index] === firstCharacter) depth += 1;
      if (signature[index] === closingCharacter) {
        depth -= 1;
        if (depth === 0) {
          return { type: signature.slice(startIndex, index + 1), nextIndex: index + 1 };
        }
      }
    }
    throw new Error(`シグネチャが閉じていない: ${signature}`);
  }
  return { type: firstCharacter, nextIndex: startIndex + 1 };
}

/** 構造体や辞書項目の中身の型を並べる。 */
function splitFieldTypes(structType: string): string[] {
  const innerSignature = structType.slice(1, -1);
  const fieldTypes: string[] = [];
  let index = 0;
  while (index < innerSignature.length) {
    const taken = takeOneType(innerSignature, index);
    fieldTypes.push(taken.type);
    index = taken.nextIndex;
  }
  return fieldTypes;
}

/**
 * メッセージ本体の値を1つ読む。position はメッセージ先頭からの絶対位置。
 * 戻り値は [値, 次の位置]。
 */
function parseValue(buffer: Buffer, position: number, type: string): [unknown, number] {
  const alignPosition = (boundary: number): number =>
    position + ((boundary - (position % boundary)) % boundary);
  const firstCharacter = type[0];
  switch (firstCharacter) {
    case "y":
      return [buffer[position], position + 1];
    case "b": {
      position = alignPosition(4);
      return [buffer.readUInt32LE(position) !== 0, position + 4];
    }
    case "n": {
      position = alignPosition(4);
      return [buffer.readInt16LE(position), position + 2];
    }
    case "q": {
      position = alignPosition(4);
      return [buffer.readUInt16LE(position), position + 2];
    }
    case "i": {
      position = alignPosition(4);
      return [buffer.readInt32LE(position), position + 4];
    }
    case "u":
    case "h": {
      position = alignPosition(4);
      return [buffer.readUInt32LE(position), position + 4];
    }
    case "x": {
      position = alignPosition(8);
      return [Number(buffer.readBigInt64LE(position)), position + 8];
    }
    case "t": {
      position = alignPosition(8);
      return [Number(buffer.readBigUInt64LE(position)), position + 8];
    }
    case "d": {
      position = alignPosition(8);
      return [buffer.readDoubleLE(position), position + 8];
    }
    case "s":
    case "o": {
      position = alignPosition(4);
      const stringLength = buffer.readUInt32LE(position);
      position += 4;
      const value = buffer.toString("utf8", position, position + stringLength);
      return [value, position + stringLength + 1];
    }
    case "g": {
      const signatureLength = buffer[position];
      position += 1;
      const value = buffer.toString("ascii", position, position + signatureLength);
      return [value, position + signatureLength + 1];
    }
    case "v": {
      const [variantSignature, afterSignature] = parseValue(buffer, position, "g") as [string, number];
      const innerType = takeOneType(variantSignature, 0).type;
      const [value, nextPosition] = parseValue(buffer, afterSignature, innerType);
      return [{ signature: variantSignature, value }, nextPosition];
    }
    case "a": {
      position = alignPosition(4);
      const arrayLength = buffer.readUInt32LE(position);
      position += 4;
      const elementType = type.slice(1);
      position = alignPosition(alignmentForType(elementType));
      const arrayEndPosition = position + arrayLength;
      const elements: unknown[] = [];
      while (position < arrayEndPosition) {
        const [element, nextPosition] = parseValue(buffer, position, elementType);
        elements.push(element);
        position = nextPosition;
      }
      return [elements, arrayEndPosition];
    }
    case "(":
    case "{": {
      position = alignPosition(8);
      const fields: unknown[] = [];
      for (const fieldType of splitFieldTypes(type)) {
        const [field, nextPosition] = parseValue(buffer, position, fieldType);
        fields.push(field);
        position = nextPosition;
      }
      return [fields, position];
    }
    default:
      throw new Error(`知らない型: ${type}`);
  }
}

/** 受け取ったメッセージ1件分。 */
interface ParsedMessage {
  messageType: number;
  replySerial: number | null;
  errorName: string | null;
  bodySignature: string;
  values: unknown[];
}

/** メッセージ1件を読み解く。 */
function parseMessage(buffer: Buffer): ParsedMessage {
  const messageType = buffer[1];
  const bodyLength = buffer.readUInt32LE(4);
  const headerArrayLength = buffer.readUInt32LE(12);
  let position = 16;
  const headerEndPosition = position + headerArrayLength;
  let replySerial: number | null = null;
  let errorName: string | null = null;
  let bodySignature = "";
  while (position < headerEndPosition) {
    const [headerField, nextPosition] = parseValue(buffer, position, "(yv)") as [
      [number, { signature: string; value: unknown }],
      number,
    ];
    position = nextPosition;
    const [fieldCode, variant] = headerField;
    if (fieldCode === 5) replySerial = variant.value as number;
    if (fieldCode === 4) errorName = variant.value as string;
    if (fieldCode === 8) bodySignature = variant.value as string;
  }
  position = headerEndPosition;
  position += (8 - (position % 8)) % 8;
  const values: unknown[] = [];
  let signatureIndex = 0;
  while (signatureIndex < bodySignature.length) {
    const taken = takeOneType(bodySignature, signatureIndex);
    const [value, nextPosition] = parseValue(buffer, position, taken.type);
    values.push(value);
    position = nextPosition;
    signatureIndex = taken.nextIndex;
  }
  void bodyLength;
  return { messageType, replySerial, errorName, bodySignature, values };
}

/** ヘッダ欄1件 (コード + variant) を書く。 */
function writeHeaderField(
  writer: MessageWriter,
  fieldCode: number,
  signature: string,
  valueAlignment: number,
  writeValue: () => void,
): void {
  writer.writeStruct(() => {
    writer.writeByte(fieldCode);
    writer.writeVariant(signature, valueAlignment, writeValue);
  });
}

/** メソッド呼び出しの指定。 */
export interface MethodCall {
  destination: string;
  objectPath: string;
  interfaceName: string;
  memberName: string;
  bodySignature: string;
  writeBody: ((writer: MessageWriter) => void) | null;
}

/**
 * system bus への接続。認証 (EXTERNAL) と Hello を済ませてから使う。
 * 返事は serial で対応付ける。シグナルは読み飛ばす。
 */
export class SystemBusConnection {
  private socket: net.Socket;
  private receivedBuffer: Buffer = Buffer.alloc(0);
  private nextSerial = 1;
  private pendingReplies = new Map<
    number,
    { resolve: (message: ParsedMessage) => void; reject: (error: Error) => void }
  >();

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.receivedBuffer = Buffer.concat([this.receivedBuffer, chunk]);
      this.dispatchReceivedMessages();
    });
    socket.on("error", (error: Error) => {
      for (const pending of this.pendingReplies.values()) pending.reject(error);
      this.pendingReplies.clear();
    });
  }

  /** 受け取ったバイト列から完成したメッセージを取り出して配る。 */
  private dispatchReceivedMessages(): void {
    for (;;) {
      if (this.receivedBuffer.length < 16) return;
      const bodyLength = this.receivedBuffer.readUInt32LE(4);
      const headerArrayLength = this.receivedBuffer.readUInt32LE(12);
      let messageLength = 16 + headerArrayLength;
      messageLength += (8 - (messageLength % 8)) % 8;
      messageLength += bodyLength;
      if (this.receivedBuffer.length < messageLength) return;
      const messageBuffer = this.receivedBuffer.subarray(0, messageLength);
      this.receivedBuffer = this.receivedBuffer.subarray(messageLength);
      let parsed: ParsedMessage;
      try {
        parsed = parseMessage(messageBuffer);
      } catch {
        continue;
      }
      if ((parsed.messageType === 2 || parsed.messageType === 3) && parsed.replySerial !== null) {
        const pending = this.pendingReplies.get(parsed.replySerial);
        if (pending) {
          this.pendingReplies.delete(parsed.replySerial);
          pending.resolve(parsed);
        }
      }
    }
  }

  /** system bus へ接続して認証と Hello を済ませる。 */
  static async connect(socketPath: string): Promise<SystemBusConnection> {
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const userId = typeof process.getuid === "function" ? process.getuid() : 0;
    const userIdHex = Buffer.from(String(userId), "ascii").toString("hex");
    const authenticationReply = await new Promise<string>((resolve, reject) => {
      let receivedText = "";
      const onData = (chunk: Buffer): void => {
        receivedText += chunk.toString("ascii");
        if (receivedText.includes("\r\n")) {
          socket.removeListener("data", onData);
          resolve(receivedText);
        }
      };
      socket.on("data", onData);
      socket.once("error", reject);
      socket.write(
        Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${userIdHex}\r\n`, "ascii")]),
      );
    });
    if (!authenticationReply.startsWith("OK ")) {
      socket.destroy();
      throw new Error(`D-Bus 認証に失敗: ${authenticationReply.trim()}`);
    }
    socket.write("BEGIN\r\n");
    const connection = new SystemBusConnection(socket);
    await connection.callMethod({
      destination: "org.freedesktop.DBus",
      objectPath: "/org/freedesktop/DBus",
      interfaceName: "org.freedesktop.DBus",
      memberName: "Hello",
      bodySignature: "",
      writeBody: null,
    });
    return connection;
  }

  /** メソッドを呼んで、返事の値を返す。エラー応答は DbusError にする。 */
  async callMethod(call: MethodCall): Promise<unknown[]> {
    const serial = this.nextSerial;
    this.nextSerial += 1;
    const writer = new MessageWriter();
    writer.writeByte(0x6c); // 'l' リトルエンディアン
    writer.writeByte(1); // メソッド呼び出し
    writer.writeByte(0); // フラグなし (返事が要る)
    writer.writeByte(1); // プロトコル版
    const bodyLengthPosition = writer.currentLength;
    writer.writeUint32(0); // 本体の長さ (後で差し替え)
    writer.writeUint32(serial);
    writer.writeArray(8, () => {
      writeHeaderField(writer, 1, "o", 4, () => writer.writeString(call.objectPath));
      writeHeaderField(writer, 2, "s", 4, () => writer.writeString(call.interfaceName));
      writeHeaderField(writer, 3, "s", 4, () => writer.writeString(call.memberName));
      writeHeaderField(writer, 6, "s", 4, () => writer.writeString(call.destination));
      if (call.bodySignature !== "") {
        writeHeaderField(writer, 8, "g", 1, () => writer.writeSignature(call.bodySignature));
      }
    });
    writer.align(8);
    const bodyStartLength = writer.currentLength;
    if (call.writeBody !== null) call.writeBody(writer);
    writer.patchUint32(bodyLengthPosition, writer.currentLength - bodyStartLength);

    const replyPromise = new Promise<ParsedMessage>((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        this.pendingReplies.delete(serial);
        reject(new Error(`D-Bus 呼び出しが時間切れ: ${call.memberName}`));
      }, 10000);
      this.pendingReplies.set(serial, {
        resolve: (message) => {
          clearTimeout(timeoutTimer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timeoutTimer);
          reject(error);
        },
      });
    });
    this.socket.write(writer.toBuffer());
    const reply = await replyPromise;
    if (reply.messageType === 3) {
      const errorMessage =
        typeof reply.values[0] === "string" ? reply.values[0] : (reply.errorName ?? "不明なエラー");
      throw new DbusError(reply.errorName ?? "org.freedesktop.DBus.Error.Failed", errorMessage);
    }
    return reply.values;
  }

  close(): void {
    this.socket.end();
  }
}

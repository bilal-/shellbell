import { DatabaseSync } from "node:sqlite";
import { ANTIGRAVITY_STEP } from "../../src/conversation/antigravity.js";

/** A protobuf message from [field, value] pairs: strings, numbers or nested messages. */
export type ProtobufValue = string | number | readonly (readonly [number, ProtobufValue])[];
export function protobuf(fields: readonly (readonly [number, ProtobufValue])[]): Uint8Array {
  const out: Uint8Array[] = [];
  const varint = (value: number) => {
    const bytes: number[] = [];
    do {
      let byte = value % 128;
      value = Math.floor(value / 128);
      if (value) byte |= 0x80;
      bytes.push(byte);
    } while (value);
    out.push(Uint8Array.from(bytes));
  };
  for (const [number, value] of fields) {
    if (typeof value === "number") {
      varint(number * 8);
      varint(value);
      continue;
    }
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : protobuf(value);
    varint(number * 8 + 2);
    varint(bytes.length);
    out.push(bytes);
  }
  return Buffer.concat(out);
}

/**
 * A synthetic long Antigravity conversation shaped like a real working session: each turn is
 * one owner message, then rounds of a short reply announcing a command and the command's large
 * output, with a background-task notice now and then. Tool output is most of the bytes, as in
 * real sessions, so the newest steps' budget runs out long before the conversation does.
 */
export function writeLongAntigravity(
  path: string,
  options: { turns: number; rounds: number; output: number; from?: number },
): { steps: number; users: string[]; replies: string[] } {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB)",
  );
  const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
  const users: string[] = [];
  const replies: string[] = [];
  let idx = options.from ?? 0;
  const output = "o".repeat(options.output);
  db.exec("BEGIN");
  for (let turn = 0; turn < options.turns; turn++) {
    const user = `Owner message ${turn}`;
    users.push(user);
    insert.run(idx++, ANTIGRAVITY_STEP.user, 3, protobuf([[19, [[2, user]]]]));
    for (let round = 0; round < options.rounds; round++) {
      const reply = `Reply ${turn}.${round}`;
      replies.push(reply);
      insert.run(
        idx++,
        ANTIGRAVITY_STEP.reply,
        3,
        protobuf([
          [
            20,
            [
              [1, reply],
              [
                7,
                [
                  [1, `call_${idx}`],
                  [2, "run_command"],
                ],
              ],
            ],
          ],
        ]),
      );
      insert.run(
        idx++,
        ANTIGRAVITY_STEP.tool,
        3,
        protobuf([
          [
            140,
            [
              [
                1,
                [
                  [1, "CommandLine"],
                  [2, `make step-${idx}`],
                ],
              ],
              [2, [[1, output]]],
            ],
          ],
        ]),
      );
      if (round % 7 === 6)
        insert.run(
          idx++,
          ANTIGRAVITY_STEP.notice,
          3,
          protobuf([[114, [[2, [[1, `Task ${idx}`]]]]]]),
        );
    }
  }
  db.exec("COMMIT");
  db.close();
  return { steps: idx, users, replies };
}

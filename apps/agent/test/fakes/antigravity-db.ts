import { DatabaseSync } from "node:sqlite";
import { ANTIGRAVITY_STEP } from "../../src/conversation/antigravity.js";

/** A protobuf message from [field, value] pairs: strings, numbers or nested messages. */
export type ProtobufValue = string | number | readonly (readonly [number, ProtobufValue])[];
export function protobuf(fields: readonly (readonly [number, ProtobufValue])[]): Uint8Array {
  const out: Uint8Array[] = [];
  const varint = (number: number) => {
    const bytes: number[] = [];
    // A negative int64 is written as its 64-bit two's complement: ten bytes.
    let value = BigInt.asUintN(64, BigInt(number));
    do {
      let byte = Number(value % 128n);
      value /= 128n;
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

/**
 * One Antigravity 1.6.1 tool step, laid out as the CLI writes it: the call's ID, tool name and
 * JSON arguments under 5.4, the same arguments as a key/value list under 140.1, the output text
 * at 140.2.1 and, for a command, its exit code at 140.2.3.10.3.3. Values are synthetic.
 */
export function antigravityToolPayload(options: {
  name?: string;
  args?: Record<string, unknown>;
  /** Overrides the 140.1 list, such as an entry whose empty value proto3 leaves out. */
  list?: readonly (readonly [string, string | undefined])[];
  /** Leave the JSON arguments out, as versions before 1.6 did. */
  json?: false;
  output?: string;
  exitCode?: number;
  error?: string;
  /** A command sent to the background: its task ID, at 148.1. */
  task?: string;
  /** How the terminal's tray names that task, at 148.7, such as `cron (every 20 minutes)`. */
  taskLabel?: string;
  /** When the step was made, in Unix seconds, at 5.1.1. */
  created?: number;
  /** Subagents a `manage_subagents` result names, each its conversation and role, at 140.2.3.10.4. */
  subagents?: readonly (readonly [string, string])[];
}): Uint8Array {
  const args = options.args ?? {};
  const list =
    options.list ??
    Object.entries(args).map(
      ([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)] as const,
    );
  const call: [number, ProtobufValue][] = [[1, "call_1"]];
  if (options.name) call.push([2, options.name]);
  if (options.json !== false) call.push([3, JSON.stringify(args)]);
  const result: [number, ProtobufValue][] = [];
  if (options.output !== undefined) result.push([1, options.output]);
  if (options.exitCode !== undefined)
    result.push([
      3,
      [
        [5, "Ran"],
        [
          10,
          [
            [
              3,
              [
                [1, String(args.CommandLine ?? "")],
                [3, options.exitCode],
              ],
            ],
          ],
        ],
      ],
    ]);
  if (options.subagents)
    result.push([
      3,
      [
        [
          10,
          options.subagents.map(
            ([id, role]) =>
              [
                4,
                [
                  [1, id],
                  [2, role],
                ],
              ] as [number, ProtobufValue],
          ),
        ],
      ],
    ]);
  const fields: [number, ProtobufValue][] = [
    [
      5,
      [
        ...(options.created ? [[1, [[1, options.created]]] as [number, ProtobufValue]] : []),
        [4, call],
      ],
    ],
  ];
  if (options.task !== undefined)
    fields.push([
      148,
      [
        [1, options.task],
        [4, String(args.CommandLine ?? "")],
        ...(options.taskLabel ? [[7, options.taskLabel] as [number, ProtobufValue]] : []),
      ],
    ]);
  if (options.error !== undefined) fields.push([31, [[2, options.error]]]);
  fields.push([
    140,
    [
      ...list.map(
        ([key, value]) =>
          [
            1,
            value === undefined
              ? [[1, key]]
              : [
                  [1, key],
                  [2, value],
                ],
          ] as [number, ProtobufValue],
      ),
      ...(result.length ? [[2, result] as [number, ProtobufValue]] : []),
    ],
  ]);
  return protobuf(fields);
}

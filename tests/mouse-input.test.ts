import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MouseInput, type PointerEvent } from "../src/cli/mouse-input.js";

type InputEvent = string | PointerEvent | [number, number];

function capture(expectCursor?: () => boolean) {
  const events: InputEvent[] = [];
  const keys: Buffer[] = [];
  const input = new MouseInput({
    keys: (chunk) => {
      keys.push(chunk);
      events.push(chunk.toString("latin1"));
    },
    mouse: (event) => events.push(event),
    cursor: (row, column) => events.push([row, column]),
    ...(expectCursor ? { expectCursor } : {}),
  });
  return { input, events, keys };
}

test("dispatches SGR presses and a cursor report in keyboard byte order", () => {
  const { input, events } = capture();
  input.write(Buffer.from("a\x1b[<0;12;3M\x1b[<0;12;3mb\x1b[<68;4;5M\x1b[<65;6;7M"));
  input.write(Buffer.from("\x1b[<2;8;9M\x1b[<32;9;9M\x1b[12;34R\x1b[Ac"));
  input.close();

  assert.deepEqual(events, [
    "a", { x: 12, y: 3, kind: "click" }, "b",
    { x: 4, y: 5, kind: "up" }, { x: 6, y: 7, kind: "down" },
    { x: 8, y: 9, kind: "back" }, [12, 34], "\x1b[Ac",
  ]);
});

test("accepts reports split byte by byte and preserves arrow keys and split UTF-8", () => {
  const { input, events, keys } = capture();
  const data = Buffer.from("é🙂\x1b[1;5D\x1b[123;456R\x1b[<0;12;3M\x1bOHa");
  for (let index = 0; index < data.length; index++) input.write(data.subarray(index, index + 1));
  input.close();

  assert.deepEqual(events.filter((event) => typeof event !== "string"), [
    [123, 456], { x: 12, y: 3, kind: "click" },
  ]);
  assert.deepEqual(Buffer.concat(keys), Buffer.from("é🙂\x1b[1;5D\x1bOHa"));
});

test("passes through modified F3 when a cursor report is not expected", () => {
  let reporting = false;
  const { input, events } = capture(() => reporting);
  input.write(Buffer.from("\x1b[1;2R"));
  reporting = true;
  input.write(Buffer.from("\x1b[1;2R"));
  input.close();

  assert.deepEqual(events, ["\x1b[1;2R", [1, 2]]);
});

test("streams bracketed paste literally across split start and end markers", () => {
  const { input, events, keys } = capture();
  input.write(Buffer.from("a\x1b[20"));
  input.write(Buffer.from("0~paste \x1b[<0;12;3M \x1b[12;34R \x1b[2"));
  assert.equal(Buffer.concat(keys).toString(), "a\x1b[200~paste \x1b[<0;12;3M \x1b[12;34R ");
  input.write(Buffer.from("01~z\x1b[<0;12;3M"));
  input.close();

  assert.deepEqual(events.filter((event) => typeof event !== "string"), [{ x: 12, y: 3, kind: "click" }]);
  assert.equal(Buffer.concat(keys).toString(), "a\x1b[200~paste \x1b[<0;12;3M \x1b[12;34R \x1b[201~z");
});

test("forwards malformed reports and incomplete escapes without delaying later input", async () => {
  const { input, events, keys } = capture();
  input.write(Buffer.from("\x1b[<12345678901;2;3M\x1b[<0;x;3M\x1b[9q\x1b"));
  assert.equal(Buffer.concat(keys).toString(), "\x1b[<12345678901;2;3M\x1b[<0;x;3M\x1b[9q");
  await delay(70);
  assert.equal(events.at(-1), "\x1b");
  input.write(Buffer.from("\x1b["));
  input.close();
  assert.equal(events.at(-1), "\x1b[");
});

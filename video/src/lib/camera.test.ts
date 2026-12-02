import { test } from "node:test";
import assert from "node:assert/strict";
import { activeKeyframe, cameraAt, captionSpans, type Keyframe } from "./camera.ts";
import { timelineLines, tokenize } from "./code.ts";

test("tokenize keeps URLs plain, so a port is not coloured as a number", () => {
  const tokens = tokenize("curl -s http://dashboard.local:3030/v1/models \\");
  const url = tokens.find((t) => t.text.startsWith("http"));
  assert.deepEqual(url, { text: "http://dashboard.local:3030/v1/models", kind: "plain" });
  assert.ok(!tokens.some((t) => t.kind === "number"));
  assert.deepEqual(tokenize("zoom: 2.2").filter((t) => t.kind === "number"), [{ text: "2.2", kind: "number" }]);
});

const keys: Keyframe[] = [
  { at: 0, x: 0.2, y: 0.3, zoom: 1 },
  { at: 100, x: 0.8, y: 0.5, zoom: 4 },
  { at: 200, x: 0.8, y: 0.9, zoom: 4 },
];

test("cameraAt holds the first key before it and the last key after it", () => {
  assert.deepEqual(cameraAt(-10, keys), { x: 0.2, y: 0.3, zoom: 1 });
  assert.deepEqual(cameraAt(0, keys), { x: 0.2, y: 0.3, zoom: 1 });
  assert.deepEqual(cameraAt(500, keys), { x: 0.8, y: 0.9, zoom: 4 });
});

test("cameraAt eases position and zooms geometrically between keys", () => {
  const mid = cameraAt(50, keys);
  assert.ok(Math.abs(mid.x - 0.5) < 1e-9, `x ${mid.x}`);
  assert.ok(Math.abs(mid.y - 0.4) < 1e-9, `y ${mid.y}`);
  // Halfway between zoom 1 and 4 is 2 (the geometric mean), so the push feels even.
  assert.ok(Math.abs(mid.zoom - 2) < 1e-9, `zoom ${mid.zoom}`);
  // Ease in: a quarter of the way in time is well under a quarter of the way in x.
  assert.ok(cameraAt(25, keys).x < 0.2 + 0.6 * 0.25);
});

test("cameraAt returns a centred, unzoomed camera for no keys", () => {
  assert.deepEqual(cameraAt(10, []), { x: 0.5, y: 0.5, zoom: 1 });
});

test("activeKeyframe is the last key that has started", () => {
  assert.equal(activeKeyframe(-5, keys), 0);
  assert.equal(activeKeyframe(0, keys), 0);
  assert.equal(activeKeyframe(99, keys), 0);
  assert.equal(activeKeyframe(100, keys), 1);
  assert.equal(activeKeyframe(1000, keys), 2);
  assert.equal(activeKeyframe(10, []), 0);
});

test("captionSpans runs each caption until the next one or the end", () => {
  const withCaptions: Keyframe[] = [
    { at: 0, x: 0, y: 0, zoom: 1, caption: "One." },
    { at: 50, x: 0, y: 0, zoom: 1 },
    { at: 120, x: 0, y: 0, zoom: 2, caption: "Two." },
    { at: 200, x: 0, y: 0, zoom: 2 },
  ];
  assert.deepEqual(captionSpans(withCaptions, 270), [
    { text: "One.", from: 0, to: 120 },
    { text: "Two.", from: 120, to: 270 },
  ]);
  assert.deepEqual(captionSpans(keys, 270), []);
});

test("timelineLines finds the line where each TIMELINE entry starts", () => {
  const source = [
    'import x from "y";', //                 0
    "export const TIMELINE: Keyframe[] = [", // 1
    "  { at: 0, x: 0.5, y: 0.3, zoom: 1,", //  2
    '    caption: "First." },', //            3
    "  { at: 40, x: 0.5, y: 0.3, zoom: 1 },", // 4
    "];", //                                 5
    "const other = [{ at: 9 }];", //          6
  ].join("\n");
  assert.deepEqual(timelineLines(source), [2, 4]);
  assert.deepEqual(timelineLines("no timeline here"), []);
});

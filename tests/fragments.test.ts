import assert from "node:assert/strict";
import { test } from "node:test";
import { guardNumericComparisons } from "../src/lib/layers/fragments.ts";

// The filter OpenFreeMap Liberty's highway-shield layers use.
const shieldFilter = [
  "all",
  ["<=", ["get", "ref_length"], 6],
  ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false],
];

test("wraps a comparison of an optional property in a type check", () => {
  assert.deepEqual(guardNumericComparisons(shieldFilter), [
    "all",
    ["case", ["==", ["typeof", ["get", "ref_length"]], "number"], ["<=", ["get", "ref_length"], 6], false],
    ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false],
  ]);
});

test("handles the number on either side", () => {
  const expr = [">", 3, ["get", "rank"]];
  assert.deepEqual(guardNumericComparisons(expr), [
    "case",
    ["==", ["typeof", ["get", "rank"]], "number"],
    expr,
    false,
  ]);
});

test("leaves legacy filter syntax and non-numeric comparisons alone", () => {
  const legacy = ["<=", "ref_length", 6];
  assert.deepEqual(guardNumericComparisons(legacy), legacy);
  const zoom = ["<=", ["zoom"], 6];
  assert.deepEqual(guardNumericComparisons(zoom), zoom);
  const twoGets = ["<", ["get", "a"], ["get", "b"]];
  assert.deepEqual(guardNumericComparisons(twoGets), twoGets);
});

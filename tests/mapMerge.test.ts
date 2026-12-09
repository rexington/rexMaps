import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MapObject } from "../src/lib/objects.ts";
import { mergeObjects, reconcileAfterSave, type SaveSnapshot } from "../src/lib/mapMerge.ts";

function obj(id: string, title = id, extra: Partial<MapObject> = {}): MapObject {
  return { id, kind: "marker", title, color: "#ff0000", coords: [[-121.9, 37.3]], ...extra };
}

const ids = (objects: MapObject[]) => objects.map((o) => o.id).sort();

describe("mergeObjects", () => {
  test("keeps additions from both sides", () => {
    const base = [obj("a")];
    const { merged, conflicts } = mergeObjects(base, [...base, obj("mine")], [...base, obj("theirs")]);
    assert.deepEqual(ids(merged), ["a", "mine", "theirs"]);
    assert.equal(conflicts, 0);
  });

  test("a delete on one side wins when the other side didn't touch the object", () => {
    const base = [obj("a"), obj("b")];
    assert.deepEqual(ids(mergeObjects(base, [obj("a")], base).merged), ["a"]);
    assert.deepEqual(ids(mergeObjects(base, base, [obj("b")]).merged), ["b"]);
  });

  test("an edit beats a delete, in both directions", () => {
    const base = [obj("a")];
    const edited = [obj("a", "renamed")];
    assert.deepEqual(mergeObjects(base, [], edited).merged, edited);
    assert.deepEqual(mergeObjects(base, edited, []).merged, edited);
  });

  test("a genuine double edit keeps mine and counts a conflict", () => {
    const base = [obj("a")];
    const { merged, conflicts } = mergeObjects(base, [obj("a", "mine")], [obj("a", "theirs")]);
    assert.equal(merged[0].title, "mine");
    assert.equal(conflicts, 1);
  });

  test("the same edit on both sides is not a conflict", () => {
    const base = [obj("a")];
    const { conflicts } = mergeObjects(base, [obj("a", "same")], [obj("a", "same")]);
    assert.equal(conflicts, 0);
  });
});

describe("reconcileAfterSave", () => {
  const stack = [{ defId: "ofm-liberty" }];
  const snap = (objects: MapObject[], extra: Partial<SaveSnapshot> = {}): SaveSnapshot => ({
    session: 1,
    objects,
    stack,
    title: "Hike",
    ...extra,
  });

  test("nothing changed during the save: take the saved objects, map is clean", () => {
    const objects = [obj("a")];
    const snapshot = snap(objects);
    const saved = [obj("a"), obj("from-other-device")];
    assert.deepEqual(reconcileAfterSave(snapshot, snapshot, saved), { objects: saved, dirty: false });
  });

  test("an object added during the save is kept and the map stays dirty", () => {
    const before = [obj("a")];
    const during = [...before, obj("drawn-mid-save")];
    const saved = [obj("a"), obj("from-other-device")];
    const result = reconcileAfterSave(snap(before), snap(during), saved);
    assert.ok(result);
    assert.deepEqual(ids(result.objects), ["a", "drawn-mid-save", "from-other-device"]);
    assert.equal(result.dirty, true);
  });

  test("an edit made during the save is kept over the saved copy", () => {
    const before = [obj("a", "old")];
    const result = reconcileAfterSave(snap(before), snap([obj("a", "edited mid-save")]), before);
    assert.equal(result?.objects[0].title, "edited mid-save");
    assert.equal(result?.dirty, true);
  });

  test("a delete made during the save stays deleted", () => {
    const before = [obj("a"), obj("b")];
    const result = reconcileAfterSave(snap(before), snap([obj("a")]), before);
    assert.deepEqual(ids(result!.objects), ["a"]);
    assert.equal(result!.dirty, true);
  });

  test("a layer or title change during the save keeps the map dirty without touching objects", () => {
    const objects = [obj("a")];
    const saved = [obj("a")];
    const layerChange = reconcileAfterSave(snap(objects), snap(objects, { stack: [...stack] }), saved);
    assert.deepEqual(layerChange, { objects: saved, dirty: true });
    const rename = reconcileAfterSave(snap(objects), snap(objects, { title: "Hike 2" }), saved);
    assert.deepEqual(rename, { objects: saved, dirty: true });
  });

  test("a different map opened during the save: change nothing", () => {
    const result = reconcileAfterSave(snap([obj("a")]), snap([obj("other-map")], { session: 2 }), [obj("a")]);
    assert.equal(result, null);
  });
});

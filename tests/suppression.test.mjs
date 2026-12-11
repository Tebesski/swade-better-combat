import test from "node:test";
import assert from "node:assert/strict";
import {suppressionCosts, suppressionModes, suppressionOutcome, supportsSuppression} from "../scripts/suppressive-fire.mjs";
import {automaticHits} from "../scripts/automatic-damage.mjs";
import {MODULE_ID} from "../scripts/shared.mjs";
import {wallIntersection} from "../scripts/targeting-laser.mjs";

test("suppression uses configured RoF consumption and supports a revolver opt-in", () => {
  const weapon = {type: "weapon", system: {isRanged: true, shots: 60, rof: 3, actions: {additional: {
    low: {type: "trait", dice: 2, resourcesUsed: 5}, burst: {type: "trait", dice: 3, resourcesUsed: 9},
    damage: {type: "damage", dice: 1, resourcesUsed: 1}
  }}}};
  assert.equal(supportsSuppression(weapon), true);
  assert.deepEqual(suppressionModes(weapon), [{rof: 3, rounds: 9, action: "burst"}, {rof: 2, rounds: 5, action: "low"}]);
  weapon.system.rof = 1;
  assert.equal(supportsSuppression(weapon), false);
  weapon.getFlag = () => ({suppressiveFire: true});
  assert.equal(supportsSuppression(weapon), true);
  assert.equal(suppressionModes({system: {rof: 5}})[0].rounds, 40);
});

test("suppression resolves each ordinary trait result and critical failure", () => {
  assert.deepEqual([3, 4, 7, 8].map(total => suppressionOutcome(total, false)), ["miss", "success", "success", "raise"]);
  assert.equal(suppressionOutcome(14, true), "miss");
});

test("automatic suppression damage uses only the selected casualties", () => {
  const suppression = {selected: ["c"], results: [{uuid: "a", outcome: "miss"}, {uuid: "b", outcome: "success"},
    {uuid: "c", outcome: "raise"}, {uuid: "d", outcome: "raise"}]};
  const attack = {kind: "ranged", suppression: true};
  const hits = automaticHits({flags: {[MODULE_ID]: {suppression}}}, attack, null, uuid => ({uuid, actor: {}}));
  assert.deepEqual(hits.map(hit => [hit.token.uuid, hit.raise]), [["c", false]]);
});

test("suppression keeps each configured firing mode, including modes with the same RoF", () => {
  const weapon = {system: {rof: 3, actions: {additional: {
    burst: {name: "Three-Round Burst", type: "trait", dice: 1, resourcesUsed: 3},
    single: {name: "Single Shot", type: "trait", dice: 1, resourcesUsed: 1},
    full: {name: "Full Auto", type: "trait", dice: 3, resourcesUsed: 10}
  }}}};
  assert.deepEqual(suppressionModes(weapon).map(mode => mode.action), ["full", "burst", "single"]);
  assert.deepEqual(suppressionCosts(weapon), [3, 9, 30]);
});

test("laser-wall intersections use the finite wall segment", () => {
  const source = {x: 0, y: 10}, target = {x: 20, y: 10};
  assert.equal(wallIntersection(source, target, [5, 0, 5, 20]), 0.25);
  assert.equal(wallIntersection(source, target, [5, 12, 5, 20]), Infinity);
  assert.equal(wallIntersection(source, target, [25, 0, 25, 20]), Infinity);
});

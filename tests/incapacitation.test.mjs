import assert from "node:assert/strict";
import test from "node:test";
import {bleedingOutcome, stabilisationResult, woundApplication} from "../scripts/incapacitation.mjs";
import {injuryDuration} from "../scripts/injuries.mjs";

test("a full Wound track records overflow without increasing the stored Wounds", () => {
  assert.deepEqual(woundApplication(1, 3, 2), {value: 3, overflow: false});
  assert.deepEqual(woundApplication(1, 3, 4), {value: 3, overflow: true});
  assert.deepEqual(woundApplication(3, 3, 2), {value: 3, overflow: true});
  assert.deepEqual(woundApplication(0, 0, 1), {value: 0, overflow: true});
});

test("Incapacitation uses native Vigor outcomes and honors death protection", () => {
  assert.equal(injuryDuration({total: 2}, false), "permanent");
  assert.equal(injuryDuration({total: 4}, false), "healed");
  assert.equal(injuryDuration({total: 8}, false), "day");
  assert.equal(injuryDuration({total: 5, isCritfail: true}, false), "fatal");
  assert.equal(injuryDuration({total: 5, isCritfail: true}, true), "permanent");
});

test("Bleeding Out continues on success and stabilizes on a raise", () => {
  assert.equal(bleedingOutcome({total: 3}), "death");
  assert.equal(bleedingOutcome({total: 4}), "bleeding");
  assert.equal(bleedingOutcome({total: 8}), "stabilized");
  assert.equal(bleedingOutcome({total: 8, isCritfail: true}), "death");
});

test("stabilisation identifies all four result grades", () => {
  assert.equal(stabilisationResult({isCritfail: true, total: 8}), "critical");
  assert.equal(stabilisationResult({total: 3}), "failure");
  assert.equal(stabilisationResult({total: 4}), "success");
  assert.equal(stabilisationResult({total: 8}), "raise");
});

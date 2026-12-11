import assert from "node:assert/strict";
import test from "node:test";
import {berserkDamage, berserkStage, recklessTargets} from "../scripts/berserk.mjs";
import {forceWildAttack, selectedManeuvers} from "../scripts/maneuvers.mjs";
import {bruteThrowRange} from "../scripts/equipment.mjs";

test("Berserk uses damage-induced Shaken or Wounds that were actually suffered", () => {
  const damage = {total: 6};
  assert.ok(berserkDamage({damage, status: 1}));
  assert.ok(berserkDamage({damage, status: "shaken"}));
  assert.ok(berserkDamage({damage, wounds: {applied: 2, soaked: 1, taken: 1}}));
  assert.equal(berserkDamage({damage, status: "shaken", wounds: {applied: 2, soaked: 2, taken: 0}}), false);
  assert.equal(berserkDamage({damage, status: "shaken", flags: ["psychic-damage"]}), false);
  assert.equal(berserkDamage({damage, status: "shaken", shakenAfterDamage: false}), false);
  assert.equal(berserkDamage({status: "shaken"}), false);
  assert.deepEqual([-1, 0, 4, 5, 9, 10, 15].map(berserkStage), [0, 0, 0, 1, 1, 2, 2]);
});

test("Berserk enables one native Wild Attack and ignores incompatible Desperate Attack", () => {
  globalThis.game = {i18n: {localize: key => key}};
  const modifiers = [{label: "SWADE.WildAttack", value: 2, ignore: true},
    {label: "SWADE.DesperateAttack.4", value: 4}];
  forceWildAttack(modifiers);
  forceWildAttack(modifiers);
  assert.deepEqual(modifiers.map(mod => mod.ignore), [false, true]);
  assert.deepEqual(selectedManeuvers({modifiers}, true), ["wildAttack"]);
});

test("Reckless Abandon includes friends and foes in reach and excludes the attacker and intended targets", () => {
  const token = (uuid, data) => ({uuid, actor: {}, level: "floor", distance: 1, ...data});
  const source = token("source");
  const candidates = [source, token("intended"), token("ally", {disposition: 1}), token("enemy", {disposition: -1}),
    token("far", {distance: 2}), token("hidden", {hidden: true}), token("other-level", {level: "roof"})];
  assert.deepEqual(recklessTargets(source, new Set(["intended"]), candidates, 1, (_a, b) => b.distance).map(token => token.uuid), ["ally", "enemy"]);
});

test("Brute adds one to short throwing range and rebuilds the other bands", () => {
  assert.equal(bruteThrowRange("3/6/12"), "4/8/16");
  assert.equal(bruteThrowRange("2/4/8"), "3/6/12");
  assert.equal(bruteThrowRange("Reach +2"), "Reach +2");
});

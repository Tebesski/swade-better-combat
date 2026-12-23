import assert from "node:assert/strict";
import test from "node:test";
import {AMMUNITION_TYPE, ammoVariant, supplyProfile} from "../scripts/equipment.mjs";
import {applyShotToMagazine, shotOverrides} from "../scripts/magazine-profile.mjs";
import {ammunitionOnUse, poweredAfterDamage} from "../scripts/powered-outcomes.mjs";

test("a configured Shot overrides only its own behavior when loaded into a magazine", () => {
  const macro = {enabled: true, uuid: "Macro.shot", when: "use"};
  const effect = {enabled: true, uuid: "Item.effect", when: "wounded"};
  const ammo = (subtype, behaviors) => supplyProfile({type: AMMUNITION_TYPE, name: "Ammunition",
    system: {subtype, ammoCode: subtype}, getFlag: () => ({behaviors})});
  const rounds = ammo("loose", {macro, effect: {...effect, enabled: false}});
  const magazine = ammo("magazine", {effect, macro: {...macro, uuid: "Macro.magazine"}});
  const combined = applyShotToMagazine(magazine, {name: "Special rounds", overrides: shotOverrides({}, rounds)});
  assert.deepEqual(combined.ammoBehaviors, {
    macro: {uuid: "Macro.shot", when: "use"}, effect: {uuid: "Item.effect", when: "wounded"}
  });
  assert.notEqual(ammoVariant(ammo("loose", {macro})), ammoVariant(ammo("loose", {macro: {...macro, when: "shaken"}})));
});

test("ammo macros run once per committed attack and effects follow applied damage", async t => {
  const previous = {game: globalThis.game, foundry: globalThis.foundry};
  t.after(() => Object.assign(globalThis, previous));
  const macros = [], effects = [];
  const user = {isGM: true, isSelf: true};
  const weapon = {uuid: "Item.weapon", actor: {}, type: "weapon"};
  const target = uuid => ({uuid, actor: {isOwner: true}});
  const first = target("Token.first"), second = target("Token.second");
  const docs = new Map([[first.uuid, first], [second.uuid, second], [weapon.uuid, weapon]]);
  docs.set("Macro.shot", {documentName: "Macro", canExecute: true, execute: event => macros.push(event)});
  docs.set("Item.effect", {type: "swade-better-effects.effect", testUserPermission: () => true});
  globalThis.game = {user, modules: new Map([["swade-better-effects", {api: {applyEffectTemplate: (_effect, actor) => effects.push(actor)}}]])};
  globalThis.foundry = {utils: {fromUuidSync: uuid => docs.get(uuid), fromUuid: async uuid => docs.get(uuid)}};
  const profile = {kind: "ammo", name: "Special rounds", ammoBehaviors: {
    macro: {uuid: "Macro.shot", when: "use"}, effect: {uuid: "Item.effect", when: "wounded"}
  }};
  const attack = {id: "attack", itemUuid: weapon.uuid, profiles: [profile], targets: [first, second], ammoUsed: true};
  const message = {id: "message", author: user, flags: {"swade-better-combat": {damage: {itemUuid: weapon.uuid, profiles: [profile]}}}};
  await ammunitionOnUse({...attack, ammoUsed: false}, message);
  assert.equal(macros.length, 0);
  await ammunitionOnUse(attack, message);
  await ammunitionOnUse(attack, message);
  assert.equal(macros.length, 1);
  assert.equal(macros[0].targetToken, first);
  assert.equal(macros[0].ammunition, profile);
  assert.deepEqual(effects, []);
  await poweredAfterDamage(message, second, {wounds: 0, shaken: true, id: "shaken"});
  assert.deepEqual(effects, []);
  await poweredAfterDamage(message, second, {wounds: 1, shaken: false, id: "wound"});
  await poweredAfterDamage(message, second, {wounds: 1, shaken: false, id: "wound"});
  assert.deepEqual(effects, [second.actor]);
});

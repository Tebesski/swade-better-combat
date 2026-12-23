import assert from "node:assert/strict";
import test from "node:test";
import {gearBehaviorDocument, gearIsOn, gearUses, toggleGear, usableDamageEffects} from "../scripts/gear-toggle.mjs";
import {installSleepingShot, runSleepingShotMacro} from "../scripts/sleeping-shot.mjs";

const scope = "swade-better-combat";

test("Toggleable resolves saved embedded effects and macro UUIDs from a fresh client", async t => {
  const previous = {game: globalThis.game, CONFIG: globalThis.CONFIG, foundry: globalThis.foundry};
  t.after(() => Object.assign(globalThis, previous));
  const effect = {documentName: "ActiveEffect", testUserPermission: () => true};
  const macro = {documentName: "Macro", testUserPermission: () => true};
  const item = {isOwner: true, effects: new Map([["effect", effect]])};
  globalThis.game = {user: {}};
  globalThis.CONFIG = {ActiveEffect: {documentClass: class {
    constructor(data) { Object.assign(this, data, effect); }
  }}};
  globalThis.foundry = {utils: {async fromUuid(uuid, {relative}) {
    assert.equal(relative, item);
    return uuid === "Macro.toggle" ? macro : null;
  }}};
  assert.equal(await gearBehaviorDocument(item, ".ActiveEffect.effect", "effect"), effect);
  assert.equal(await gearBehaviorDocument(item, "Macro.toggle", "macro"), macro);
  const flame = await gearBehaviorDocument(item, ".ActiveEffect.bcFlameTemplate1", "effect");
  assert.equal(flame.name, "Flaming Blade");
  assert.equal(flame.duration.value, 5);
});

test("a usable spends one use and preserves the applied effect's duration without entering an on state", async t => {
  const previous = {game: globalThis.game, CONFIG: globalThis.CONFIG, foundry: globalThis.foundry};
  t.after(() => Object.assign(globalThis, previous));
  const config = {enabled: true, usable: true, uses: {value: 1, max: 1, rechargeUnit: "hours"},
    behaviors: [{type: "effect", uuid: ".ActiveEffect.flame"}]};
  const flags = {gearToggle: config};
  const effects = [];
  const actor = {isOwner: true, effects: []};
  const item = {isOwner: true, type: "weapon", actor, uuid: "Item.weapon", name: "Flamberge", effects,
    getFlag: (_ns, key) => flags[key], async setFlag(_ns, _key, uses) { config.uses = uses; return this; },
    async createEmbeddedDocuments(_type, entries) {
      const created = entries.map(data => ({id: "active-flame", active: true, name: data.name, start: data.start,
        duration: {...data.duration, remaining: 5}, getFlag: (ns, key) => data.flags[ns]?.[key]}));
      effects.push(...created);
      return created;
    }};
  const source = {documentName: "ActiveEffect", testUserPermission: () => true,
    toObject: () => ({name: "Flaming Blade", type: "base", disabled: true, duration: {units: "rounds", value: 5, expiry: null},
      flags: {[scope]: {usableDamage: {bonus: 4, flags: ["fire"]}}}})};
  effects.get = id => id === "flame" ? source : effects.find(effect => effect.id === id);
  globalThis.game = {user: {targets: new Set()}, time: {worldTime: 24}};
  globalThis.CONFIG = {ActiveEffect: {documentClass: {getEffectStart: () => ({time: 24, round: 2})}}};
  globalThis.foundry = {utils: {randomID: () => "first-use"}};

  assert.equal(await toggleGear(item), true);
  assert.equal(gearUses(config).value, 0);
  assert.equal(gearIsOn(item), false);
  assert.equal(effects[0].duration.value, 5);
  assert.deepEqual(effects[0].start, {time: 24, round: 2});
  assert.deepEqual(usableDamageEffects(item), [{name: "Flaming Blade", bonus: 4, flags: ["fire"]}]);
  await assert.rejects(toggleGear(item), /no uses remaining/);
  effects[0].duration.remaining = 0;
  game.time.worldTime += 3600;
  assert.deepEqual(usableDamageEffects(item), []);
  assert.equal(gearUses(config).value, 0);
});

test("Sleeping Shot requests the owner's Vigour roll and applies one hour of Incapacitated on failure", async t => {
  const previous = {game: globalThis.game, CONFIG: globalThis.CONFIG, foundry: globalThis.foundry, Hooks: globalThis.Hooks,
    ChatMessage: globalThis.ChatMessage};
  t.after(() => Object.assign(globalThis, previous));
  const requests = [];
  const gm = {id: "gm", isGM: true, isSelf: true};
  let total = 4;
  const player = {async query(key, data) { requests.push(data.messageId); return {total}; }};
  const effects = [];
  const actor = {type: "character", effects, testUserPermission: user => user === player || user === gm,
    async createEmbeddedDocuments(_type, entries) {
      effects.push(...entries.map(entry => ({...entry, getFlag: (ns, key) => entry.flags[ns][key]})));
      return entries;
    }};
  const token = {uuid: "Token.target", name: "Target", actor};
  const messages = new Map();
  globalThis.game = {user: gm, messages};
  globalThis.CONFIG = {queries: {}, ActiveEffect: {documentClass: {getEffectStart: () => ({time: 5})}}};
  globalThis.foundry = {utils: {escapeHTML: String, fromUuidSync: () => token}};
  globalThis.Hooks = {on() {}};
  globalThis.ChatMessage = {async create(data) {
    const request = data.flags[scope].sleepingShotRequest;
    const card = {...data, id: String(messages.size + 1), author: gm, getFlag: () => request,
      async setFlag(_ns, _key, outcome) { request.outcome = outcome; }};
    messages.set(card.id, card);
    return card;
  }};
  installSleepingShot();
  const resolve = (card, user) => CONFIG.queries[`${scope}.resolveSleepingShot`]({messageId: card.id}, {user});
  const resisted = await runSleepingShotMacro({targetToken: token});
  assert.match(resisted.content, /Vigour roll at TN 4/);
  await resolve(resisted, {});
  assert.deepEqual(requests, []);
  await resolve(resisted, player);
  assert.equal(effects.length, 0);
  assert.equal(resisted.getFlag().outcome, "Resisted Sleeping Shot");

  total = 3;
  const failed = await runSleepingShotMacro({targetToken: token});
  await Promise.all([resolve(failed, player), resolve(failed, player)]);
  assert.deepEqual(requests, [resisted.id, failed.id]);
  assert.equal(effects.length, 1);
  assert.deepEqual(effects[0].statuses, ["incapacitated"]);
  assert.deepEqual(effects[0].duration, {value: 1, units: "hours", expiry: null});
  assert.equal(failed.getFlag().outcome, "Incapacitated for one hour");
});

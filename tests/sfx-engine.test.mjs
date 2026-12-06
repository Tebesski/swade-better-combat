import assert from "node:assert/strict";
import {test} from "node:test";
import {attackRollShots} from "../scripts/attacks.mjs";
import {automaticHits} from "../scripts/automatic-damage.mjs";
import {installSfxEngine, suppressionSoundShots} from "../scripts/sfx-engine.mjs";
import {chooseSound, compileSoundRules, missingActorPatterns} from "../scripts/sfx-rules.mjs";
import {MODULE_ID} from "../scripts/shared.mjs";
import {playCombatSound} from "../scripts/weapon-sfx.mjs";

const sounds = triggers => triggers.map(trigger => ({trigger, src: `${trigger}.ogg`}));

test("actor names are case insensitive, validate against the index, and overlapping patterns do not weight sound selection", () => {
  const names = new Set(["goblin-chief", "ogre", "a[b]"]);
  assert.deepEqual(missingActorPatterns("Goblin-*, OGRE, A[b], Troll, *Goblin*Chief*", names), ["Troll"]);
  const rules = compileSoundRules([{actors: "Goblin-*, Goblin-Chief, *chief", sounds: sounds(["attack"])}]);
  assert.equal(rules.forActor("attack", "GOBLIN-CHIEF").length, 1);
  assert.equal(rules.forActor("attack", "Goblin-Chief")[0].src, "attack.ogg");
  assert.equal(rules.forActor("attack", "Ogre").length, 0);
  assert.equal(rules.has("turn"), false);
});

test("miss, shield, delay and Better Effects flags can be combined while other matching sounds remain eligible", () => {
  const rules = compileSoundRules([{actors: "Goblin*", sounds: [
    {trigger: "attacked", src: "miss.ogg", result: "miss"},
    {trigger: "attacked", src: "shield*.ogg", delay: 200, result: "miss", shield: "equipped",
      flags: {roll: "grapple, !disarm; grapple-strong*"}}
  ]}]).forActor("attacked", "Goblin");
  const condition = {op: "any", children: [
    {op: "all", children: [{op: "flag", source: "roll", flag: "grapple"}, {op: "not", child: {op: "flag", source: "roll", flag: "disarm"}}]},
    {op: "all", children: [{op: "flag", source: "roll", flag: "grapple-strong*"}]}
  ]};
  const testPredicate = (predicate, context) => {
    assert.deepEqual(predicate, condition);
    return context.hasRoll && context.roll.includes("grapple");
  };
  const event = {result: "miss", hasShield: () => true, flagContext: () => ({hasRoll: true, roll: ["grapple"]})};
  assert.equal(chooseSound(rules, event, testPredicate, () => 0).src, "miss.ogg");
  assert.equal(chooseSound(rules, event, testPredicate, () => .9).delay, 200);
  assert.equal(chooseSound(rules, {...event, hasShield: () => false}, testPredicate, () => .9).src, "miss.ogg");
  assert.equal(chooseSound(rules, {...event, flagContext: () => ({hasRoll: false})}, testPredicate, () => .9).src, "miss.ogg");
  assert.equal(chooseSound(rules, {...event, result: "hit"}, testPredicate), undefined);
});

function makeAttack() {
  const WildDie = class { static DENOMINATION = "w"; };
  const attack = {kind: "ranged", rof: 3, targets: [{uuid: "first", tn: 4}, {uuid: "second", tn: 4}, {uuid: "third", tn: 4}]};
  const values = [1, 3, 8, 5];
  const significantRoll = {total: 8, options: {rollType: "trait"}, terms: [{
    total: 8, rolls: values.map((total, index) => ({total, dice: [
      Object.assign(index === 3 ? new WildDie() : {}, {results: [{result: total}]})
    ]})),
    results: [{active: false, discarded: true}, {active: true}, {active: true}, {active: true}]
  }]};
  const flags = {[MODULE_ID]: {attack}};
  const message = {significantRoll, flags, getFlag: (scope, key) => flags[scope]?.[key]};
  return {attack, message};
}

test("RoF outcomes match kept dice, including the Wild Die replacement and an individual miss", () => {
  const {attack, message} = makeAttack();
  const shots = attackRollShots(message, attack);
  assert.deepEqual(attack.targets.map(target => shots(target).map(({hit, raise}) => [hit, raise])),
    [[[true, false]], [[false, false]], [[true, true]]]);
  const token = uuid => ({uuid, actor: {}});
  assert.deepEqual(automaticHits(message, attack, null, token).map(hit => [hit.token.uuid, hit.raise]),
    [["first", false], ["third", true]]);
  message.significantRoll.isCritfail = true;
  message.isCritfail = false;
  assert.equal(automaticHits(message, attack, null, token).length, 2);
  message.isCritfail = true;
  assert.deepEqual(automaticHits(message, attack, null, token), []);
  attack.targets[1].accidentalHits = [1];
  assert.deepEqual(automaticHits(message, attack, null, token).map(hit => [hit.token.uuid, hit.shot, hit.raise]),
    [["second", 1, false]]);
});

test("Suppressive Fire plays initial results once and waits for the casualty selection before playing pending results", () => {
  const results = [{uuid: "a", outcome: "miss"}, {uuid: "b", outcome: "success"},
    {uuid: "c", outcome: "raise"}, {uuid: "d", outcome: "raise"}];
  assert.deepEqual(suppressionSoundShots({selected: null, results}).map(row => row.result), ["miss", "distracted"]);
  const final = {selected: ["c"], results};
  assert.deepEqual(suppressionSoundShots(final, true).map(row => row.result), ["hit", "distracted"]);
  const attack = {kind: "ranged", suppression: true};
  assert.deepEqual(automaticHits({flags: {[MODULE_ID]: {suppression: final}}}, attack, null, uuid => ({uuid, actor: {}}))
    .map(hit => [hit.token.uuid, hit.raise]), [["c", false]]);
});

test("movement, Wounds, effects and attack hooks send one global broadcast per event from the initiating client", async () => {
  const callbacks = new Map();
  const played = [];
  const shooter = {name: "Gunner"};
  const actor = {uuid: "Actor.defender", name: "Goblin-Chief", documentName: "Actor",
    system: {wounds: {value: 0}}, appliedEffects: []};
  const targets = new Map(["first", "second", "third"].map(uuid => [uuid, {actor, uuid}]));
  const getProperty = (source, path) => source[path] ?? path.split(".").reduce((obj, key) => obj?.[key], source);
  const entries = [{actors: "Goblin-*", sounds: sounds(["wound", "effect", "incapacitated", "attacked", "moveStart", "moveEnd", "turn"])},
    {actors: "Gunner", sounds: sounds(["attack", "action"])}];
  globalThis.game = {user: {id: "local"}, settings: {get: () => entries}, modules: new Map(), scenes: new Map(), messages: new Map(),
    users: {activeGM: {isSelf: true}}};
  globalThis.CONFIG = {Item: {documentClass: class {}}};
  globalThis.foundry = {utils: {getProperty, fromUuidSync: uuid => targets.get(uuid)},
    audio: {AudioHelper: {play: (data, broadcast) => { played.push([data.src, broadcast]); }}}};
  globalThis.Hooks = {on: (hook, callback) => callbacks.set(hook, callback)};
  const fire = (hook, ...args) => callbacks.get(hook)(...args);
  installSfxEngine();

  const {message} = makeAttack();
  message.speakerActor = shooter;
  fire("createChatMessage", message, {}, "another-client");
  fire("createChatMessage", message, {}, "local");
  assert.deepEqual(played.map(([src]) => src),
    ["action.ogg", "attacked.ogg", "attack.ogg", "attacked.ogg", "attack.ogg", "attacked.ogg", "attack.ogg"]);
  assert.ok(played.every(([, global]) => global));

  played.length = 0;
  const update = {"system.wounds.value": 1}, operation = {};
  fire("preUpdateActor", actor, update, operation, "local");
  actor.system.wounds.value = 1;
  fire("updateActor", actor, update, operation, "another-client");
  fire("updateActor", actor, update, operation, "local");
  const effect = {uuid: "effect", parent: actor, active: true, statuses: new Set(["incapacitated"])};
  fire("createActiveEffect", effect, {}, "local");
  fire("updateActiveEffect", effect, {img: "different"}, {}, "local");
  fire("combatTurnChange", {started: true, combatants: new Map([["goblin", {actor}]])},
    {combatantId: "gunner", round: 1}, {combatantId: "goblin", round: 1});
  const token = targets.get("first");
  const finished = Promise.withResolvers();
  const animation = Promise.withResolvers();
  const move = {finished: finished.promise, origin: {x: 0}, passed: {waypoints: [{x: 1}]}, animation: {ended: animation.promise}};
  fire("moveToken", token, move, {}, {id: "local"});
  fire("moveToken", token, {...move, passed: {waypoints: [{x: 2}]}}, {}, {id: "local"});
  await Promise.resolve();
  finished.resolve();
  await Promise.resolve();
  assert.deepEqual(played.map(([src]) => src), ["wound.ogg", "effect.ogg", "incapacitated.ogg", "turn.ogg", "moveStart.ogg"]);
  animation.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(played.at(-1), ["moveEnd.ogg", true]);
});

test("wildcard preview and global playback share one cached lookup while broadcasting only engine playback", async () => {
  let browses = 0;
  const played = [];
  globalThis.CONFIG = {ux: {FilePicker: {browse: async () => { browses++; return {files: ["test-one.ogg", "test-two.ogg"]}; }}}};
  globalThis.foundry = {audio: {AudioHelper: {play: (data, broadcast) => { played.push([data.src, broadcast]); }}}};
  await Promise.all([playCombatSound("test-*.ogg"), playCombatSound("test-*.ogg", {broadcast: true})]);
  assert.equal(browses, 1);
  assert.deepEqual(played.map(([, global]) => global), [false, true]);
  assert.ok(played.every(([path]) => /^test-(?:one|two)\.ogg$/.test(path)));
});

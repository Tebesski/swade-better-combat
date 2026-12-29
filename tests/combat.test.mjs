import assert from "node:assert/strict";
import test from "node:test";
import {attackOutcome, attackRollShots} from "../scripts/attacks.mjs";
import {applyAutoDamageRoll, calculateDamage, canApplyDamage, damageTargets, installDamage} from "../scripts/damage.mjs";
import {attackUsesAmmo, firstTraitDieIsOne, powerState, damageOptions, usesBetterCombatAmmo} from "../scripts/equipment.mjs";
import {parseReach} from "../scripts/targeting-range.mjs";
import {automaticHits} from "../scripts/automatic-damage.mjs";
import {MODULE_ID, calledShotFor, optionalFlag} from "../scripts/shared.mjs";
import {CinematicAttachments} from "../scripts/attachment-cinematic.mjs";
import {PerspectiveCamera, Vector3} from "../scripts/vendor/three-cinematic.mjs";

test("linked damage resolves the recorded target and never falls back after that token is deleted", () => {
  const primary = {uuid: "Scene.s.Token.primary", actor: {}};
  const selected = {uuid: "Scene.s.Token.selected", actor: {}};
  const tokens = new Map([[primary.uuid, primary], [selected.uuid, selected]]);
  const previous = {foundry: globalThis.foundry, game: globalThis.game};
  globalThis.foundry = {utils: {fromUuidSync: uuid => tokens.get(uuid)}};
  globalThis.game = {user: {targets: new Set([selected])}};
  try {
    const message = {getFlag: (scope, field) => scope === "swade" && field === "targets" ? [selected]
      : field === "damage" ? {targets: [primary, primary]} : undefined};
    assert.deepEqual(damageTargets(message), [primary]);
    tokens.delete(primary.uuid);
    assert.deepEqual(damageTargets(message), []);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("cinematic pointer updates render at most once per frame and closing cancels the pending draw", () => {
  const previous = {requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame};
  let callback, draws = 0, cancelled;
  globalThis.requestAnimationFrame = schedule => { callback = schedule; return 0; };
  globalThis.cancelAnimationFrame = id => { cancelled = id; };
  try {
    const viewer = Object.create(CinematicAttachments.prototype);
    viewer.abort = new AbortController();
    viewer.renderFrame = () => { draws++; };
    viewer.draw();
    const first = callback;
    viewer.draw();
    assert.equal(callback, first);
    callback();
    assert.equal(draws, 1);
    viewer.draw();
    viewer.dispose();
    assert.equal(cancelled, 0);
    callback();
    assert.equal(draws, 1);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("right-click cancels pin placement without saving", () => {
  let contextMenu;
  const section = {addEventListener(_name, callback) { contextMenu = callback; }};
  const viewer = {stage: {closest: () => section}, abort: new AbortController(), selected: {}, press: [4, 5],
    select(row) { this.selected = row; }, savePins() { assert.fail("Cancelled placement was saved"); }};
  CinematicAttachments.prototype.bindSurface.call(viewer, {addEventListener() {}});
  let prevented = 0, stopped = 0;
  const event = {preventDefault() { prevented++; }, stopPropagation() { stopped++; }};
  contextMenu(event);
  assert.equal(viewer.selected, null);
  assert.equal(viewer.press, null);
  contextMenu(event);
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);
});

test("releasing a cinematic label only saves if its final position changed", () => {
  const handlers = {};
  const header = {addEventListener: (name, fn) => { handlers[name] = fn; }, setPointerCapture() {}};
  const row = {offsetWidth: 30, offsetHeight: 30};
  const anchor = {label: [.5, .5]};
  let saves = 0;
  CinematicAttachments.prototype.bindLabelDrag.call({
    editing: true, markers: new Map([[row, {anchor}]]), overlay: {clientWidth: 100, clientHeight: 100},
    draw() {}, savePins() { saves++; }
  }, row, header);
  const event = {pointerId: 1, button: 0, clientX: 50, clientY: 50, target: {closest: () => null}, preventDefault() {}};
  handlers.pointerdown(event);
  handlers.pointermove({...event, clientX: 60});
  handlers.pointermove(event);
  handlers.lostpointercapture(event);
  assert.equal(saves, 0);
  handlers.pointerdown(event);
  handlers.pointermove({...event, clientX: 60});
  handlers.lostpointercapture(event);
  assert.equal(saves, 1);
  assert.deepEqual(anchor.label, [.6, .5]);
});

test("moving a cinematic label updates the overlay without redrawing the model or raycasting again", () => {
  const node = () => ({style: {}, classList: {toggle() {}}});
  const row = {...node(), offsetWidth: 40, offsetHeight: 20};
  const marker = {anchor: {point: [0, 0, 0], label: [.25, .5]}, dot: node(), line: node()};
  const camera = new PerspectiveCamera(36, 1, .025, 12);
  camera.position.set(0, 0, 2);
  camera.updateMatrixWorld();
  let renders = 0, casts = 0;
  const viewer = Object.assign(Object.create(CinematicAttachments.prototype), {
    camera, overlay: {clientWidth: 300, clientHeight: 300}, markers: new Map([[row, marker]]),
    pinPoint: new Vector3(), pinDirection: new Vector3(), pinScreen: new Vector3(), modelDirty: true,
    renderer: {render() { renders++; }}, ray: {set() {}, intersectObject() { casts++; return []; }}
  });
  viewer.renderFrame();
  assert.equal(renders, 1);
  assert.equal(casts, 1);
  marker.anchor.label = [.75, .5];
  viewer.renderFrame();
  assert.match(row.style.transform, /225px/);
  assert.equal(renders, 1);
  assert.equal(casts, 1);
  camera.position.x = .2;
  camera.updateMatrixWorld();
  viewer.modelDirty = true;
  viewer.renderFrame();
  assert.equal(renders, 2);
  assert.equal(casts, 2);
});

test("automatic damage returns the committed wounds even if a post-damage integration fails", async t => {
  const previous = {game: globalThis.game, ui: globalThis.ui};
  t.after(() => Object.assign(globalThis, previous));
  const applied = {wounds: 1, shaken: true, damage: 12, state: "damaged"};
  const failure = new Error("post-damage effect refused");
  globalThis.game = {user: {isGM: true}, modules: new Map([["swade-better-effects", {api: {
    async applyAutomaticDamage(_message, _token, {onApplied}) { onApplied(applied); throw failure; }
  }}]])};
  const reported = [];
  globalThis.ui = {notifications: {error: message => reported.push(message)}};
  const message = {getFlag: () => undefined, significantRoll: {total: 12, ap: 1, options: {rollType: "damage"}}};
  const token = {actor: {uuid: "test-damage", isOwner: true, type: "npc"}};
  assert.deepEqual(await applyAutoDamageRoll(message, token), applied);
  assert.deepEqual(reported, [failure.message]);
});

test("automatic damage converts a second Shaken to a Wound and records the actual change", async t => {
  const previous = {game: globalThis.game, foundry: globalThis.foundry, CONFIG: globalThis.CONFIG, Hooks: globalThis.Hooks};
  t.after(() => Object.assign(globalThis, previous));
  globalThis.foundry = {applications: {api: {ApplicationV2: class {}, HandlebarsApplicationMixin: base => base}},
    utils: {randomID: () => "damage-id"}};
  globalThis.CONFIG = {specialStatusEffects: {DEFEATED: "dead"}};
  let immunity;
  globalThis.Hooks = {call: () => true, callAll(name, ...args) {
    if (name === "swadeBetterEffectsDamageValues") args[3].values = {
      damage: 8, ap: 0, effectiveToughness: 6, immune: !!immunity, immunity
    };
  }};
  const effects = await import("../../swade-better-effects/scripts/damage.mjs").catch(error => {
    if (error.code === "ERR_MODULE_NOT_FOUND" && error.url?.endsWith("/swade-better-effects/scripts/damage.mjs")) return null;
    throw error;
  });
  if (!effects) return t.skip("Better Effects is not installed alongside Better Combat");
  const {applyWounds} = await import("../scripts/incapacitation.mjs");
  globalThis.game = {user: {isGM: true}, settings: {get: () => false}, messages: new Map(), modules: new Map([
    ["swade-better-combat", {api: {applyWounds, canApplyDamage}}],
    ["swade-better-effects", {api: effects}]
  ])};
  const actor = {uuid: "Actor.qa", type: "npc", isOwner: true, effects: [], statuses: new Set(["shaken"]),
    system: {status: {isShaken: false}, wounds: {value: 0, max: 3}}, getFlag: () => undefined,
    async update(changes) { this.system.wounds.value = changes["system.wounds.value"]; return this; }};
  const token = {actor};
  const message = {inlineDamageResultId: "hit", significantRoll: {total: 8, ap: 0, isHeavyWeapon: false, options: {rollType: "damage"}},
    getFlag: (_scope, key) => key === "context" ? {roll: []} : undefined};
  const result = await applyAutoDamageRoll(message, token);
  assert.equal(actor.system.wounds.value, 1);
  assert.equal(result.state, "damaged");
  assert.deepEqual(result.undo.wounds, {before: 0, after: 1});

  actor.getFlag = (_scope, key) => key === "hardy";
  const resisted = await applyAutoDamageRoll(message, token);
  assert.equal(actor.system.wounds.value, 1);
  assert.equal(resisted.state, "none");

  immunity = "Heavy Armor requires a Heavy Weapon.";
  const blocked = await applyAutoDamageRoll(message, token);
  assert.equal(actor.system.wounds.value, 1);
  assert.equal(blocked.state, "none");
  assert.equal(blocked.reason, immunity);

  immunity = undefined;
  game.modules.delete("swade-better-combat");
  actor.statuses.clear();
  actor.toggleActiveEffect = async (status, {active}) => {
    if (active) actor.statuses.add(status);
    else actor.statuses.delete(status);
  };
  Hooks.call = name => name !== "swadePreCalcWounds";
  assert.equal(await effects.applyAutomaticDamage(message, token, {report: false}), undefined);
  assert.equal(actor.statuses.has("shaken"), false);
  game.modules.set("swade-targeted-damage", {active: true});
  const targeted = await effects.applyAutomaticDamage(message, token, {report: false});
  assert.equal(targeted.shaken, true);
  assert.equal(actor.system.wounds.value, 1);
});

test("disabled companion scopes preserve stored data without invoking Foundry's throwing flag getter", () => {
  globalThis.game = {getPackageScopes: () => ["world", "swade"]};
  const unavailable = {getFlag: () => assert.fail("getFlag throws for inactive scopes")};
  assert.equal(optionalFlag(unavailable, "swade-grid-inventory", "naturalWeapon"), undefined);
  assert.equal(calledShotFor(unavailable), undefined);
  const legacy = {...unavailable, flags: {"swade-better-called-shots": {shot: {id: "head"}}}};
  assert.equal(calledShotFor(legacy).id, "head");
});

test("ammunition defaults by weapon type and mixed weapons spend rounds on ranged attacks", () => {
  const weapon = (isRanged, data = {}, shots = 6) => ({
    type: "weapon", system: {isRanged, shots, currentShots: 0}, getFlag: () => data
  });
  const mixed = weapon(true, {trackAmmo: false});
  assert.equal(usesBetterCombatAmmo(mixed), true);
  assert.equal(attackUsesAmmo(mixed, "ranged"), true);
  assert.equal(attackUsesAmmo(mixed, "melee"), false);
  assert.equal(usesBetterCombatAmmo(weapon(true, {trackAmmo: true, disableAmmo: true})), false);
  assert.equal(usesBetterCombatAmmo(weapon(false)), false);
  assert.equal(attackUsesAmmo(weapon(false, {trackAmmo: true}), "melee"), true);
  assert.equal(attackUsesAmmo(weapon(true, {}, 0), "ranged"), false);
});

test("Reach uses one grid space plus the printed bonus", () => {
  for (const [text, expected] of [["Reach", 1], ["Reach+1", 2], [" reach + 2″ ", 3], ["Allonge+3", 4], ["Reachable", null], ["Reach-1", null], ["6/12/24", null]]) {
    assert.equal(parseReach(text, "Allonge"), expected, text);
  }
});

test("damage honors AP, Heavy Armor, Hardy, and the wound cap", () => {
  assert.deepEqual(calculateDamage({damage: 11, ap: 9, toughness: 9, armor: 3}), {
    effectiveToughness: 6, blocked: false, shaken: true, wounds: 1, doubleShaken: false
  });
  assert.equal(calculateDamage({damage: 20, toughness: 6, heavyArmor: true}).wounds, 0);
  assert.equal(calculateDamage({damage: 40, toughness: 6, heavyArmor: true, heavyWeapon: true, woundCap: true}).wounds, 4);
  assert.equal(calculateDamage({damage: 6, toughness: 6, shaken: true}).doubleShaken, true);
  assert.equal(calculateDamage({damage: 6, toughness: 6, shaken: true, hardy: true}).wounds, 0);
});

test("Better Combat damage honors its own veto while coexisting with Targeted Damage", () => {
  let targeted = true;
  let veto = false;
  const calls = [];
  globalThis.game = {modules: {get: () => ({active: targeted})}};
  globalThis.Hooks = {call(name) {
    calls.push(name);
    return name === "swadeBetterCombatPreApplyDamage" ? !veto : false;
  }};
  const context = {};
  assert.equal(canApplyDamage({}, context, 1, 2), true);
  assert.equal(context.betterCombat, true);
  assert.deepEqual(calls, ["swadeBetterCombatPreApplyDamage"]);
  targeted = false;
  assert.equal(canApplyDamage({}, context, 1, 2), false);
  assert.equal(calls.at(-1), "swadePreCalcWounds");
  veto = true;
  targeted = true;
  assert.equal(canApplyDamage({}, context, 1, 2), false);
});

test("standalone damage commits once per scene token when two GMs submit the same result", async () => {
  const flags = new Map();
  const message = {significantRoll: {total: 12, options: {rollType: "damage"}},
    getFlag: (_scope, key) => flags.get(key), setFlag: async (_scope, key, value) => flags.set(key, value)};
  const actor = {uuid: "Actor.victim", name: "Victim", type: "npc", isOwner: true, statuses: new Set(), items: [],
    system: {stats: {toughness: {value: 8}}, wounds: {value: 0, max: 3}},
    getFlag: () => undefined, async update(changes) { this.system.wounds.value = changes["system.wounds.value"]; return this; },
    async toggleActiveEffect(status) {
      assert.equal(this.statuses.has(status), false, "Do not recreate an existing status");
      this.statuses.add(status);
    }};
  const token = {id: "target", uuid: "Scene.first.Token.target", actor, parent: {id: "first"}};
  const other = {...token, uuid: "Scene.second.Token.target", parent: {id: "second"}};
  const gm = {id: "gm", isGM: true};
  globalThis.game = {user: gm, messages: new Map([["attack", message]]), modules: new Map(), settings: {get: () => false}};
  globalThis.foundry = {utils: {fromUuid: async uuid => uuid === token.uuid ? token : other}};
  globalThis.Hooks = {on() {}, call: () => true, callAll() {}};
  globalThis.CONFIG = {queries: {}};
  installDamage();
  const apply = CONFIG.queries["swade-better-combat.applyDamage"];
  const request = {messageId: "attack", tokenUuid: token.uuid, values: {damage: 12, ap: 0, heavyWeapon: false, soaked: 0}};
  const results = await Promise.all([apply(request, {user: gm}), apply(request, {user: {...gm, id: "gm-2"}})]);
  assert.deepEqual(results, [true, false]);
  assert.equal(actor.system.wounds.value, 1);
  assert.equal(actor.statuses.has("shaken"), true);
  assert.equal(await apply({...request, tokenUuid: other.uuid}, {user: gm}), true);
  assert.equal(await apply(request, {user: gm}), false);
  assert.equal(actor.system.wounds.value, 2);

  const blocked = {...message, getFlag: () => undefined, setFlag: async () => undefined};
  game.messages.set("blocked", blocked);
  const warnings = [];
  globalThis.ui = {notifications: {warn: warning => warnings.push(warning)}};
  const blockedRequest = {...request, messageId: "blocked"};
  const update = actor.update;
  actor.update = async () => undefined;
  await assert.rejects(apply(blockedRequest, {user: gm}), /prevented the Wound update/);
  assert.equal(warnings.length, 0);
  actor.update = update;
  assert.equal(await apply(blockedRequest, {user: gm}), true);
  assert.equal(await apply(blockedRequest, {user: gm}), false);
  assert.equal(actor.system.wounds.value, 3);
  assert.equal(warnings.length, 1);

  const noEffect = {...message, getFlag: () => undefined, setFlag: async () => assert.fail("Result did not take effect")};
  game.messages.set("no-effect", noEffect);
  actor.statuses.clear();
  actor.toggleActiveEffect = async () => true;
  await assert.rejects(apply({...request, messageId: "no-effect", values: {...request.values, damage: 8}}, {user: gm}),
    /could not update Shaken/);
});

test("a SWADE Tools damage card with a missing recorded target does not pick a token in another scene", () => {
  const token = {id: "target", actor: {}};
  globalThis.canvas = {scene: {tokens: new Map([[token.id, token]])}};
  globalThis.game = {scenes: new Map(), user: {targets: new Set([token])}};
  const message = {speaker: {scene: "deleted"}, flags: {"swade-tools": {usetarget: token.id}}, getFlag: () => undefined};
  assert.deepEqual(damageTargets(message), []);
  message.flags["swade-tools"].usetarget = "";
  assert.deepEqual(damageTargets(message), [token]);
});

test("burnout reads each trait die's first face, including discarded dice, and ignores the Wild Die", () => {
  class WildDie { results = [{result: 1}]; }
  globalThis.game = {swade: {dice: {WildDie}}};
  const roll = die => ({terms: [{rolls: [{dice: [die]}, {dice: [new WildDie()]}]}]});
  assert.equal(firstTraitDieIsOne(roll({results: [{result: 6}, {result: 1}]})), false);
  assert.equal(firstTraitDieIsOne(roll({results: [{result: 1}]})), true);
});

test("charged packs gate only their configured actions and damage profiles stack", () => {
  const data = {powered: true, actions: {burst: {cost: 2}}, pack: {charge: 1, profile: {capacity: 4}}};
  const item = {getFlag: () => data, system: {ap: 1}};
  assert.equal(powerState(item).allowed, true);
  assert.equal(powerState(item, "burst").allowed, false);
  data.actions.access = {pack: "different-pack"};
  assert.equal(powerState(item, "access").allowed, false);
  data.pack.burned = true;
  assert.equal(powerState(item).active, false);
  const pack = {name: "Pack", ap: 2, damage: "+1d6", heavy: true, flags: ["powered"]};
  const ammo = {name: "Round", ap: 1, damage: "-2", flags: ["tracer"]};
  const options = damageOptions(item, {}, [pack, ammo]);
  assert.equal(options.ap, 4);
  assert.equal(options.isHeavyWeapon, true);
  assert.deepEqual(options.effectFlags, ["powered", "tracer"]);
  assert.deepEqual(options.additionalMods.map(mod => mod.value), ["+1d6", "-2"]);
});

test("a multi-die attack tracks each kept die against the saved target number", () => {
  const roll = {total: 11, terms: [{total: 8, rolls: [{total: 8}, {total: 4}, {total: 6}],
    results: [{active: true}, {active: true}, {active: false, discarded: true}]}]};
  const message = {significantRoll: roll, getFlag: (_scope, key) => key === "attack" ? {targets: [{uuid: "target", tn: 6}]} : 0};
  assert.deepEqual(attackOutcome(message, {uuid: "target"}), {hit: true, raise: true, shots: [
    {shot: 0, hit: true, raise: true}, {shot: 1, hit: true, raise: false}
  ]});
  roll.isCritfail = true;
  assert.equal(attackOutcome(message, {uuid: "target"}).hit, false);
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
  const flagsRead = [];
  const effects = {damageFlagsFromAttack: (_context, uuid) => { flagsRead.push(uuid); }};
  assert.deepEqual(automaticHits(message, attack, effects, token).map(hit => [hit.token.uuid, hit.raise]),
    [["first", false], ["third", true]]);
  assert.deepEqual(flagsRead, ["first", "third"]);
  message.significantRoll.isCritfail = true;
  message.isCritfail = false;
  assert.equal(automaticHits(message, attack, null, token).length, 2);
  message.isCritfail = true;
  assert.deepEqual(automaticHits(message, attack, null, token), []);
  attack.targets[1].accidentalHits = [1];
  assert.deepEqual(automaticHits(message, attack, null, token).map(hit => [hit.token.uuid, hit.shot, hit.raise]),
    [["second", 1, false]]);
});

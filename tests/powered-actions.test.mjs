import assert from "node:assert/strict";
import test from "node:test";
import {legacyPoweredActions, poweredActionAvailability, poweredDamageFormula, poweredOutcomeMatches, poweredRollChanges, selectPoweredActions} from "../scripts/powered-actions.mjs";
import {runPoweredBehaviors} from "../scripts/powered-outcomes.mjs";
import {armedPoweredActions} from "../scripts/equipment.mjs";
import {openPoweredActionDescription, openSupplyView} from "../scripts/supply-view.mjs";

const rule = (id, overrides = {}) => ({id, name: id, trigger: "attack", mode: "spend", cost: 1, behaviors: [], ...overrides});
const gear = (poweredActions, overrides = {}) => ({poweredActions, pack: {charge: 5, profile: {capacity: 5, duration: 0, code: "cell"}}, ...overrides});

test("powered cards and roll requests still post with partial companion APIs", async () => {
  const previous = {game: globalThis.game, foundry: globalThis.foundry, ChatMessage: globalThis.ChatMessage};
  const power = {documentName: "Item", uuid: "Item.power", type: "power", system: {description: "A flash of light."},
    toAnchor: () => ({outerHTML: "<a>Flash</a>"}), testUserPermission: () => true};
  const messages = [];
  let lookups = 0;
  globalThis.game = {user: {id: "gm"}, modules: new Map([
    ["swade-better-templates", {api: {placeTemplate() {}}}],
    ["swade-better-effects", {api: {postApplicationRequest: () => assert.fail("Missing the request builder")}}]
  ])};
  globalThis.foundry = {
    utils: {fromUuid: async () => power, escapeHTML: String},
    applications: {ux: {TextEditor: {implementation: {enrichHTML: async value => value}}}}
  };
  globalThis.ChatMessage = {getSpeaker: () => ({}), create: async data => messages.push(data)};
  try {
    const item = {uuid: "Actor.actor.Item.gear", actor: {uuid: "Actor.actor", name: "Hero",
      getActiveTokens: () => { lookups++; return []; }}};
    await runPoweredBehaviors([rule("Pulse", {behaviors: [
      {type: "power", uuid: power.uuid}, {type: "request", trait: "Vigor"}]})], {item});
    assert.equal(lookups, 1);
    assert.equal(messages.length, 2);
    assert.match(messages[0].content, /Flash/);
    assert.doesNotMatch(messages[0].content, /Place template/);
    assert.match(messages[1].content, /Vigor/);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("powered actions add their costs, honor pack types and reserve successful attack costs", () => {
  const attack = rule("attack", {cost: 2}), timed = rule("timed", {mode: "continuous"});
  const wrongPack = rule("other", {pack: "other"}), hit = rule("hit", {cost: 2, trigger: "successful-attack"});
  const overBudget = rule("large", {cost: 2}), named = rule("special", {trigger: "action", action: "rapid", burnout: true});
  const data = gear([attack, timed, wrongPack, hit, overBudget, named]);
  const state = selectPoweredActions(data, "rapid", "attack", true);
  assert.deepEqual(state.rules, [attack, hit, named]);
  assert.equal(state.cost, 3);
  assert.equal(state.hitCost, 2);
  assert.equal(state.burnout, true);
  assert.equal(selectPoweredActions(data, "rapid", "attack", false).allowed, false);
  assert.deepEqual(selectPoweredActions({...data, automaticDisabled: true}, "rapid", "attack", true).rules, [named]);
  const cell = {...data.pack, profile: {...data.pack.profile, duration: 3600}};
  assert.deepEqual(selectPoweredActions({...data, pack: cell}, "rapid", "attack", true).rules, [attack, timed, hit, named]);
});

test("powered damage keeps Strength, applies formula changes in order, and gates outcomes after damage", () => {
  const changes = poweredRollChanges([rule("capacitor", {behaviors: [
    {type: "damage", mode: "replace", value: "@str+2d6x"}, {type: "damage", mode: "step", value: 2},
    {type: "damage", mode: "add", value: "-1d4"}, {type: "damage", mode: "raise", value: 8},
    {type: "ap", value: 2}, {type: "ap", value: 1}, {type: "heavy"}, {type: "flags", value: "Spark, Electric"}
  ]})]);
  assert.equal(poweredDamageFormula("1d4", changes), "@str+2d10x-1d4");
  assert.deepEqual([changes.ap, changes.heavy, changes.raiseDie, changes.flags], [3, true, 8, ["spark", "electric"]]);
  assert.equal(poweredOutcomeMatches({condition: "wounded"}, {shaken: true, wounds: 0}), false);
  assert.equal(poweredOutcomeMatches({condition: "shaken"}, {shaken: true, wounds: 0}), true);
  assert.equal(poweredOutcomeMatches({condition: "wounded"}, {shaken: false, wounds: 2}), true);
});

test("the builder retains existing automatic and per-action charge rules", () => {
  const item = {type: "weapon", system: {actions: {additional: {boost: {name: "Boost"}}}}};
  const actions = legacyPoweredActions(item, {powered: true, chargeTrigger: "successful-attack", chargeCost: 3,
    actions: {boost: {cost: 2, pack: "cell"}}});
  assert.deepEqual(actions.map(({trigger, cost, name, pack}) => [trigger, cost, name, pack]), [
    ["successful-attack", 3, "On successful attack", ""], ["action", 2, "Boost", "cell"]
  ]);
  const data = gear(actions);
  assert.equal(selectPoweredActions(data, "formula", "attack", true).hitCost, 3);
  assert.equal(selectPoweredActions(data, "boost", "attack", true).hitCost, 0);
  assert.equal(selectPoweredActions(data, "boost", "attack", true).cost, 2);
  assert.deepEqual(legacyPoweredActions(item, {powered: true}), []);
});

test("the manager and rolls agree on cost, compatible cells, manual toggles, and automatic priority", () => {
  const item = {type: "weapon", system: {actions: {additional: {boost: {type: "trait"}}}}};
  const burst = rule("burst", {automatic: false, cost: 3});
  const bonus = rule("bonus", {automatic: true, cost: 2});
  const named = rule("boost", {trigger: "action", action: "boost", automatic: false, cost: 1});
  const wrongCell = rule("other", {pack: "other", automatic: false});
  const changes = data => Object.fromEntries(poweredActionAvailability(item, data, true).map(action => [action.id, action.blocked]));
  const data = gear([burst, bonus, named, wrongCell]);
  assert.deepEqual(changes(data), {burst: false, bonus: true, boost: false});
  assert.deepEqual(selectPoweredActions(data, "boost", "attack", true).rules.map(rule => rule.id), ["bonus"]);
  const armed = gear([{...burst, armed: true}, bonus, named, wrongCell]);
  assert.deepEqual(changes(armed), {burst: false, bonus: true, boost: true});
  assert.deepEqual(selectPoweredActions(armed, "boost", "attack", true).rules.map(rule => rule.id), ["bonus", "burst"]);
  const depleted = gear(armed.poweredActions, {pack: {...armed.pack, charge: 2}});
  assert.deepEqual(changes(depleted), {burst: true, bonus: true, boost: true});
  assert.equal(selectPoweredActions(depleted, "formula", "attack", true).cost, 2);
});

test("only the chosen named Action spends charges and its affordability ignores other named Actions", () => {
  const item = {type: "armor", system: {actions: {additional: {activate: {type: "macro"}, release: {type: "macro"}}}}};
  const activate = rule("a", {trigger: "action", action: "activate", cost: 4});
  const release = rule("b", {trigger: "action", action: "release", automatic: false, cost: 4});
  const data = gear([activate, release]);
  assert.deepEqual(selectPoweredActions(data, null, "action", true).rules, []);
  assert.deepEqual(selectPoweredActions(data, "activate", "action", true).rules, [activate]);
  assert.equal(poweredActionAvailability(item, data, true).find(row => row.id === "b").affordable, true);
  const armed = {...release, armed: true};
  assert.deepEqual(selectPoweredActions(gear([activate, armed]), "release", "action", true).rules, [armed]);
});

test("the HUD charge summary contains only armed actions that can still be used", () => {
  const data = gear([
    rule("repulse", {name: "Repulse", description: "Push the target back.", armed: true, automatic: false}),
    rule("stun", {name: "Stun", armed: false, automatic: false, cost: 2}),
    rule("automatic", {automatic: true, armed: true, cost: 3}),
    rule("continuous", {name: "Sustain", armed: true, automatic: false, mode: "continuous", cost: 9, trigger: "damage"}),
    rule("incompatible", {armed: true, automatic: false, pack: "other"})
  ], {powered: true});
  data.pack.profile.duration = 3600;
  const item = {type: "weapon", system: {}, getFlag: (_scope, key) => key === "equipment" ? data : undefined};
  const sustain = {id: "continuous", name: "Sustain", description: "", cost: 0};
  assert.deepEqual(armedPoweredActions(item), [{id: "repulse", name: "Repulse", description: "Push the target back.", cost: 1}, sustain]);
  data.pack.charge = 3;
  assert.deepEqual(armedPoweredActions(item), [sustain]);
  data.pack.burned = true;
  assert.deepEqual(armedPoweredActions(item), []);
});

test("a second Loaded Charge click closes or cancels the existing dialog", async t => {
  let releaseDescription;
  const windows = [];
  class Dialog extends EventTarget {
    constructor(options) { super(); this.options = options; windows.push(this); }
    async render() { return this; }
    async close() { this.dispatchEvent(new Event("close")); }
  }
  const previous = {game: globalThis.game, foundry: globalThis.foundry};
  t.after(() => Object.assign(globalThis, previous));
  globalThis.game = {i18n: {localize: String}, time: {worldTime: 10}};
  globalThis.foundry = {utils: {escapeHTML: String}, applications: {api: {DialogV2: Dialog}, ux: {
    TextEditor: {implementation: {enrichHTML: () => new Promise(resolve => { releaseDescription = resolve; })}}
  }}};
  const item = {uuid: "Item.charge-dialog", type: "weapon", system: {}, getFlag: () => data};
  const data = gear([], {powered: true});
  data.pack.profile.name = "Cell";
  await openSupplyView(item, true);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].options.window.title, "Loaded charge");
  await openSupplyView({...item}, true);
  assert.equal(windows.length, 1);
  const reopened = await openSupplyView(item, true);
  assert.equal(windows.length, 2);
  await reopened.close();
  data.pack.itemData = {system: {description: "A charge."}};
  const pending = openSupplyView(item, true);
  await openSupplyView(item, true);
  releaseDescription("A charge.");
  await pending;
  assert.equal(windows.length, 2);
});

test("powered action descriptions show plain text and toggle the existing dialog", async t => {
  const windows = [];
  class Dialog extends EventTarget {
    constructor(options) { super(); this.options = options; windows.push(this); }
    async render() { return this; }
    async close() { this.dispatchEvent(new Event("close")); }
  }
  const previous = {game: globalThis.game, foundry: globalThis.foundry};
  t.after(() => Object.assign(globalThis, previous));
  globalThis.game = {i18n: {localize: String}};
  globalThis.foundry = {utils: {escapeHTML: value => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;")},
    applications: {api: {DialogV2: Dialog}}};
  const item = {uuid: "Item.powered-dialog", type: "weapon", getFlag: () => gear([rule("pulse", {name: "Pulse", description: "Line one.\n<Line two.>"})])};
  const dialog = await openPoweredActionDescription(item, "pulse");
  assert.equal(dialog.options.window.title, "Pulse");
  assert.match(dialog.options.content, /Line one\.\n&lt;Line two\.&gt;/);
  await openPoweredActionDescription({...item}, "pulse");
  assert.equal(windows.length, 1);
  const reopened = await openPoweredActionDescription(item, "pulse");
  assert.notEqual(reopened, dialog);
  await reopened.close();
  assert.equal(openPoweredActionDescription(item, "missing"), undefined);
});

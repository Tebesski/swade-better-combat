import {test} from "node:test";
import assert from "node:assert/strict";
import {installAttacks} from "../scripts/attacks.mjs";
import {darknessPenalty, installIllumination, illuminationFlags, registerIllumination, usesAutomaticIllumination, visionPenalty} from "../scripts/illumination.mjs";

test("Better Combat adopts saved world thresholds and a disabled legacy toggle", () => {
  const legacy = new Map([["swade-better-setting.illuminationEnabled", false],
    ["swade-better-setting.illumination-dim", 0.35], ["swade-better-setting.illumination-pitch", 0]]);
  const registered = new Map();
  globalThis.Hooks = {on() {}};
  globalThis.game = {settings: {
    storage: new Map([["world", {getSetting: key => legacy.has(key) ? {value: legacy.get(key)} : undefined}]]),
    register: (namespace, key, options) => registered.set(`${namespace}.${key}`, options)
  }};
  registerIllumination();
  assert.deepEqual([...registered.entries()].map(([key, options]) => [key, options.scope, options.default]), [
    ["swade-better-combat.illuminationEnabled", "world", false],
    ["swade-better-combat.illumination-dim", "world", 0.35],
    ["swade-better-combat.illumination-dark", "world", 0.8],
    ["swade-better-combat.illumination-pitch", "world", 0]
  ]);
});

test("lighting flags distinguish environmental light from the creature's actual penalty", () => {
  assert.deepEqual(illuminationFlags(0), ["bright-light"]);
  assert.deepEqual(illuminationFlags(-2), ["dim-light", "dim-light-penalty"]);
  assert.deepEqual(illuminationFlags(-4, false), ["dark-light"]);
  assert.deepEqual(illuminationFlags(-6), ["pitch-dark-light", "pitch-dark-light-penalty"]);
});

test("illumination thresholds include their boundary and retain the darkest category", () => {
  for (const [darkness, penalty] of [[0,0],[0.499,0],[0.5,-2],[0.799,-2],[0.8,-4],[0.9,-6],[1,-6]]) {
    assert.equal(darknessPenalty(darkness), penalty);
  }
});

test("active darkvision and alternative detection use the acting token and Foundry's target checks", () => {
  globalThis.canvas = {level: {id: "ground"}};
  const basicSight = {testVisibility: (_vision, mode, {tests}) => tests[0].point.x <= mode.range};
  const feelTremor = {testVisibility: (_vision, mode, {object, tests}) =>
    !!object?.grounded && tests[0].point.x <= mode.range};
  globalThis.CONFIG = {Canvas: {detectionModes: {basicSight, feelTremor}}};
  const source = {sight: {enabled: true, visionMode: "darkvision", range: 8},
    detectionModes: {basicSight: {enabled: true, range: 6}},
    object: {vision: {los: {}, blinded: {}}}};
  const target = (x, grounded = true) => ({getCenterPoint: () => ({x, y: 0}), object: {grounded}});
  assert.equal(visionPenalty({}, -6, source, target(6)), 0);
  assert.equal(visionPenalty({}, -6, source, target(7)), -6);
  source.sight.enabled = false;
  assert.equal(visionPenalty({}, -6, source, target(2)), -6);
  source.sight.enabled = true;
  source.object.vision.blinded.darkness = true;
  assert.equal(visionPenalty({}, -6, source, target(2)), -6);
  source.detectionModes.feelTremor = {enabled: true, range: 10};
  assert.equal(visionPenalty({}, -6, source, target(7)), 0);
  assert.equal(visionPenalty({}, -6, source, target(7, false)), -6);
  source.sight.visionMode = "basic";
  source.detectionModes = {};
  source.flags = {"swade-better-effects": {sense: {visor: "nightVision"}}};
  assert.equal(visionPenalty({}, -6, source, target(2)), -6);
});

test("Foundry bright and dim radii and active global illumination override ambient darkness", () => {
  const hooks = {};
  globalThis.Hooks = {on: (name, fn) => hooks[name] = fn};
  const values = {illuminationEnabled: true, "illumination-dim": 0.5, "illumination-dark": 0.8, "illumination-pitch": 0.9};
  globalThis.game = {settings: {get: (_id, key) => values[key]}};
  const scene = {id: "scene"}, actor = {};
  const token = {documentName: "Token", parent: scene, actor, getCenterPoint: () => ({x: 0, y: 0})};
  const local = {x: 0, y: 0, data: {bright: 0}};
  const global = {data: {bright: 0}};
  let light = local, darkness = 0.95, queries = 0;
  globalThis.canvas = {ready: true, scene, environment: {globalLightSource: global}, effects: {
    getDarknessLevel: () => darkness,
    testInsideLight: (_point, options) => { queries++; return !!light && options?.condition?.(light) !== false; }
  }};
  const flag = () => {
    const flags = [];
    hooks.swadeBetterEffectsDocumentFlags(token, null, flags);
    return flags[0];
  };
  installIllumination();
  assert.equal(flag(), "dim-light");
  local.data.bright = 20;
  assert.equal(flag(), "bright-light");
  local.x = 21;
  assert.equal(flag(), "dim-light");
  light = global;
  assert.equal(flag(), "dim-light");
  global.data.bright = 20;
  assert.equal(flag(), "bright-light");
  light = null;
  assert.equal(flag(), "pitch-dark-light");
  queries = 0;
  darkness = 0.6;
  assert.equal(flag(), "dim-light");
  assert.equal(queries, 1);
});
test("regional darkness yields one normal toggleable modifier, with vision mitigation and disabled fallback", () => {
  const hooks = {}, values = {illuminationEnabled:true,"illumination-dim":0.4,"illumination-dark":0.8,"illumination-pitch":0.9};
  globalThis.Hooks = {on: (name, fn) => hooks[name] = fn};
  globalThis.game = {settings:{get: (_id,key) => values[key]},user:{targets:new Set()},i18n:{localize:key=>key}};
  const catalog = Object.fromEntries(["dim","dark","pitch"].map((key,i)=>[key,{label:key,value:-2*(i+1)}]));
  globalThis.CONFIG = {SWADE:{rollModifiers:{illumination:{modifiers:catalog}}}};
  const token = {getCenterPoint:()=>({x:0,y:0}),elevation:0,regions:[]};
  const actor = {getActiveTokens:()=>[token],items:[]};
  globalThis.canvas = {ready:true,effects:{getDarknessLevel:()=>0.8,testInsideLight:()=>false}};
  installIllumination();
  const roll = mods => {
    const traitRoll = {};
    hooks.swadePreRollSkill(actor,{system:{swid:"notice"}},traitRoll,mods,{});
    return usesAutomaticIllumination(traitRoll);
  };
  let mods = [{label:"dark",value:-4}]; roll(mods);
  assert.deepEqual(mods,[{label:"dark",value:-4,ignore:false}]);
  token.regions = [{behaviors:[{type:"attackModifiers",system:{illumination:"pitch"}}]}];
  mods=[]; roll(mods); assert.equal(mods[0].value,-6);
  token.regions=[];actor.items=[{system:{swid:"low-light-vision"}}];
  mods=[{label:"dark",value:-4}];assert.equal(roll(mods),true);assert.equal(mods.length,0);
  values.illuminationEnabled=false;mods=[];assert.equal(roll(mods),false);assert.equal(mods.length,0);
  canvas.scene={id:"test"};token.parent={id:"test"};token.documentName="Token";token.actor=actor;
  let flags=[];hooks.swadeBetterEffectsDocumentFlags(token,null,flags);
  assert.deepEqual(flags,["dark-light"]);
  values.illuminationEnabled=true;actor.items=[];
  flags=[];hooks.swadeBetterEffectsDocumentFlags(token,null,flags);
  assert.deepEqual(flags,["dark-light","dark-light-penalty"]);
  canvas.effects.getDarknessLevel=()=>0;
  flags=[];hooks.swadeBetterEffectsDocumentFlags(token,null,flags);
  assert.deepEqual(flags,["bright-light"]);
});

test("a secondary target's SWADE region is counted once with automatic illumination", async () => {
  const hooks = new Map();
  globalThis.Hooks = {on(name, callback) { hooks.set(name, [...hooks.get(name) ?? [], callback]); }};
  const emit = (name, ...args) => { for (const callback of hooks.get(name)) callback(...args); };
  class TraitRoll {
    terms = [{}];
    modifiers = [];
    toMessage(data) { return data; }
  }
  const pitch = {label: "Pitch", value: -6};
  globalThis.CONFIG = {Actor: {documentClass: class {}}, Item: {documentClass: class {}},
    Dice: {TraitRoll, DamageRoll: class {}}, ChatMessage: {dataModels: {itemCard: class {}}},
    SWADE: {rollModifiers: {illumination: {modifiers: {pitch}}}}};
  globalThis.foundry = {utils: {mergeObject: (data, update) => ({...data, ...update}), randomID: () => "attack"}};
  globalThis.canvas = {ready: true, effects: {getDarknessLevel: () => 0, testInsideLight: () => false}};
  const token = (uuid, regions = []) => ({uuid, regions, actor: {}, getCenterPoint: () => ({x: 0, y: 0})});
  const first = token("bright");
  const second = token("dark", [{behaviors: [{type: "attackModifiers", system: {illumination: "pitch"}}]}]);
  const actor = {getActiveTokens: () => [first], items: []};
  const item = {type: "weapon", uuid: "weapon", system: {isRanged: true}, getFlag: () => undefined};
  const values = {"illuminationEnabled": true, "illumination-dim": 0.4, "illumination-dark": 0.8, "illumination-pitch": 0.9};
  globalThis.game = {settings: {get: (_namespace, key) => values[key]}, i18n: {localize: key => key},
    user: {targets: [first, second].map(document => ({document, actor: document.actor}))},
    swade: {itemChatCardHelper: {}, util: {getDefaultAttackModifiers: () => ({additionalMods: [],
      bestNonStackingMods: {bestIllumination: pitch}})}}};
  installIllumination();
  installAttacks();

  const attack = async () => {
    const skill = {system: {swid: "shooting"}};
    const roll = new TraitRoll();
    emit("swadeCalculateDefaultAttackMods", first, first, skill, item, true, false, [], {});
    emit("swadePreRollSkill", actor, skill, roll, roll.modifiers, {item});
    const message = await roll.toMessage({}, {create: false});
    return {penalties: roll.modifiers.map(mod => mod.value),
      targets: message.flags["swade-better-combat"].attack.targets.map(target => target.tn)};
  };
  assert.deepEqual(await attack(), {penalties: [-6], targets: [4, 4]});
  first.sight = {enabled: true, visionMode: "darkvision"};
  first.detectionModes = {basicSight: {enabled: true, range: 4}};
  first.object = {vision: {los: {}}};
  globalThis.CONFIG.Canvas = {detectionModes: {basicSight: {testVisibility: () => true}}};
  assert.deepEqual(await attack(), {penalties: [], targets: [4, 4]});
  canvas.effects.getDarknessLevel = () => 1;
  second.getCenterPoint = () => ({x: 10, y: 0});
  CONFIG.Canvas.detectionModes.basicSight.testVisibility = (_source, mode, {tests}) => tests[0].point.x <= mode.range;
  assert.deepEqual(await attack(), {penalties: [-6], targets: [-2, 4]});
  canvas.effects.getDarknessLevel = () => 0;
  values.illuminationEnabled = false;
  assert.deepEqual(await attack(), {penalties: [], targets: [4, 10]});
});

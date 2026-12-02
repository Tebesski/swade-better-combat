import {test} from "node:test";
import assert from "node:assert/strict";
import {droppedAttachmentEffects, editAttachmentEffect, installAttachmentEffectGuards, projectAttachmentEffects} from "../scripts/attachment-effects.mjs";
import {flashlightAttachment} from "../scripts/flashlight.mjs";
import {linkedAttachmentSource} from "../scripts/attachment-effect-links.mjs";

const moduleId = "swade-better-combat";
const document = data => ({...data, id: data._id, toObject: () => structuredClone(data)});

test("dropping an Effect item copies its effects without a timer or a transfer from the attachment itself", async () => {
  const {effects: [data]} = flashlightAttachment();
  Object.assign(data, {transfer: true, start: {time: 1}, duration: {value: 10}});
  const effect = Object.assign(document(data), {uuid: "Item.example.ActiveEffect.example"});
  const item = {id: "scope", effects: []};
  const template = {type: "swade-better-effects.effect", testUserPermission: () => true, effects: [effect]};
  globalThis.CONFIG = {Item: {documentClass: {fromDropData: () => template}}, ActiveEffect: {documentClass: {}}};
  globalThis.game = {user: {}};
  const [copy] = await droppedAttachmentEffects({type: "Item"}, item);
  assert.equal(copy.transfer, false);
  assert.equal(copy.start, null);
  assert.deepEqual(copy.duration, {});
  assert.deepEqual(copy.system.changes, data.system.changes);
  assert.deepEqual(copy.flags[moduleId].attachmentEffectSource, {distanceUnit: "ft", uuid: effect.uuid});
  item.effects.push(document(copy));
  assert.deepEqual(await droppedAttachmentEffects({type: "Item"}, item), []);
});

test("mounted effects use the host as parent without changing its source collection", () => {
  const effects = new Map([["native", {id: "native"}]]);
  effects.createDocument = data => ({...document(data), parent: host});
  const host = {effects};
  const saved = effects.set.bind(effects);
  effects.set = (id, effect, options) => {
    assert.equal(options.modifySource, false);
    saved(id, effect);
  };
  const light = flashlightAttachment();
  const first = {id: "one", uuid: "Actor.carrier.Item.one", effects: light.effects.map(document)};
  const second = {id: "two", uuid: "Actor.carrier.Item.two", effects: light.effects.map(document)};
  projectAttachmentEffects(host, [first, second]);
  const [a, b] = [...effects.values()].slice(1);
  assert.equal(a.parent, host);
  assert.equal(a.transfer, true);
  assert.notEqual(a.id, b.id);
  projectAttachmentEffects(host, [second]);
  assert.deepEqual([...effects.keys()], ["native", b.id]);
  class Effect { static applyChange(_target, change) { return change; } }
  globalThis.CONFIG = {ActiveEffect: {documentClass: Effect}};
  globalThis.Hooks = {on() {}};
  installAttachmentEffectGuards();
  const token = {documentName: "Token", parent: {_source: {grid: {units: "m"}}}};
  const change = {effect: effects.get(b.id), key: "light", value: b.system.changes[0].value};
  const result = Effect.applyChange(token, change);
  assert.deepEqual([result.value.dim, result.value.bright], [12.192, 6.096]);
  const gearEffect = {...b, flags: {[moduleId]: {...b.flags[moduleId], gearToggleEffect: {id: "test"}}}};
  assert.equal(Effect.applyChange(token, {...change, effect: gearEffect}).value.dim, 12.192);
  assert.equal(change.value.dim, 40);
  projectAttachmentEffects(host, []);
  assert.deepEqual([...effects.keys()], ["native"]);
});

test("existing attachment references follow their source and edit the original effect", async () => {
  const {effects: [snapshot]} = flashlightAttachment();
  const uuid = "Item.original.ActiveEffect.base";
  snapshot.flags[moduleId].attachmentEffectSource.uuid = uuid;
  const item = {type: "swade-better-effects.effect", name: "Original", documentName: "Item", effects: new Map()};
  const current = structuredClone(snapshot);
  current.system.changes[0].value.dim = 17;
  const source = Object.assign(document(current), {uuid, parent: item, isOwner: true, testUserPermission: () => true});
  item.effects.set("base", source);
  const effects = new Map();
  const carrier = {actor: {}, effects};
  effects.createDocument = data => ({...document(data), parent: carrier});
  const attachment = {id: "scope", uuid: "Actor.carrier.Item.scope", type: `${moduleId}.attachment`};
  const stored = {...document(snapshot), parent: attachment};
  attachment.effects = [stored];
  const opens = [];
  globalThis.game = {user: {}, items: new Map([["original", item]]),
    modules: new Map([["swade-better-effects", {api: {openAegis: (...args) => opens.push(args)}}]])};
  projectAttachmentEffects(carrier, [attachment]);
  const [projected] = effects.values();
  assert.equal(projected.name, "Original");
  assert.equal(projected.system.changes[0].value.dim, 17);
  assert.equal(projected.flags[moduleId].attachmentEffectSource.distanceUnit, "ft");
  assert.equal(snapshot.system.changes[0].value.dim, 40);
  await editAttachmentEffect(stored);
  await editAttachmentEffect(projected);
  assert.deepEqual(opens, [[item, source], [item, source]]);
  game.items.clear();
  projectAttachmentEffects(carrier, [attachment]);
  assert.equal([...effects.values()][0].system.changes[0].value.dim, 40);
});

test("several linked effects from the same compendium Item share one fetch", async () => {
  const itemUuid = "Compendium.test.effects.Item.audit";
  const reference = id => ({flags: {[moduleId]: {attachmentEffectSource: {uuid: itemUuid + ".ActiveEffect." + id}}}});
  const source = {documentName: "Item", effects: new Map([["a", {id: "a"}], ["b", {id: "b"}]])};
  const lookups = [];
  globalThis.game = {actors: []};
  globalThis.foundry = {utils: {async fromUuid(uuid) { lookups.push(uuid); return source; }}, applications: {instances: new Map()}};
  assert.equal(linkedAttachmentSource(reference("a")), undefined);
  assert.equal(linkedAttachmentSource(reference("b")), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lookups, [itemUuid]);
  assert.equal(linkedAttachmentSource(reference("a")).id, "a");
  assert.equal(linkedAttachmentSource(reference("b")).id, "b");
});

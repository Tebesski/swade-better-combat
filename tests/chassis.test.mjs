import assert from "node:assert/strict";
import test from "node:test";
import {ATTACHMENT_TYPE, attachmentLayout, attachmentSlots, canMount, occupiedAttachmentSpaces} from "../scripts/attachments.mjs";
import {MOD_SLOT, chassisOperating} from "../scripts/chassis.mjs";
import {powerState} from "../scripts/equipment.mjs";
import {installBookGear} from "../scripts/book-gear.mjs";

function inventory() {
  const actor = {items: []};
  actor.items.get = id => actor.items.find(item => item.id === id);
  actor.items.has = id => actor.items.some(item => item.id === id);
  const item = (id, type, flags = {}) => {
    const system = {equipStatus: 3};
    const doc = {id, uuid: `Actor.fixture.Item.${id}`, actor, type, system, _source: {system}, getFlag: (_, key) => flags[key]};
    actor.items.push(doc);
    return doc;
  };
  const mod = (id, group, spaces, options = {}, mountSlot) =>
    item(id, ATTACHMENT_TYPE, {attachment: {slot: MOD_SLOT}, chassisMod: {group, spaces, limit: 1, ...options},
      ...(mountSlot === undefined ? {} : {mountedTo: "suit", mountSlot})});
  return {actor, item, mod};
}

test("the chassis enforces shared spaces, mutually exclusive upgrades, and shoulder mounts", () => {
  const {item, mod} = inventory();
  const suit = item("suit", "armor", {chassis: {spaces: 3}});
  const basic = mod("basic", "servo", 1, {}, 0);
  const improved = mod("improved", "servo", 2);
  const mount = mod("mount", "weapon-mount", 2, {limit: 2});
  const weapon = item("weapon", "weapon");
  assert.equal(canMount(suit, improved), false);
  assert.equal(canMount(suit, improved, basic), true);
  assert.equal(canMount(suit, weapon), false);
  assert.equal(canMount(suit, mount), true);
  const installed = mod("installed", "weapon-mount", 2, {limit: 2}, 1);
  assert.equal(occupiedAttachmentSpaces([basic, installed], MOD_SLOT), 3);
  assert.equal(attachmentSlots(suit).weapon, 1);
  assert.deepEqual(attachmentLayout(suit).slots.filter(slot => slot.reserved).map(slot => slot.item.id), ["installed"]);
  assert.equal(canMount(suit, weapon), true);
});

test("a multi-space attachment reserves matching slots without displacing another attachment", () => {
  const {item} = inventory();
  const host = item("host", "weapon", {attachmentSlots: {scope: 3, muzzle: 1}});
  const wide = item("wide", ATTACHMENT_TYPE, {attachment: {slot: "scope", space: 2}});
  const oneSlot = item("small-host", "weapon", {attachmentSlots: {scope: 1, muzzle: 2}});
  assert.equal(canMount(oneSlot, wide), false);
  const fixed = item("fixed", ATTACHMENT_TYPE, {attachment: {slot: "scope"}, mountedTo: host.id, mountSlot: 1});
  assert.equal(canMount(host, wide), true);
  item("mounted-wide", ATTACHMENT_TYPE, {attachment: {slot: "scope", space: 2}, mountedTo: host.id, mountSlot: 0});
  const slots = attachmentLayout(host).slots;
  assert.deepEqual(slots.map(slot => slot.item?.id ?? null), ["mounted-wide", fixed.id, "mounted-wide", null]);
  assert.deepEqual(slots[2].reserved, {position: 2, space: 2});
  assert.equal(canMount(host, wide, fixed), false);
});

test("extended runtime changes the effective deadline while the stored battery remains unchanged", () => {
  const {item, mod} = inventory();
  const hour = 3600;
  const pack = {charge: 1, profile: {duration: 72 * hour, capacity: 1}, expiresAt: 82 * hour, readyAt: 10 * hour};
  const suit = item("suit", "armor", {chassis: {battery: {duration: 72 * hour, recharge: 6 * hour}},
    equipment: {powered: true, poweredActions: [], pack}});
  const upgrade = mod("upgrade", "power-unit", 1, {battery: {duration: 144 * hour, recharge: 10 * hour}}, 0);
  const previousGame = globalThis.game;
  try {
    globalThis.game = {time: {worldTime: 9 * hour}};
    assert.equal(powerState(suit).charging, true);
    assert.equal(chassisOperating(suit, [upgrade]), false);
    game.time.worldTime = 100 * hour;
    assert.equal(powerState(suit).pack, pack);
    assert.equal(powerState(suit).expiresAt, 154 * hour);
    assert.equal(chassisOperating(suit, [upgrade]), true);
    assert.equal(chassisOperating(suit, []), false);
    game.time.worldTime = 154 * hour;
    assert.equal(powerState(suit).expired, true);
    assert.equal(chassisOperating(suit, [upgrade]), false);
  } finally {
    globalThis.game = previousGame;
  }
});

test("example suit imports fit every copy of a repeated modification", async () => {
  const {actor, item} = inventory();
  const source = "Compendium.example.Item.panel";
  const suit = item("suit", "armor", {bookGear:{installed:[source, source, source]}});
  item("already-mounted", ATTACHMENT_TYPE, {mountedTo:suit.id, attachment:{slot:MOD_SLOT}, bookGear:{installedFrom:source}});
  const previous = {game:globalThis.game, foundry:globalThis.foundry, Hooks:globalThis.Hooks};
  let onCreate, reads = 0;
  const result = Promise.withResolvers();
  actor.createEmbeddedDocuments = async (_kind, entries) => {
    result.resolve(entries);
    return entries;
  };
  try {
    globalThis.game = {user:{id:"owner"}};
    globalThis.Hooks = {on:(_name, listener) => { onCreate = listener; }};
    globalThis.foundry = {utils:{fromUuid: async uuid => {
      assert.equal(uuid, source);
      reads++;
      return {type:ATTACHMENT_TYPE,toObject:() => ({
        _id:"pack-id",system:{quantity:1},flags:{"swade-better-combat":{bookGear:{},attachment:{slot:MOD_SLOT}}}
      })};
    }}};
    installBookGear();
    onCreate(suit, {}, "owner");
    const created = await result.promise;
    assert.equal(reads, 1);
    assert.equal(created.length, 2);
    for (const child of created) {
      assert.equal(child._id, undefined);
      assert.equal(child.flags["swade-better-combat"].mountedTo, suit.id);
      assert.equal(child.flags["swade-better-combat"].bookGear.installedFrom, source);
    }
  } finally {
    Object.assign(globalThis, previous);
  }
});

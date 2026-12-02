import assert from "node:assert/strict";
import test from "node:test";
import {canPlanTurn, installTurnActions} from "../scripts/turn-actions.mjs";

test("MAP prompts follow connected player owners and the active GM", () => {
  const gm = {id: "gm", isGM: true, active: true};
  const assistant = {id: "assistant", isGM: true, active: true};
  const player = {id: "player", isGM: false, active: true};
  const users = Object.assign([gm, assistant, player], {activeGM: gm});
  const npc = {uuid: "Actor.npc", isOwner: true, testUserPermission: () => false};
  const pc = {uuid: "Actor.pc", isOwner: true, testUserPermission: user => user === player};
  assert.equal(canPlanTurn(npc, gm, users), true);
  assert.equal(canPlanTurn(npc, assistant, users), false);
  assert.equal(canPlanTurn(pc, gm, users), false);
  assert.equal(canPlanTurn(pc, player, users), true);
  assert.equal(canPlanTurn({...npc, isOwner: false}, player, users), false);
  assert.equal(canPlanTurn(pc, {...assistant, character: pc}, users), true);
  player.active = false;
  assert.equal(canPlanTurn(pc, gm, users), true);
});

test("a rapid turn change waits for the previous MAP prompt to close", async () => {
  const hooks = new Map();
  const opening = Promise.withResolvers();
  const firstRender = Promise.withResolvers();
  const visible = new Set();
  let maxVisible = 0, count = 0;
  class DialogV2 extends EventTarget {
    constructor(options) { super(); this.options = options; }
    async render() {
      if (++count === 1) { opening.resolve(); await firstRender.promise; }
      visible.add(this);
      maxVisible = Math.max(maxVisible, visible.size);
    }
    async close() {
      await Promise.resolve();
      visible.delete(this);
      this.dispatchEvent(new Event("close"));
    }
  }
  globalThis.Hooks = {on: (name, fn) => hooks.set(name, fn)};
  const user = {id: "gm", isGM: true};
  let enabled = true;
  globalThis.game = {user, users: Object.assign([user], {activeGM: user}), settings: {get: () => enabled}};
  globalThis.foundry = {utils: {escapeHTML: text => text}, applications: {api: {DialogV2}, instances: new Map()}};
  globalThis.ui = {notifications: {error: error => assert.fail(error)}};
  installTurnActions();
  const encounter = {id: "encounter", round: 1, isActive: true, started: true};
  const advance = id => {
    encounter.combatant = {actor: {uuid: id, isOwner: true}, id, name: id};
    return hooks.get("updateCombat")(encounter, {turn: 1});
  };
  const first = advance("First");
  await opening.promise;
  const second = advance("Second");
  const third = advance("Third");
  firstRender.resolve();
  await Promise.all([first, second, third]);
  assert.equal(maxVisible, 1);
  assert.equal(count, 2);
  assert.match([...visible][0].options.content, /Third/);
  await [...visible][0].close();
  await advance("Third");
  assert.equal(visible.size, 0);
  enabled = false;
  await advance("Fourth");
  assert.equal(count, 2);
  enabled = true;
  await advance("Fifth");
  assert.equal(count, 3);
});

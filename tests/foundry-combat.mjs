import assert from "node:assert/strict";
import {createRequire} from "node:module";

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const browser = await chromium.launch({headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE, args: ["--enable-unsafe-swiftshader"]});
const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
page.setDefaultTimeout(20000);
const errors = [];
page.on("pageerror", error => errors.push(error.stack ?? error.message));
page.on("console", message => {
  if (message.type() === "error" && /swade-better-(?:combat|effects|called-shots)/.test(message.text())) errors.push(message.text());
});
const id = "swade-better-combat";
const ready = () => page.waitForFunction(() => globalThis.game?.ready && globalThis.canvas?.ready, null, {timeout: 60000});
const roll = page.locator(".swade.roll-dialog .submit-roll:not([name=extra])").last();
const resolveFromMenu = async card => {
  await card.locator(".message-header").click({button: "right"});
  await page.getByText("Resolve Damage", {exact: true}).click();
};

try {
  if (!process.env.FOUNDRY_COMBAT_QA_URL || !process.env.FOUNDRY_COMBAT_QA_WORLD) throw new Error("Specify a disposable Foundry QA world and URL.");
  await page.goto(process.env.FOUNDRY_COMBAT_QA_URL);
  const user = page.locator('select[name="userId"]');
  await user.selectOption({label: "Gamemaster"});
  await page.getByRole("button", {name: "Join Game Session", exact: true}).click();
  await ready();
  assert.equal(await page.evaluate(() => game.world.id), process.env.FOUNDRY_COMBAT_QA_WORLD);
  const integrated = process.env.FOUNDRY_COMBAT_INTEGRATION === "1";
  const audit = process.env.FOUNDRY_COMBAT_AUDIT === "1";
  const legacy = process.env.FOUNDRY_COMBAT_LEGACY === "1";
  const grid = process.env.FOUNDRY_COMBAT_GRID === "1";
  const modules = integrated ? [id, "swade-better-setting", "swade-better-effects", "swade-better-called-shots", "swade-hud"] : [id];
  modules.push("swade-sound-engine");
  if (audit) modules.push("swade-better-money", "swade-better-powers", "swade-better-subsystems", "swade-better-templates", "swade-better-usables");
  else if (integrated) modules.push("swade-better-vehicles");
  if (legacy) modules.push("swade-tools", "swade-targeted-damage");
  if (grid) modules.push("swade-grid-inventory");
  await page.evaluate(async ({modules, id}) => {
    if (!game.settings.settings.has("swade-better-setting.targetingIcon")) game.settings.register("swade-better-setting", "targetingIcon", {
      scope: "user", config: false, type: String, default: "ic_system_target_01.svg"
    });
    await game.settings.set("swade-better-setting", "targetingIcon", "ic_item_crosshair_01.svg");
    await game.settings.storage.get("world").getSetting(`${id}.targetingIcon`, game.user.id)?.delete();
    for (const [key, value, type] of [["illuminationEnabled", false, Boolean], ["illumination-dim", 0.35, Number]]) {
      if (!game.settings.settings.has(`swade-better-setting.${key}`)) {
        game.settings.register("swade-better-setting", key, {scope: "world", config: false, type, default: value});
      }
      await game.settings.set("swade-better-setting", key, value);
      await game.settings.storage.get("world").getSetting(`${id}.${key}`)?.delete();
    }
    await game.settings.set("core", "moduleConfiguration", Object.fromEntries(modules.map(id => [id, true])));
  }, {modules, id});
  await page.reload();
  await ready();
  assert.deepEqual(await page.evaluate(modules => modules.filter(id => !game.modules.get(id)?.active), modules), []);
  await page.addStyleTag({content: "#notifications, #notifications * {pointer-events:none!important}"});
  await page.locator('#sidebar-tabs [data-tab="chat"]').click();
  const illumination = await page.evaluate(async id => {
    await game.settings.sheet.render({force: true});
    return {enabled: game.settings.get(id, "illuminationEnabled"), dim: game.settings.get(id, "illumination-dim"),
      oldSettingRegistered: game.settings.settings.has("swade-better-setting.illuminationEnabled")};
  }, id);
  assert.deepEqual(illumination, {enabled: false, dim: 0.35, oldSettingRegistered: false});
  await page.locator(".better-combat-illumination-settings").waitFor({state: "attached"});
  assert.equal(await page.locator(".better-combat-illumination-settings").count(), 1);
  await page.evaluate(() => game.settings.sheet.close());
  const created = await page.evaluate(async id => {
    const api = game.modules.get(id).api;
    const flags = (key, data) => ({[id]: {[key]: data}});
    const actor = await Actor.create({name: "Better Combat QA gunner", type: "npc", items: [
      {name: "Shooting", type: "skill", system: {swid: "shooting", attribute: "agility", die: {sides: 6}}},
      {name: "QA Carbine", type: "weapon", system: {actions: {trait: "Shooting"}, range: "12/24/48", rangeType: 1, damage: "8", ap: 1, shots: 5, currentShots: 0},
        flags: flags("equipment", {trackAmmo: true, powered: true, requiresPower: true, actions: {formula: {cost: 1}}})},
      {name: "QA Armor", type: "armor", system: {armor: 2, toughness: 1, weight: 2, equipStatus: 2},
        flags: flags("equipment", {powered: true, requiresPower: true})},
      {name: "QA Cells", type: "gear", system: {quantity: 3, weight: 1, price: 20}, flags: flags("supply", {
        kind: "pack", code: "cells", capacity: 3, damage: "+2", ap: 1, armor: 2, heavy: true, flags: ["charged"]})},
      {name: "QA Tracers", type: "gear", system: {quantity: 12, weight: 0.1}, flags: flags("supply", {
        kind: "ammo", code: "tracers", attack: 1, damage: "+1", ap: 1, flags: ["tracer"]})},
      {name: "QA Standard", type: "gear", system: {quantity: 8}, flags: flags("supply", {kind: "ammo", code: "standard"})}
    ]});
    const defender = await Actor.create({name: "Better Combat QA defender", type: "npc", system: {wounds: {max: 3}, attributes: {vigor: {die: {sides: 6}}}}});
    const scene = await Scene.create({name: "Better Combat QA", width: 1200, height: 800, active: true,
      tokens: [{actorId: actor.id, name: actor.name, actorLink: true, x: 200, y: 200},
        {actorId: defender.id, name: defender.name, actorLink: true, x: 500, y: 200}]});
    await scene.view();
    while (!canvas.ready || canvas.scene.id !== scene.id) await new Promise(resolve => setTimeout(resolve, 100));
    const target = scene.tokens.contents[1];
    canvas.tokens.setTargets([target.id], {mode: "replace"});
    const weapon = actor.items.getName("QA Carbine"), armor = actor.items.getName("QA Armor"), cell = actor.items.getName("QA Cells");
    const tracer = actor.items.getName("QA Tracers"), standard = actor.items.getName("QA Standard");
    globalThis.qa = {actor, defender, scene, target, weapon, armor, cell, tracer, standard, api};
    const originalTracers = tracer.system.quantity;
    const withoutPower = armor.system.armor;
    const installWeapon = await api.servicePack(weapon, "install", cell.id);
    const installArmor = await api.servicePack(armor, "install", cell.id);
    const reload = await api.reloadAmmo(weapon, tracer.id);
    const reserve = tracer.system.quantity;
    const veto = Hooks.on("preUpdateItem", item => item.id === standard.id ? false : undefined);
    let rolledBack = false;
    try { await api.reloadAmmo(weapon, standard.id, 3); }
    catch (error) {
      rolledBack = error.message.includes("prevented the inventory update") && weapon.system.currentShots === 5
        && api.loadedAmmoInfo(weapon).name === tracer.name && standard.system.quantity === 8 && tracer.system.quantity === reserve;
    } finally { Hooks.off("preUpdateItem", veto); }
    const switchAmmo = await api.reloadAmmo(weapon, standard.id, 3);
    const returned = tracer.system.quantity === originalTracers;
    await api.reloadAmmo(weapon, tracer.id, 2);
    await weapon.sheet.render({force: true});
    return {icon: game.settings.get(id, "targetingIcon"), installWeapon, installArmor, reload, rolledBack, switchAmmo, returned,
      withoutPower, armor: armor.system.armor, quantity: cell.system.quantity, rangeKind: weapon.system.isRanged};
  }, id);
  assert.deepEqual(created, {icon: "ic_item_crosshair_01.svg", installWeapon: true, installArmor: true,
    reload: true, rolledBack: true, switchAmmo: true, returned: true, withoutPower: 0, armor: 4, quantity: 1, rangeKind: true});
  await page.locator('.sheet-body > section[data-tab="properties"] .better-combat-equipment').waitFor({state: "attached"});
  assert.equal(await page.locator('nav .better-combat-equipment').count(), 0);
  await page.evaluate(async () => { await qa.weapon.sheet.close(); });
  if (legacy) {
    await page.evaluate(() => { qa.legacyRoll = game.swadetools.item(qa.actor, qa.weapon.id); });
    await roll.waitFor();
    await page.evaluate(async () => {
      for (const app of foundry.applications.instances.values()) {
        if (app instanceof game.swade.RollDialog && app.rendered) await app.close();
      }
    });
  }
  const dark = await page.evaluate(async id => {
    await game.settings.set(id, "illuminationEnabled", true);
    const previous = qa.scene.environment.darknessLevel;
    await qa.scene.update({"environment.darknessLevel": 0.85});
    let modifiers = [];
    const observer = Hooks.on("swadePreRollSkill", (_actor, _skill, _roll, mods) => { modifiers = mods; });
    try {
      await qa.actor.rollSkill(qa.actor.items.getName("Shooting").id, {suppressChat: true});
      const label = game.i18n.localize("SWADE.Illumination.Dark");
      return modifiers.filter(mod => mod.label === label).map(mod => Number(mod.value));
    } finally {
      Hooks.off("swadePreRollSkill", observer);
      await qa.scene.update({"environment.darknessLevel": previous});
      await game.settings.set(id, "illuminationEnabled", false);
    }
  }, id);
  assert.deepEqual(dark, [-4]);

  await page.evaluate(() => {
    CONFIG.Dice.randomUniform = () => .58;
    qa.pending = game.swade.itemChatCardHelper.handleAction(qa.weapon, qa.actor, "formula",
      {additionalMods: [{label: "The Drop", value: 4}]});
  });
  await roll.click();
  const attack = await page.evaluate(async id => {
    const attack = await qa.pending;
    qa.attack = game.messages.get(attack.messageId);
    const flags = qa.attack.getFlag(id, "attack");
    return {flags, outcome: qa.api.attackOutcome(qa.attack, qa.target), ammo: qa.weapon.system.currentShots,
      charge: qa.weapon.getFlag(id, "equipment").pack.charge};
  }, id);
  assert.equal(attack.outcome.hit, true);
  assert.deepEqual(attack.flags.maneuvers, ["theDrop"]);
  assert.equal(attack.ammo, 1);
  assert.equal(attack.charge, 2);
  const attackCard = page.locator(`.chat-message[data-message-id="${await page.evaluate(() => qa.attack.id)}"]`).first();
  if (legacy) {
    const tools = attackCard.locator(".better-combat-tools-toolbar");
    for (const action of ["editroll", "raisecalc", "retarget", "freereroll", "bennyrerroll"]) {
      await tools.locator(`.swadetools-${action}`).waitFor({state: "visible"});
    }
    assert.equal(await attackCard.locator("footer.roll-interaction").isVisible(), false);
    await tools.locator(".swadetools-freereroll").click();
    const rerolled = mode => page.waitForFunction(({id, mode}) => game.messages.contents.some(message =>
      message.getFlag(id, "attack")?.itemUuid === qa.weapon.uuid && message.significantRoll?.rerollMode === mode), {id, mode});
    await rerolled("free");
    const gmBennies = await page.evaluate(async () => {
      const previous = game.user.bennies;
      await game.user.setFlag("swade", "bennies", 2);
      return previous;
    });
    await tools.locator(".swadetools-bennyrerroll").click();
    await rerolled("benny");
    assert.deepEqual(await page.evaluate(id => [game.user.bennies, qa.weapon.system.currentShots, qa.weapon.getFlag(id, "equipment").pack.charge], id), [1, 1, 2]);
    await page.evaluate(value => game.user.setFlag("swade", "bennies", value), gmBennies);
  } else {
    await attackCard.locator("button.free-reroll").waitFor({state: "visible"});
    await attackCard.locator("button.benny-reroll").first().waitFor({state: "visible"});
  }

  await page.evaluate(() => {
    CONFIG.Dice.randomUniform = () => .95;
    qa.pending = game.swade.itemChatCardHelper.handleAction(qa.weapon, qa.actor, "formula", {additionalMods: []});
  });
  await roll.click();
  const burned = await page.evaluate(async id => {
    await qa.pending;
    const pack = qa.weapon.getFlag(id, "equipment").pack;
    const recharge = await qa.api.servicePack(qa.weapon, "recharge");
    const blocked = await qa.actor.rollSkill(qa.actor.items.getName("Shooting").id, {item: qa.weapon});
    return {burned: pack.burned, recharge, blocked, rounds: qa.weapon.system.currentShots};
  }, id);
  assert.deepEqual(burned, {burned: true, recharge: false, blocked: null, rounds: 0});

  await page.evaluate(() => {
    CONFIG.Dice.randomUniform = () => .58;
    qa.pending = qa.api.rollAttackDamage(qa.attack, {token: qa.target});
  });
  const heavyRoll = page.locator(".better-combat-heavy-weapon input");
  assert.equal(await heavyRoll.isChecked(), true);
  await heavyRoll.uncheck();
  await heavyRoll.check();
  await roll.click();
  const damage = await page.evaluate(async id => {
    const rolled = await qa.pending;
    qa.damage = game.messages.get(rolled.messageId);
    return {total: rolled.total, ap: rolled.ap, heavy: rolled.isHeavyWeapon, targets: qa.damage.getFlag("swade", "targets").map(target => target.uuid),
      expected: qa.target.uuid, replacement: await qa.api.servicePack(qa.weapon, "install", qa.cell.id)};
  }, id);
  assert.deepEqual(damage, {total: 15, ap: 3, heavy: true, targets: [damage.expected], expected: damage.expected, replacement: true});
  if (integrated) await page.evaluate(async () => {
    await qa.defender.createEmbeddedDocuments("Item", [{name: "QA Heavy Armor", type: "armor",
      system: {armor: 0, equipStatus: 3, isHeavyArmor: true}}]);
    const change = {key: "system.stats.toughness.value", value: 2, type: "add", phase: "initial", priority: null};
    const signature = JSON.stringify([change.key, change.type, String(change.value), change.phase, change.priority]);
    await qa.defender.createEmbeddedDocuments("ActiveEffect", [{name: "QA Custom Defense", type: "base",
      system: {changes: [change]}, flags: {"swade-better-effects": {conditions: [
        {signature, predicate: {op: "flag", source: "roll", flag: "qa-custom"}}
      ]}}}]);
  });
  const damageCard = page.locator(`.chat-message[data-message-id="${await page.evaluate(() => qa.damage.id)}"]`).first();
  assert.equal(await damageCard.locator(".wounds-calc").count(), 0);
  if (integrated) await damageCard.locator('[data-action="target-damage"]').click();
  else await resolveFromMenu(damageCard);
  if (integrated) {
    const resolver = page.locator(".sbe-damage-resolver");
    const heavy = resolver.locator('[name="heavyWeapon"]');
    assert.equal(await heavy.isChecked(), true);
    await heavy.uncheck();
    await resolver.getByRole("button", {name: "Recalculate"}).click();
    await resolver.getByText("Heavy Armor requires a Heavy Weapon.", {exact: true}).waitFor();
    await resolver.locator('[name="damage"]').fill("0");
    await resolver.locator('[name="customFlags"]').fill("cold, qa-custom");
    await resolver.getByRole("button", {name: "Recalculate"}).click();
    await resolver.getByRole("status").getByText("No effect").waitFor();
    await resolver.locator(".sbe-damage-flags summary").click();
    await resolver.getByText("qa-custom", {exact: true}).waitFor();
    await resolver.getByText(/QA Custom Defense/).waitFor();
    await resolver.locator('[name="damage"]').fill("15");
    await heavy.check();
    await resolver.getByRole("button", {name: "Recalculate"}).click();
    await resolver.locator(".sbe-damage-outcome").getByText(/^Wounded \(/).waitFor();
    const boxes = await resolver.locator(".sbe-damage-actions button").evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()));
    assert.equal(boxes.length, 2);
    assert.ok(Math.abs(boxes[0].width - boxes[1].width) < 1 && Math.abs(boxes[0].height - boxes[1].height) < 1);
  } else {
    const resolver = page.locator(".better-combat-native-resolver");
    const damageInput = resolver.locator('[name="damage"]');
    await damageInput.fill("0");
    await resolver.getByRole("status").getByText("No effect").waitFor();
    const dialogId = await resolver.getAttribute("id");
    await resolver.getByRole("button", {name: "Recalculate", exact: true}).click();
    assert.equal(await resolver.getAttribute("id"), dialogId);
    await resolver.getByRole("button", {name: "Cancel", exact: true}).click();
    await resolver.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => qa.defender.statuses.has("shaken")), false);
    await resolveFromMenu(damageCard);
    await resolver.getByRole("status").getByText(/^Wounded \(/).waitFor();
  }
  const beforeApply = await page.evaluate(() => game.messages.size);
  await page.getByRole("button", {name: "Apply result", exact: true}).click();
  await page.waitForFunction(() => qa.defender.statuses.has("shaken"));
  assert.ok(await page.evaluate(() => qa.defender.system.wounds.value) > 0);
  assert.equal(await page.evaluate(() => game.messages.size), beforeApply);
  const pointer = await page.evaluate(async id => {
    await game.settings.set(id, "advancedTargeting", true);
    await qa.weapon.update({"system.range": "Reach+2"});
    canvas.tokens.setTargets([], {mode: "replace"});
    qa.reach = qa.api.withAdvancedTargeting({actor: qa.actor, item: qa.weapon}, () => "selected");
    const point = canvas.stage.toGlobal(qa.target.object.center);
    return {x: point.x, y: point.y};
  }, id);
  await page.mouse.move(pointer.x, pointer.y);
  await page.waitForFunction(() => document.querySelector(".sbs-targeting-range")?.textContent.includes("/ 3″ Reach"));
  await page.mouse.click(pointer.x, pointer.y);
  assert.equal(await page.evaluate(() => qa.reach), "selected");

  await page.evaluate(async () => {
    qa.originalCharacter = game.user.character?.id ?? null;
    await game.user.update({character: null});
    qa.combat = await Combat.create({scene: qa.scene.id, active: true});
    await qa.combat.createEmbeddedDocuments("Combatant", [
      {tokenId: qa.scene.tokens.contents[0].id, initiative: 20},
      {tokenId: qa.target.id, initiative: 10}
    ]);
    qa.actorTurn = qa.combat.turns.findIndex(combatant => combatant.actor?.id === qa.actor.id);
    await qa.combat.update({round: 1, turn: qa.actorTurn});
  });
  const plan = page.locator(".better-combat-turn-actions");
  await plan.getByRole("button", {name: "2 Actions (−2)", exact: true}).click();
  const traitOptions = ".swade.roll-dialog";
  const currentDialog = page.locator(traitOptions).last();
  const openTrait = () => page.evaluate(() => {
    qa.mapRoll = qa.actor.rollSkill(qa.actor.items.getName("Shooting").id);
  });
  await openTrait();
  await currentDialog.locator("#map-2:checked").waitFor();
  await currentDialog.locator('label[for="map-4"]').click();
  await page.evaluate(async () => {
    const app = [...foundry.applications.instances.values()].find(app => app instanceof game.swade.RollDialog && app.rendered);
    await app.render({force: true});
  });
  await currentDialog.locator("#map-4:checked").waitFor();
  await roll.click();
  const nativeMap = await page.evaluate(async () => {
    const result = await qa.mapRoll;
    const label = game.i18n.localize("SWADE.MAPenalty.Label");
    return result.modifiers.filter(mod => mod.label === label).map(mod => Number(mod.value));
  });
  assert.deepEqual(nativeMap, [-4]);

  await page.evaluate(() => qa.combat.update({turn: qa.actorTurn === 0 ? 1 : 0}));
  await page.evaluate(() => qa.combat.update({turn: qa.actorTurn}));
  await plan.locator('header [data-action="close"]').evaluate(button => button.click());
  await plan.waitFor({state: "hidden"});
  await openTrait();
  await currentDialog.locator("#map-none:checked").waitFor();
  await page.evaluate(async () => {
    for (const app of foundry.applications.instances.values()) {
      if (app instanceof game.swade.RollDialog && app.rendered) await app.close();
    }
    await qa.combat.delete();
    await game.user.update({character: qa.originalCharacter});
  });
  if (integrated) {
    await page.evaluate(async () => {
      await qa.actor.createEmbeddedDocuments("Item", [
        {name: "Fighting", type: "skill", system: {swid: "fighting", attribute: "agility", die: {sides: 6}}},
        {name: "QA Sword", type: "weapon", system: {actions: {trait: "Fighting"}, range: "Reach+2", rangeType: 0, damage: "8"}}
      ]);
      const item = qa.actor.items.getName("QA Sword");
      CONFIG.Dice.randomUniform = () => .2;
      qa.pending = game.swade.itemChatCardHelper.handleAction(item, qa.actor, "formula", {additionalMods: [
        {label: "Wild Attack", value: 2}, {label: "QA Accuracy", value: 8}
      ]});
    });
    await page.locator(".bcs-roll-picker .toggle-list").click();
    await page.locator('[data-shot-id="head"]').click();
    await roll.click();
    const shot = await page.evaluate(async id => {
      const attack = await qa.pending;
      const chat = game.messages.get(attack.messageId);
      const shot = chat.flags["swade-better-called-shots"].shot;
      const {attackOutcomes} = await import("/modules/swade-better-called-shots/scripts/rolls.mjs");
      return {id: chat.id, shot: shot.id, hit: attackOutcomes(chat, shot).some(outcome => outcome.success),
        maneuvers: chat.getFlag(id, "attack").maneuvers, vulnerable: qa.actor.statuses.has("vulnerable")};
    }, id);
    assert.deepEqual(shot, {id: shot.id, shot: "head", hit: true, maneuvers: ["wildAttack"], vulnerable: true});
    const calledCard = page.locator(`.chat-message[data-message-id="${shot.id}"]`).first();
    const calledDamage = calledCard.locator('[data-action="target-damage"][aria-disabled="false"]');
    const beforeCalledDamage = await page.evaluate(() => game.messages.size);
    await calledDamage.click();
    await roll.click();
    await calledCard.locator(".sbe-target-damage-result").waitFor();
    assert.equal(await page.evaluate(() => game.messages.size), beforeCalledDamage);
    await calledDamage.click();
    await page.getByRole("button", {name: "Apply result", exact: true}).waitFor();
    await page.getByRole("button", {name: "Cancel", exact: true}).last().click();
    await page.evaluate(() => {
      const item = qa.actor.items.getName("QA Sword");
      const skill = qa.actor.items.getName("Fighting");
      CONFIG.Dice.randomUniform = () => .35;
      qa.pending = qa.actor.rollSkill(skill.id, {item, additionalMods: [{label: "QA Miss", value: -20}]});
    });
    await roll.click();
    const missedId = await page.evaluate(async () => (await qa.pending).messageId);
    assert.equal(await page.evaluate(id => qa.api.attackOutcome(game.messages.get(id), qa.target)?.hit, missedId), false);
    const missedCard = page.locator(`.chat-message[data-message-id="${missedId}"]`).first();
    const beforeInlineDamage = await page.evaluate(() => game.messages.size);
    await missedCard.locator('[data-action="target-damage"][aria-disabled="false"]').click();
    await roll.click();
    await missedCard.locator(".sbe-target-damage-result").waitFor();
    assert.equal(await page.evaluate(() => game.messages.size), beforeInlineDamage);
  }
  const injury = await page.evaluate(async id => {
    qa.injuryTable = await RollTable.create({name: "QA Injury Table", formula: "1", replacement: true,
      results: [{type: "text", name: "Busted Guts", description: "<p>A deep injury reduces Strength by one die step.</p>", range: [1, 1]}]});
    await game.settings.set("swade", "injuryTable", qa.injuryTable.uuid);
    await game.settings.set("swade", "heroesNeverDie", false);
    const patient = qa.patient = await Actor.create({name: "QA Wild Card", type: "npc", system: {wildcard: true,
      wounds: {max: 3}, attributes: {vigor: {die: {sides: 6}, bleedOut: {ignoreWounds: true}}, strength: {die: {sides: 8}}}},
      items: [{type: "weapon", name: "QA Held Axe", system: {equipStatus: 5}},
        {type: "armor", name: "QA Worn Armor", system: {equipStatus: 3, locations: {torso: true}}},
        {type: "weapon", name: "QA Claws", system: {equipStatus: 4}, flags: {"swade-grid-inventory": {naturalWeapon: true}}}]});
    const [doc] = await qa.scene.createEmbeddedDocuments("Token", [{
      name: patient.name, actorId: patient.id, actorLink: true, x: 800, y: 200
    }]);
    qa.patientToken = doc;
    CONFIG.Dice.randomUniform = () => .65;
    await qa.api.applyWounds(patient, doc, 20);
    const incap = patient.effects.find(effect => effect.statuses.has("incapacitated") && !effect.statuses.has(CONFIG.specialStatusEffects.DEFEATED));
    const applied = patient.effects.find(effect => effect.flags[id]?.injury);
    await doc.object?._drawEffects();
    const hud = game.modules.get("swade-hud")?.active
      ? (await import("/modules/swade-hud/scripts/effects.js")).activeEffects(patient).includes(incap) : null;
    const check = game.messages.contents.findLast(message => message.speaker.actor === patient.id && message.significantRoll?.options?.rollType === "trait");
    qa.injuryMessage = game.messages.contents.findLast(message => message.speaker.actor === patient.id && message.getFlag(id, "injuryResults"));
    qa.fallMessage = game.messages.contents.findLast(message => message.speaker.actor === patient.id && message.content.includes("better-combat-stabilisation"));
    const axe = patient.items.getName("QA Held Axe");
    return {wounds: patient.system.wounds.value, max: patient.system.wounds.max, wild: patient.isWildcard,
      prone: patient.statuses.has("prone"), axe: axe.system.equipStatus, placement: axe.flags?.["swade-grid-inventory"]?.placement?.kind ?? null,
      claws: patient.items.getName("QA Claws").system.equipStatus, armor: patient.items.getName("QA Worn Armor").system.equipStatus,
      strength: patient.system.attributes.strength.die.sides, bleeding: patient.statuses.has("bleeding-out"),
      defeated: patient.statuses.has(CONFIG.specialStatusEffects.DEFEATED), duration: applied?.flags[id].injury.duration, img: applied?.img,
      overlay: !!doc.object?.effects.overlay, incapOverlay: incap?.getFlag("core", "overlay"), total: check?.significantRoll?.total, hud};
  }, id);
  assert.deepEqual(injury, {wounds: 3, max: 3, wild: true, strength: 6, bleeding: true, defeated: true,
    duration: "permanent", img: "icons/skills/wounds/injury-stitched-flesh-red.webp", overlay: true, incapOverlay: true, total: 0,
    prone: true, axe: grid ? 0 : 1, placement: grid ? "stored" : null, claws: 4, armor: 3, hud: integrated ? true : null});
  const fallCard = page.locator(`.chat-message[data-message-id="${await page.evaluate(() => qa.fallMessage.id)}"]`).first();
  assert.equal(await fallCard.locator(".message-content > p").first().textContent(), "Stabilisation failed.");
  await fallCard.getByText(/drops QA Held Axe, and is knocked prone/).waitFor();
  const injuryCard = page.locator(`.chat-message[data-message-id="${await page.evaluate(() => qa.injuryMessage.id)}"]`).first();
  await injuryCard.getByRole("button", {name: "Busted Guts", exact: true}).click();
  const injuryDetails = page.locator(".dialog-content").filter({hasText: "A deep injury reduces Strength by one die step."});
  await injuryDetails.waitFor();
  await injuryDetails.locator("..").locator('button[data-action="ok"]').click();
  await injuryCard.getByText("QA Injury Table", {exact: true}).click();
  await page.waitForFunction(() => qa.injuryTable.sheet.rendered);
  await page.evaluate(() => qa.injuryTable.sheet.close());

  await page.evaluate(async () => {
    qa.bleedingCombat = await Combat.create({scene: qa.scene.id, active: true});
    await qa.bleedingCombat.createEmbeddedDocuments("Combatant", [
      {tokenId: qa.scene.tokens.contents[0].id, initiative: 20},
      {tokenId: qa.patientToken.id, initiative: 10}
    ]);
    const index = qa.bleedingCombat.turns.findIndex(entry => entry.actor?.id === qa.patient.id);
    CONFIG.Dice.randomUniform = () => .65;
    await qa.bleedingCombat.update({round: 1, turn: index});
  });
  await page.waitForFunction(id => !qa.patient.statuses.has("bleeding-out")
    && qa.patient.effects.find(effect => effect.statuses.has(CONFIG.specialStatusEffects.DEFEATED))?.flags[id]?.fatal, id);
  await page.waitForFunction(() => game.messages.contents.some(message =>
    message.speaker.actor === qa.patient.id && message.content.includes("You perish")
    && message.content.startsWith('<p class="better-combat-stabilisation">')));
  await page.evaluate(async () => {
    qa.woundCounter = await Actor.create({name: "QA Wound Counter", type: "character", system: {wounds: {value: 2, max: 3}}});
    await qa.woundCounter.sheet.render({force: true});
  });
  const addWound = page.locator('[data-sub-action="wounds-plus"]');
  await addWound.click();
  await page.waitForFunction(() => qa.woundCounter.system.wounds.value === 3);
  assert.equal(await page.evaluate(() => qa.woundCounter.statuses.has("incapacitated")), false);
  await addWound.click();
  await page.waitForFunction(() => qa.woundCounter.statuses.has("incapacitated")
    && qa.woundCounter.statuses.has(CONFIG.specialStatusEffects.DEFEATED));
  assert.equal(await page.evaluate(() => qa.woundCounter.system.wounds.value), 3);
  await page.evaluate(() => qa.woundCounter.sheet.close());
  await page.evaluate(async () => {
    qa.extraBase = await Actor.create({name: "QA Extra", type: "npc", system: {wounds: {max: 1}}});
    const [token] = await qa.scene.createEmbeddedDocuments("Token", [{
      name: qa.extraBase.name, actorId: qa.extraBase.id, actorLink: false, x: 800, y: 400
    }]);
    qa.extra = token.actor;
    await qa.extra.update({"system.wounds.value": 1});
  });
  assert.equal(await page.evaluate(() => qa.extra.statuses.has("incapacitated")), false);
  await page.evaluate(async () => {
    await qa.extra.modifyTokenAttribute("wounds", 1, true, true);
  });
  await page.waitForFunction(() => qa.extra.system.wounds.value === qa.extra.system.wounds.max
    && qa.extra.statuses.has(CONFIG.specialStatusEffects.DEFEATED) && qa.extraBase.system.wounds.value === 0);
  if (integrated) {
    await page.evaluate(async () => {
      qa.hudExtra = await Actor.create({name: "QA HUD Wound Counter", type: "npc", system: {wounds: {value: 1, max: 1}}});
      const [token] = await qa.scene.createEmbeddedDocuments("Token", [{
        name: qa.hudExtra.name, actorId: qa.hudExtra.id, actorLink: true, x: 650, y: 400
      }]);
      token.object.control();
    });
    await page.locator('#swade-hud-persistent [data-action="resource-adjust"][data-key="wounds"]').click();
    await page.waitForFunction(() => qa.hudExtra.statuses.has("incapacitated")
      && qa.hudExtra.statuses.has(CONFIG.specialStatusEffects.DEFEATED));
    assert.equal(await page.evaluate(() => qa.hudExtra.system.wounds.value), 1);
  }
  await page.evaluate(async () => {
    const {rollInjury} = await import("/modules/swade-better-combat/scripts/injuries.mjs");
    await rollInjury(qa.patient, "day");
    await qa.patient.update({"system.wounds.value": 0});
    await rollInjury(qa.extra, "day");
    await game.time.advance(86400);
  });
  await page.waitForFunction(id => !qa.extra.effects.some(effect => effect.flags[id]?.injury)
    && qa.patient.effects.filter(effect => effect.flags[id]?.injury).every(effect => effect.flags[id].injury.duration === "permanent"), id);
  assert.ok(await page.evaluate(() => qa.patient.effects.some(effect => effect.statuses.has("incapacitated")
    && !effect.statuses.has(CONFIG.specialStatusEffects.DEFEATED))));
  const injuryRules = await page.evaluate(async id => {
    const {rollInjury} = await import("/modules/swade-better-combat/scripts/injuries.mjs");
    const actor = await Actor.create({name: "QA Injury Rules", type: "npc", system: {pace: {ground: 6, running: {die: 6}}},
      items: [["Left", 2], ["Right", 4], ["Both", 5]].map(([name, equipStatus]) => ({
        name, type: "weapon", system: {damage: "6", equipStatus}
      }))});
    const row = qa.injuryTable.results.contents[0];
    await row.update({name: "Arm"});
    const items = ["Left", "Right", "Both"].map(name => actor.items.getName(name));
    await rollInjury(actor, "healed", "left-arm");
    const canRoll = () => Promise.all(items.map(async item => !!await item.rollDamage({suppressChat: true})));
    const leftInjured = await canRoll();
    await rollInjury(actor, "permanent", "right-arm");
    const bothInjured = await canRoll();
    await actor.effects.find(effect => effect.getFlag(id, "injury")?.side === "left").delete();
    const rightInjured = await canRoll();
    await row.update({name: "Leg"});
    await rollInjury(actor, "healed");
    await rollInjury(actor, "permanent");
    const major = [actor.system.pace.ground, actor.system.pace.running.die];
    await actor.effects.find(effect => effect.getFlag(id, "injury")?.kind === "leg" && effect.getFlag(id, "injury").duration === "healed").delete();
    const minor = [actor.system.pace.ground, actor.system.pace.running.die];
    return {leftInjured, bothInjured, rightInjured, major, minor};
  }, id);
  assert.deepEqual(injuryRules, {leftInjured: [false, true, false], bothInjured: [false, false, false],
    rightInjured: [true, false, false], major: [4, 4], minor: [5, 4]});
  const recoveryEdges = await page.evaluate(async id => {
    const make = (name, items, flags = {}) => Actor.create({name, type: "npc", items, flags,
      system: {wildcard: true, wounds: {max: 3}, attributes: {vigor: {die: {sides: 6}}}}});
    const edge = swid => ({name: swid, type: "edge", system: {swid}});
    const tough = await make("QA Tougher", [edge("tough-as-nails"), edge("tougher-than-nails")]);
    await qa.api.applyWounds(tough, null, 5);
    const hard = await make("QA Hard to Kill", [edge("hard-to-kill")], {[id]: {recovery: {preventInjury: true}}});
    const harder = await make("QA Harder to Kill", [edge("harder-to-kill")]);
    const random = CONFIG.Dice.randomUniform;
    try {
      CONFIG.Dice.randomUniform = () => .65;
      await qa.api.applyWounds(hard, null, 4);
      const vigor = game.messages.contents.findLast(message => message.speaker.actor === hard.id && message.significantRoll?.options?.rollType === "trait");
      const draws = [.95, .95, .25];
      CONFIG.Dice.randomUniform = () => draws.shift() ?? .25;
      await qa.api.applyWounds(harder, null, 4);
      const survived = game.messages.contents.findLast(message => message.speaker.actor === harder.id && message.content.includes("remains Incapacitated"));
      return {max: tough.system.wounds.max, atLimit: tough.statuses.has("incapacitated"), vigor: vigor.significantRoll.total,
        injury: hard.effects.some(effect => effect.getFlag(id, "injury")), harder: harder.statuses.has("incapacitated"),
        fatal: harder.effects.some(effect => effect.flags?.[id]?.fatal), survived: survived?.content.includes('data-result="critical"')};
    } finally { CONFIG.Dice.randomUniform = random; }
  }, id);
  assert.deepEqual(recoveryEdges, {max: 5, atLimit: false, vigor: 3, injury: false, harder: true, fatal: false, survived: true});
  await page.evaluate(async () => {
    const actor = qa.deathrattle = await Actor.create({name: "QA Deathrattle", type: "npc",
      system: {wildcard: true, wounds: {max: 3}, attributes: {vigor: {die: {sides: 6}}}},
      items: [{name: "Deathrattle", type: "edge", system: {swid: "deathrattle"}},
        {name: "Fighting", type: "skill", system: {swid: "fighting", die: {sides: 6}}},
        {name: "QA Final Sword", type: "weapon", system: {equipStatus: 4, rangeType: 0, damage: "6", actions: {trait: "Fighting"}}}]});
    const [token] = await qa.scene.createEmbeddedDocuments("Token", [{actorId: actor.id, actorLink: true, x: 300, y: 200}]);
    const attacker = qa.scene.tokens.contents[0];
    CONFIG.Dice.randomUniform = () => .65;
    qa.finalAttack = qa.api.applyWounds(actor, token, 4, {source: {scene: qa.scene.id, token: attacker.id}});
  });
  await page.getByRole("button", {name: "QA Final Sword", exact: true}).click();
  assert.equal(await page.evaluate(() => qa.deathrattle.statuses.has("prone")), false);
  await roll.click();
  await page.evaluate(() => qa.finalAttack);
  assert.equal(await page.evaluate(() => qa.deathrattle.statuses.has("prone") && qa.deathrattle.items.getName("QA Final Sword").system.equipStatus < 2), true);
  const injuryPicker = await page.evaluate(async () => {
    qa.assignTable = await RollTable.create({name: "QA Manual Injury Table", formula: "1", replacement: true,
      results: [{type: "text", name: "Busted Guts", range: [1, 1]}, {type: "text", name: "Leg", range: [2, 2]}]});
    await game.settings.set("swade", "injuryTable", qa.assignTable.uuid);
    qa.assigned = await Actor.create({name: "QA Assigned Injury", type: "npc", system: {wounds: {value: 1, max: 3}}});
    await qa.assigned.sheet.render({force: true});
    return {sheet: qa.assigned.sheet.id, leg: qa.assignTable.results.find(result => result.name === "Leg").uuid};
  });
  await page.locator(`[id="${injuryPicker.sheet}"] [data-action="toggleControls"]`).click();
  await page.getByText("Assign Injury", {exact: true}).click();
  await page.locator('select[name="injury"]').selectOption(injuryPicker.leg);
  await page.locator('select[name="duration"]').selectOption("day");
  await page.getByRole("button", {name: "Assign Injury", exact: true}).click();
  await page.waitForFunction(id => game.messages.contents.some(message => message.speaker.actor === qa.assigned.id
    && message.getFlag(id, "injuryAssignment")), id);
  assert.equal(await page.evaluate(id => qa.assigned.effects.some(effect => effect.getFlag(id, "injury")?.kind === "leg"), id), true);
  const assigned = await page.evaluate(id => {
    const message = game.messages.contents.findLast(entry => entry.speaker.actor === qa.assigned.id && entry.getFlag(id, "injuryAssignment"));
    return {id: message.id, expiresAt: message.getFlag(id, "injuryAssignment").expiresAt};
  }, id);
  const assignedCard = page.locator(`.chat-message[data-message-id="${assigned.id}"]`).first();
  await assignedCard.getByRole("button", {name: "Reroll injury", exact: true}).click();
  await page.waitForFunction(({scope, message}) => !!game.messages.get(message).getFlag(scope, "injuryReplaced"), {scope: id, message: assigned.id});
  const replacement = await page.evaluate(id => qa.assigned.effects.map(effect => effect.getFlag(id, "injury")).filter(Boolean)
    .map(({kind, duration, expiresAt}) => ({kind, duration, expiresAt})), id);
  assert.deepEqual(replacement, [{kind: "busted guts", duration: "day", expiresAt: assigned.expiresAt}]);
  await page.evaluate(() => qa.assigned.sheet.close());
  if (legacy) {
    assert.ok(await page.evaluate(async () => {
      const {default: CharUp} = await import("/modules/swade-tools/scripts/class/CharUp.js");
      const update = new CharUp(qa.actor, {system: {wildcard: false}});
      update.wildOrExtra();
      return !Object.hasOwn(update.updates, "system.wounds.max");
    }));
  }
  if (audit) {
    await page.evaluate(async legacy => {
      [qa.power] = await qa.actor.createEmbeddedDocuments("Item", [
        {type: "power", name: "QA Bolt", system: {damage: "8", pp: 0, range: "12/24/48", actions: {trait: "Shooting"}}}
      ]);
      canvas.tokens.setTargets([qa.target.id], {mode: "replace"});
      CONFIG.Dice.randomUniform = () => .35;
      qa.powerRoll = legacy ? game.swade.swadetoolsAttack(qa.actor, qa.power, true)
        : game.swade.itemChatCardHelper.handleAction(qa.power, qa.actor, "formula", {});
    }, legacy);
    await roll.click();
    const cards = await page.evaluate(async () => {
      const {messageId} = await qa.powerRoll;
      const cast = game.messages.get(messageId);
      const powers = game.modules.get("swade-better-powers").api;
      const {postRamDamage} = await import("/modules/swade-better-subsystems/scripts/foundry.mjs");
      const {postRoll} = await import("/modules/swade-better-usables/scripts/chat.mjs");
      const attacker = {id: "qaattacker", name: qa.actor.name, actor: qa.actor.uuid};
      const defender = {id: "qadefender", name: qa.target.name, actor: qa.target.actor.uuid};
      await qa.target.setFlag("swade-better-subsystems", "participant", {group: defender.id, role: "primary", source: defender.actor});
      const ram = await postRamDamage(qa.scene, attacker, defender, 1);
      const ramCard = game.messages.contents.at(-1);
      const usable = await postRoll(qa.tracer, {damage: true, formula: "9"}, [], qa.target);
      return {castFormula: powers.getPowerDamageOptions(cast, {preview: true})?.formula, ramUsesCombat: ram.useCombat,
        ramTarget: ramCard.getFlag("swade", "targets")?.[0]?.uuid, ramKind: ramCard.significantRoll.options.rollType,
        usableTarget: usable.getFlag("swade", "targets")?.[0]?.uuid, usableKind: usable.significantRoll.options.rollType,
        target: qa.target.uuid};
    });
    assert.deepEqual(cards, {castFormula: "8", ramUsesCombat: true, ramTarget: cards.target, ramKind: "damage",
      usableTarget: cards.target, usableKind: "damage", target: cards.target});
  }
  assert.deepEqual(errors, []);
  console.log(`PASS Foundry v14 combat workflow (${integrated ? "companion modules" : "standalone"}${legacy ? " with SWADE Tools and Targeted Damage" : ""})`);
} finally {
  console.log(errors.join("\n"));
  await browser.close();
}

import {MODULE_ID, attackSkill, combatActionTaken, report} from "./shared.mjs";
import {ammoState, ammoVariant, combatProfile, commitAttack, equipmentData, firstTraitDieIsOne, powerState, shotgunDamage, usesBetterCombatAmmo, weaponRangeInput} from "./equipment.mjs";
import {attachmentModifiers, mountParent, requiresTwoHands} from "./attachments.mjs";
import {poweredRollChanges} from "./powered-actions.mjs";
import {withRecoil} from "./recoil.mjs";
import {damageRangeBand} from "./range-damage.mjs";
import {parseTargetRange, rangeValues} from "./targeting-range.mjs";
import {playWeaponSound} from "./weapon-sfx.mjs";

const title = "Suppressive Fire";
const query = `${MODULE_ID}.suppressTargets`;
let active = false;
const choosing = new WeakSet();
const moved = new WeakMap();
const e = value => foundry.utils.escapeHTML(String(value));
const effects = () => game.modules.get("swade-better-effects")?.api;
const flag = message => message.getFlag(MODULE_ID, "suppression");
const warn = message => ui.notifications.warn(message);

export function supportsSuppression(item) {
  if (item?.type !== "weapon" || !item.system.isRanged || !(item.system.shots > 0)) return false;
  return equipmentData(item).suppressiveFire ?? (item.system.rof > 1 && item.system.reloadType !== "single");
}

export function suppressionModes(item) {
  const modes = [];
  const max = Math.max(1, Number(item.system.rof) || 1);
  for (const [action, profile] of Object.entries(item.system.actions?.additional ?? {})) {
    const rof = Number(profile.dice), rounds = Number(profile.resourcesUsed);
    if (profile.type === "trait" && Number.isSafeInteger(rof) && rof > 0 && Number.isSafeInteger(rounds) && rounds > 0
      && (!profile.override || attackSkill({name: profile.override}) === "shooting")) modes.push({rof, rounds, action});
  }
  if (!modes.some(mode => mode.rof === max))
    modes.push({rof: max, action: "formula", rounds: max === 1 ? 1 : 5 * 2 ** (max - 2)});
  return modes.sort((a, b) => b.rof - a.rof);
}

export function suppressionOutcome(total, critical) {
  return critical || !Number.isFinite(total) || total < 4 ? "miss" : total >= 8 ? "raise" : "success";
}

const suppressionCost = rounds => 3 * rounds;
export function suppressionCosts(item) {
  return [...new Set(suppressionModes(item).map(mode => suppressionCost(mode.rounds)))].sort((a, b) => a - b);
}

function available(item, rounds) {
  return usesBetterCombatAmmo(item) ? ammoState(item).rounds >= rounds
    : Number(item.system.currentShots) >= rounds && item.canExpendResources(rounds);
}

async function selectMode(actor, preferred, rof) {
  const state = CONFIG.SWADE.CONST.EQUIP_STATE;
  const choices = (preferred ? [preferred] : [...actor.items]).filter(item => item.actor === actor && item.isOwner && supportsSuppression(item)
    && (!mountParent(item) || item.system.equipStatus > state.CARRIED)
    && (!requiresTwoHands(item) || item.system.equipStatus === state.TWO_HANDS))
    .flatMap(item => suppressionModes(item).filter(mode => rof == null || mode.rof === Number(rof))
      .map(mode => {
        const cost = suppressionCost(mode.rounds);
        const name = item.system.actions?.additional?.[mode.action]?.name?.trim();
        return {item, ...mode, name, cost, allowed: available(item, cost) && powerState(item, mode.action, "attack").allowed};
      }));
  const valid = choices.filter(choice => choice.allowed);
  if (!valid.length) return warn(choices.length ? "No firing mode has enough ammunition and power for Suppressive Fire."
    : "This actor has no eligible weapon. Enable Suppressive Fire in a ranged weapon’s Better Combat properties.");
  if (valid.length === 1) return valid[0];
  const index = await foundry.applications.api.DialogV2.wait({window: {title}, classes: ["standard-form"], rejectClose: false,
    content: `<label class="form-group">Weapon and RoF <select name="mode">${choices.map((mode, index) =>
      `<option value="${index}" ${mode.allowed ? "" : "disabled"}>${e(mode.item.name)} · ${e(mode.name || `RoF ${mode.rof}`)} (${mode.cost} rounds)</option>`).join("")}</select></label>`,
    buttons: [{action: "place", label: "Place template", default: true, callback: (_event, button) => Number(button.form.elements.mode.value)}]});
  return choices[index]?.allowed ? choices[index] : undefined;
}

function canSee(token) {
  return token.actor && token.object?.visible && (!token.hidden || game.user.isGM);
}

function sameTargets(ids) {
  const targets = game.user.targets;
  return targets.size === ids.length && [...targets].every(token => ids.includes(token.id));
}

function turnOf(token) {
  const combat = game.combat;
  return combat?.started && combat.combatant?.token === token ? `${combat.id}:${combat.round}` : null;
}

function recoilAdjustment(source, item) {
  const attachment = attachmentModifiers(item).recoil;
  const edge = source.actor.items.some(entry => entry.type === "edge" &&
    (entry.system.swid === "rock-and-roll" || /^rock\s*(?:and|&)\s*roll!?$/i.test(entry.name)));
  const turn = edge && turnOf(source);
  return turn && moved.get(source) !== turn ? Math.max(2, attachment) : attachment;
}

export async function suppressiveFire(actor, {weapon, rof} = {}) {
  actor ??= canvas.tokens?.controlled[0]?.actor ?? game.user.character;
  if (!canvas.ready || !actor?.isOwner || active) return;
  const scene = canvas.scene, level = canvas.level;
  const source = scene.tokens.find(token => token.actor === actor && token.object?.controlled)
    ?? scene.tokens.find(token => token.actor === actor && token.level === level.id && canSee(token));
  const skill = actor.items.find(item => item.type === "skill" && attackSkill(item) === "shooting");
  if (!source || !skill) return warn("Suppressive Fire requires an owned token on this level with the Shooting skill.");
  active = true;
  try {
    const mode = await selectMode(actor, weapon, rof);
    if (!mode?.item || canvas.scene !== scene || canvas.level !== level) return;
    const {item, action, cost} = mode;
    const medium = CONFIG.SWADE.regionPresets.find(preset => preset.button.name === "mbt");
    const pointer = new AbortController();
    let click;
    canvas.app.view.addEventListener("pointerdown", event => {
      if (event.button === 0) click = canvas.canvasCoordinatesFromClient({x: event.clientX, y: event.clientY});
    }, {capture: true, signal: pointer.signal});
    const region = await canvas.regions.placeRegion({name: title, color: game.user.color, levels: [level.id],
      visibility: CONST.REGION_VISIBILITY.ALWAYS, shapes: [{type: "circle", x: 0, y: 0,
        radius: medium.shape.radius * scene.grid.size / scene.grid.distance}]}, {create: false, allowRotation: false,
      preConfirm: ({event, document, shape}) => {
        // Confirm at the click, even if Foundry hasn't processed the final pointer-move frame yet.
        shape.move(click ?? event.getLocalPosition(canvas.stage), {snap: !event.shiftKey});
        document.updateSource({shapes: [shape]});
        document.updateShapeConstraints();
      }}).finally(() => pointer.abort());
    if (!region || canvas.scene !== scene || canvas.level !== level) return;
    const targets = scene.tokens.filter(token => token !== source && canSee(token) && token.testInsideRegion(region))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!targets.length) return warn("The template contains no visible targets.");
    const position = weaponPosition(item, actor, "ranged", targets, source);
    if (position.blocked) return warn(`${item.name} cannot be fired at an adjacent target.`);
    if (!available(item, cost)) return warn("The weapon’s ammunition changed before Suppressive Fire.");
    const power = powerState(item, action, "attack");
    if (!power.allowed) return warn("The weapon needs a usable charge.");
    const {x, y} = region.shapes[0];
    const point = {x, y, elevation: source.elevation};
    const regions = scene.regions.filter(area => area.includedInLevel(level.id) && area.testPoint(point));
    const ranges = parseTargetRange(weaponRangeInput(item, action), rangeValues(actor));
    const band = damageRangeBand(scene.grid.measurePath([source.getCenterPoint(), point]).distance, ranges);
    const profiles = combatProfile(item, usesBetterCombatAmmo(item), "attack", action, power);
    const ammo = profiles.find(profile => profile.kind === "ammo");
    const attack = {id: foundry.utils.randomID(), itemUuid: item.uuid, sourceTokenUuid: source.uuid,
      action, kind: "ranged", profiles, ranges, shotgun: shotgunDamage(item), suppression: true,
      rounds: usesBetterCombatAmmo(item) ? cost : 0, ammoVariant: ammoVariant(ammo),
      packId: power.available ? power.pack.id : null, powerCost: power.available ? power.cost : 0,
      hitCost: power.available ? power.hitCost : 0, powerRequired: power.required, powerRules: power.rules,
      burnout: power.rules ? power.burnout : power.active && !power.suspended && equipmentData(item).burnout !== false};
    const boost = poweredRollChanges(power.rules);
    const original = [...game.user.targets].map(token => token.id);
    const bonuses = profiles.filter(profile => profile.attack).map(profile => ({label: profile.name, value: profile.attack}));
    if (position.penalty) bonuses.push({label: "Oversized Weapon", value: position.penalty});
    const flags = ["suppressive-fire", ...profiles.flatMap(profile => profile.flags), ...boost.flags];
    const results = [];
    let selection = original, firstRoll, burnoutRoll;
    const visibility = game.settings.get("core", "messageMode");
    try {
      for (const target of targets) {
        if (canvas.scene !== scene || canvas.level !== level || !sameTargets(selection)) return;
        if (scene.tokens.get(target.id) !== target || !canSee(target)) continue;
        selection = [target.id];
        canvas.tokens.setTargets(selection, {mode: "replace"});
        const additionalMods = [...item.traitModifiers, ...bonuses.map(mod => ({...mod})), ...boost.mods.map(mod => ({...mod}))];
        const opts = withRecoil({item, rof: 1, additionalMods, isRerollable: false, betterCombatRounds: 0,
          betterCombatSkipTargeting: true, sbsTargetingAction: action, title: `${title} · ${target.name}`,
          betterCombatSuppression: {point, regions, band, visibility},
          effectFlags: [...flags]}, recoilAdjustment(source, item));
        const roll = await actor.rollSkill(skill.id, opts);
        if (!roll || canvas.scene !== scene || canvas.level !== level || !sameTargets(selection)) return;
        if (scene.tokens.get(target.id) !== target || !canSee(target)) continue;
        firstRoll ??= roll;
        const naturalOne = firstTraitDieIsOne(roll);
        if (attack.burnout && !burnoutRoll && naturalOne) burnoutRoll = roll;
        results.push({uuid: target.uuid, name: target.name, band, total: roll.total, formula: roll.formula,
          outcome: suppressionOutcome(roll.total, roll.isCritfail), ...(naturalOne && {naturalOne}),
          ...(roll.terms[0]?.options?.["swade-better-effects"]?.roll && {flags: roll.terms[0].options["swade-better-effects"].roll})});
      }
    } finally {
      if (canvas.scene === scene && selection !== original && sameTargets(selection))
        canvas.tokens.setTargets(original.filter(id => scene.tokens.has(id)), {mode: "replace"});
    }
    if (!results.length || canvas.scene !== scene || canvas.level !== level || actor.items.get(item.id) !== item) return;
    const raises = results.filter(row => row.outcome === "raise");
    const selected = raises.length <= mode.rof ? raises.map(row => row.uuid) : null;
    attack.targets = results.map(({uuid, name, band}) => ({uuid, name, band, tn: 4}));
    if (!attack.rounds && !available(item, cost)) return warn("The weapon ran out of ammunition.");
    attack.burnedOut = await commitAttack(item, attack, burnoutRoll ?? firstRoll, {hit: raises.length > 0}) ?? null;
    if (!attack.rounds) await item.consume(cost);
    combatActionTaken(actor, {item, chatMessage: true});
    void playWeaponSound(item, "suppressiveFire", mode.rof > 1 ? `rof.${action}` : "attack", mode.rof, {broadcast: true});
    const message = await ChatMessage.create({speaker: ChatMessage.getSpeaker({actor, token: source}),
      content: `<h3>${title}</h3><p>${e(item.name)} · RoF ${mode.rof} · ${cost} rounds</p>`,
      flags: {[MODULE_ID]: {attack, suppression: {results, selected, rof: mode.rof}}}},
    {messageMode: visibility});
    if (message) {
      if (position.vulnerable) await exposeRangedAttacker(actor).catch(report);
      const gm = game.users.activeGM;
      if (game.user.isGM || !gm) await applyDistracted(message);
      else await gm.query(query, {messageId: message.id}).catch(report);
    }
    return message;
  } finally { active = false; }
}

async function applyDistracted(message, user = game.user) {
  const actors = new Set();
  for (const row of flag(message)?.results ?? []) {
    if (!["success", "raise"].includes(row.outcome)) continue;
    const token = foundry.utils.fromUuidSync(row.uuid);
    if (token?.parent?.id === message.speaker.scene && token.actor?.isOwner && (!token.hidden || user.isGM)) actors.add(token.actor);
  }
  for (const actor of actors) await actor.toggleStatusEffect("distracted", {active: true});
}

async function chooseHits(message, data) {
  if (choosing.has(message)) return;
  choosing.add(message);
  try {
    const raises = data.results.filter(row => row.outcome === "raise");
    const chosen = await foundry.applications.api.DialogV2.wait({window: {title: "Choose damage targets"}, classes: ["standard-form"], rejectClose: false,
      content: `<p>Choose up to ${data.rof} targets.</p>${raises.map(row =>
        `<label class="form-group"><input type="checkbox" name="hit" value="${e(row.uuid)}"> ${e(row.name)}</label>`).join("")}`,
      buttons: [{action: "save", label: "Confirm hits", default: true, callback: (_event, button) => new FormData(button.form).getAll("hit")}],
      render: (_event, app) => {
        const form = app.element.querySelector("form");
        form.addEventListener("change", () => {
          form.querySelector('[data-action="save"]').disabled = form.querySelectorAll('input[name="hit"]:checked').length > data.rof;
        });
      }});
    if (Array.isArray(chosen) && chosen.length <= data.rof && flag(message).selected === null)
      await message.setFlag(MODULE_ID, "suppression.selected", chosen);
  } finally { choosing.delete(message); }
}

export function installSuppression() {
  Hooks.on("moveToken", (token, movement) => {
    const turn = turnOf(token);
    const {origin, destination} = movement;
    if (turn && origin && destination && ["x", "y", "elevation"].some(key => origin[key] !== destination[key])) moved.set(token, turn);
  });
  CONFIG.queries[query] = ({messageId}, {user}) => {
    const message = game.messages.get(messageId);
    const attack = message?.getFlag(MODULE_ID, "attack");
    const item = attack?.itemUuid && foundry.utils.fromUuidSync(attack.itemUuid);
    const source = attack?.sourceTokenUuid && foundry.utils.fromUuidSync(attack.sourceTokenUuid);
    if (!game.user.isGM || message?.author.id !== user.id || !item?.actor?.testUserPermission(user, "OWNER")
      || !flag(message) || source?.actor !== item.actor || source?.parent?.id !== message.speaker.scene)
      throw new Error("This Suppressive Fire result is unavailable.");
    return applyDistracted(message, user);
  };
  Hooks.on("renderChatMessageHTML", (message, root) => {
    const data = flag(message);
    if (!data || message.isContentVisible === false) return;
    const sheet = document.createElement("section");
    sheet.className = "better-combat-suppression";
    if (data.selected === null && message.isOwner) {
      const choose = document.createElement("button");
      choose.type = "button";
      choose.textContent = "Choose hits";
      choose.addEventListener("click", () => void chooseHits(message, data).catch(report));
      sheet.append(choose);
    }
    const itemUuid = message.getFlag(MODULE_ID, "attack")?.itemUuid;
    const item = itemUuid && foundry.utils.fromUuidSync(itemUuid);
    const hits = new Set(data.selected);
    const api = effects();
    const applied = new Map(message.flags?.[MODULE_ID]?.automaticDamage?.map(result => [result.uuid, result]));
    for (const row of data.results) {
      const token = foundry.utils.fromUuidSync(row.uuid);
      if (!game.user.isGM && (!token || token.hidden)) continue;
      const hit = hits.has(row.uuid);
      const saved = token && api?.inlineDamageMessage?.(message, token.uuid);
      const line = document.createElement("div");
      line.className = "better-combat-suppression-row";
      const text = document.createElement("span");
      text.textContent = `${row.name} · ${row.total} · ${hit ? "Hit + Distracted" : row.outcome === "miss" ? "Miss" : row.outcome === "raise" && data.selected === null ? "Raise · Distracted" : "Distracted"}`;
      text.title = row.formula;
      line.append(text);
      const automatic = applied.get(row.uuid);
      if (automatic) {
        const damage = document.createElement("strong");
        damage.textContent = `Damage ${automatic.total}`;
        line.append(damage);
      } else if (saved ? game.user.isGM : hit && item?.isOwner && token) {
        const damage = document.createElement("button");
        damage.type = "button";
        damage.textContent = saved ? `Resolve ${saved.significantRoll.total}` : "Roll damage";
        damage.addEventListener("click", async () => {
          damage.disabled = true;
          try {
            const api = game.modules.get(MODULE_ID).api;
            if (saved) await api.resolveMessageDamage(saved, {tokens: [token]});
            else if (effects()?.rollInlineDamage) await effects().rollInlineDamage(message, row.uuid);
            else await api.rollAttackDamage(message, {token, raise: false});
          } catch (error) { report(error); }
          finally { damage.disabled = false; }
        });
        line.append(damage);
      } else if (saved) {
        const damage = document.createElement("strong");
        damage.textContent = `Damage ${saved.significantRoll.total}`;
        line.append(damage);
      }
      sheet.append(line);
    }
    (root.querySelector(".message-content") ?? root).append(sheet);
  });
}
import {exposeRangedAttacker, weaponPosition} from "./combat-positions.mjs";

import {MODULE_ID, attackSkill, combatActionTaken, isOffensive, report, wrapMethod} from "./shared.mjs";
import {getActionKey, withInventory} from "./equipment.mjs";
import {aimMacroUuid} from "./aim-library.mjs";
import {suppressionMacroUuid} from "./suppression-library.mjs";
import {t} from "./i18n.mjs";

const effectsId = "swade-better-effects";
const key = "aim";
const turnKey = "aimRollTurn";
const snapshots = new WeakMap();
const reminded = new WeakSet();
const notices = new WeakMap();
const lastAction = new WeakMap();
const spent = new WeakSet();
const aiming = actor => actor?.effects?.find(effect => effect.active && effect.flags?.[MODULE_ID]?.[key]);
const stateOf = effect => effect?.flags?.[MODULE_ID]?.[key];
const text = (key, data) => t(`${MODULE_ID}.Aim.${key}`, data);
const stamp = combat => combat.combatant ? `${combat.id}:${combat.round}:${combat.combatant.id}` : null;
const selectedTargets = () => [...game.user.targets].map(token => token.document ?? token);

export function aimTransition(state, previous, current) {
  if (previous.round === current.round && previous.combatantId === current.combatantId) return null;
  if (state.combatantId === previous.combatantId) {
    if (state.phase === "ready") return "remove";
    if (state.phase === "aiming") return state.combatantId === current.combatantId ? "ready" : "waiting";
  }
  if (state.combatantId === current.combatantId && (state.phase === "waiting"
    || state.phase === "aiming" && current.round > state.round)) return "ready";
  return null;
}

export async function aim(actor) {
  if (!actor?.isOwner) return;
  const combat = game.combat;
  const [target, other] = selectedTargets();
  const isTurn = () => combat?.started && combat.isActive && !combat.system?.awaitingNextRound && combat.combatant?.actor?.uuid === actor.uuid;
  if (!isTurn()) return ui.notifications.warn(text("TurnOnly"));
  if (!target?.actor || other || target.uuid === combat.combatant.token?.uuid)
    return ui.notifications.warn(text("TargetOne"));
  const turn = stamp(combat);
  const hasActed = () => lastAction.get(combat) === turn
    || game.messages.contents.some(message => message.flags?.[MODULE_ID]?.[turnKey] === turn);
  if (hasActed()) return ui.notifications.warn(text("EntireTurn"));
  if (stateOf(aiming(actor))?.combatId === combat.id) return ui.notifications.info(text("AlreadyAiming"));
  const mode = await foundry.applications.api.DialogV2.wait({
    window: {title: text("Title")}, classes: ["standard-form", "better-combat-dialog", "better-combat-ammo-window"],
    rejectClose: false,
    buttons: [{action: "bonus", label: text("Bonus")}, {action: "penalties", label: text("Penalties")}]
  });
  if (mode !== "bonus" && mode !== "penalties") return;
  return withInventory(actor, async () => {
    if (!isTurn() || stamp(combat) !== turn || hasActed()) return ui.notifications.warn(text("EntireTurn"));
    if (stateOf(aiming(actor))?.combatId === combat.id) return ui.notifications.info(text("AlreadyAiming"));
    const state = {combatId: combat.id, combatantId: combat.combatant.id, targetUuid: target.uuid,
      userId: game.user.id, mode, phase: "aiming", round: combat.round};
    const ActiveEffect = CONFIG.ActiveEffect.documentClass;
    const effect = await ActiveEffect.fromStatusEffect("aiming", {parent: actor});
    if (!isTurn() || stamp(combat) !== turn || hasActed()) return ui.notifications.warn(text("EntireTurn"));
    const changes = {[`flags.${MODULE_ID}.${key}`]: state, disabled: false};
    const existing = actor.effects.get(effect.id);
    if (!existing) effect.updateSource(changes);
    const applied = await (existing ? existing.update(changes) : ActiveEffect.create(effect.toObject(), {parent: actor, keepId: true}));
    if (applied) combatActionTaken(actor, {preserveAim: true});
    return applied;
  });
}

function eligibleAim(actor) {
  const effect = aiming(actor), state = stateOf(effect);
  const combat = game.combat;
  if (state?.phase !== "ready" || spent.has(effect) || !combat?.started || combat.system?.awaitingNextRound
    || combat.id !== state.combatId || combat.combatant?.id !== state.combatantId) return null;
  const [target, other] = selectedTargets();
  return !other && target?.uuid === state.targetUuid ? effect : null;
}

const penaltyTag = /(?:^|-)(?:range|cover|called-shot|scale|speed)(?:-penalty)?$/;

function aimPenalty(modifier) {
  if (modifier.aim || modifier.ignore || !(Number(modifier.value) < 0)) return false;
  const label = String(modifier.label ?? "");
  const names = ["SWADE.ScaleDifference", "SWADE.CalledShot.Hand", "SWADE.CalledShot.HeadOrVitals", "SWADE.CalledShot.Limbs",
    ...Object.values(CONFIG.SWADE.rollModifiers.range.modifiers).map(mod => mod.label),
    ...Object.values(CONFIG.SWADE.rollModifiers.cover.modifiers).map(mod => mod.label)];
  const calledShot = game.i18n.format("swade-better-called-shots.UI.CalledShot_a6212f9fa6", {p0: ""}).trim();
  return (Array.isArray(modifier.flags) && modifier.flags.some(flag => penaltyTag.test(flag)))
    || /^(?:range|(?:light |medium |heavy |near[ -]total )?cover|called shot|scale|speed|target speed)(?:[\s:·-]|$)| (?:range|cover)$|^SWADE\.(?:Range|Cover|CalledShot|Speed|TargetSpeed)/i.test(label)
    || names.some(name => label === name || label === game.i18n.localize(name))
    || !!calledShot && calledShot !== "swade-better-called-shots.UI.CalledShot_a6212f9fa6" && label.startsWith(calledShot);
}

export function aimCredit(mode, modifiers) {
  if (mode === "bonus") return 2;
  return Math.min(4, modifiers.reduce((sum, modifier) => sum + (aimPenalty(modifier) ? -Number(modifier.value) : 0), 0));
}

function rememberAttack(actor, skill, roll, _mods, options) {
  if (options.suppressChat || options.sbeRequest || options.sbeOpposition || options.sbeResponse || options.sbsResistance
    || options.effectFlags?.some(flag => ["test", "support", "opposed"].includes(flag))) return;
  const isAttack = options.item && isOffensive(options.item, getActionKey(options.item, options))
    || options.effectFlags?.includes("attack") || !options.item && attackSkill(skill);
  if (!isAttack) return;
  const effect = eligibleAim(actor);
  if (effect) snapshots.set(roll, {effect, actor, mode: stateOf(effect).mode ?? "bonus"});
}

function installAimModifiers() {
  const prototype = game.swade.RollDialog.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "modifiers");
  if (!descriptor?.get) return;
  Object.defineProperty(prototype, "modifiers", {...descriptor, get() {
    const list = descriptor.get.call(this);
    const entry = snapshots.get(this.ctx?.roll);
    if (!entry) return list;
    const {actor, effect, mode} = entry;
    const value = eligibleAim(actor) === effect ? aimCredit(mode, list) : 0;
    const index = list.findIndex(modifier => modifier.aim);
    const label = text(mode === "bonus" ? "Title" : "PenaltyModifier");
    if (!value) {
      if (index >= 0) list.splice(index, 1);
    } else if (index < 0 || list[index].value !== value || list[index].label !== label) {
      const effects = game.modules.get(effectsId)?.api;
      const adjusted = effects?.resolveTrait?.({context: {hasRoll: true, roll: ["attack"]},
        attackerRules: [{selector: "global:attack", type: "add", value, label}]});
      const modifier = {...(adjusted?.applied[0] ?? {label, value}), aim: true, ignore: list[index]?.ignore ?? false};
      if (index < 0) list.push(modifier);
      else list[index] = modifier;
    }
    return list;
  }});
}

function actorFor(message) {
  return message.speakerActor ?? ChatMessage.getSpeakerActor(message.speaker);
}

function controlsAim(actor, user = game.user) {
  const gm = game.users.activeGM;
  return actor?.isOwner && (gm ? gm.id === game.user.id : game.user.id === user?.id);
}

function actionTaken(actor, userId) {
  const combat = game.combat;
  if (!actor || !combat?.started || combat.system?.awaitingNextRound || combat.combatant?.actor?.uuid !== actor.uuid) return;
  lastAction.set(combat, stamp(combat));
  const effect = aiming(actor);
  if (!effect || spent.has(effect) || stateOf(effect).combatantId !== combat.combatant.id) return;
  const author = game.users.get(userId);
  const authority = author?.active && actor.testUserPermission(author, "OWNER") ? author : game.users.activeGM;
  if (authority?.id !== game.user.id || !actor.isOwner) return;
  spent.add(effect);
  void withInventory(actor, () => actor.effects.has(effect.id) ? effect.delete() : undefined).catch(error => {
    spent.delete(effect);
    report(error);
  });
}

function remind(effect) {
  const state = stateOf(effect);
  if (state?.phase !== "ready" || state.userId !== game.user.id || reminded.has(effect)
    || state.combatId !== game.combat?.id || state.combatantId !== game.combat.combatant?.id
    || game.combat.system?.awaitingNextRound) return;
  reminded.add(effect);
  const prompt = new foundry.applications.api.DialogV2({
    window: {title: text("Title")}, classes: ["standard-form", "better-combat-dialog", "better-combat-ammo-window"], position: {width: 400},
    content: `<p>${text("Reminder")}</p>`,
    buttons: [{action: "acknowledge", label: text("Acknowledge"), default: true}]
  });
  notices.set(effect, prompt);
  void prompt.render({force: true}).catch(report);
}

export function installAim() {
  installAimModifiers();
  Hooks.on("renderApplicationV2", (app, root) => {
    if (app instanceof game.swade.RollDialog && snapshots.has(app.ctx.roll))
      root.querySelector('[data-group="attack"][data-mod-id="aiming"]')?.closest("li")?.remove();
  });
  Hooks.on("swadePreRollSkill", rememberAttack);
  Hooks.on("swadePreRollAttribute", rememberAttack);
  Hooks.on("preCreateChatMessage", message => {
    if (!message.rolls?.length) return;
    const actor = actorFor(message);
    const combat = game.combat;
    if (combat?.started && !combat.system?.awaitingNextRound && combat.combatant?.actor?.uuid === actor?.uuid)
      message.updateSource({[`flags.${MODULE_ID}.${turnKey}`]: stamp(combat)});
  });
  Hooks.on("createChatMessage", (message, _options, userId) => {
    if (message.rolls?.length) actionTaken(actorFor(message), userId);
  });
  Hooks.on("swadeBetterCombatActionTaken", (actor, detail) => {
    if (!detail?.preserveAim) actionTaken(actor, game.user.id);
  });
  Hooks.on("swadeConsumeItem", item => {
    if (item.type === "consumable") actionTaken(item.actor, game.user.id);
  });
  wrapMethod(CONFIG.Item.documentClass.prototype, "reload", async function (original, ...args) {
    const result = await original(...args);
    if (result === true) actionTaken(this.actor, game.user.id);
    return result;
  });
  wrapMethod(CONFIG.Macro.documentClass.prototype, "execute", async function (original, scope, ...args) {
    const actor = scope?.item?.actor;
    const action = actor && ![aimMacroUuid, suppressionMacroUuid].includes(this.uuid) && this.canExecute;
    const result = await original(scope, ...args);
    if (action && result !== false) actionTaken(actor, game.user.id);
    return result;
  });
  Hooks.on("combatTurnChange", (combat, previous, current) => {
    if (combat.system?.awaitingNextRound) return;
    for (const id of new Set([previous.combatantId, current.combatantId])) {
      const actor = combat.combatants.get(id)?.actor;
      const effect = aiming(actor), state = stateOf(effect);
      if (state?.combatId !== combat.id || state.combatantId !== id || !controlsAim(actor)) continue;
      void withInventory(actor, async () => {
        if (!actor.effects.has(effect.id)) return;
        const next = aimTransition(stateOf(effect), previous, current);
        if (next === "remove") await effect.delete();
        else if (next) await effect.setFlag(MODULE_ID, key, {...stateOf(effect), phase: next});
      }).catch(report);
    }
  });
  const clearCombatAim = (combat, combatants = combat.combatants) => {
    if (!combat) return;
    for (const {actor} of combatants) {
      const effect = aiming(actor);
      if (stateOf(effect)?.combatId === combat.id && controlsAim(actor)) void effect.delete().catch(report);
    }
  };
  Hooks.on("deleteCombat", combat => clearCombatAim(combat));
  Hooks.on("deleteCombatant", combatant => clearCombatAim(combatant.parent, [combatant]));
  Hooks.once("ready", () => remind(aiming(game.combat?.combatant?.actor)));
  Hooks.on("updateActiveEffect", remind);
  Hooks.on("deleteActiveEffect", effect => {
    const prompt = notices.get(effect);
    if (prompt) void prompt.close().catch(report);
    notices.delete(effect);
  });
}

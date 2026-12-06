import {attackRollShots, attackSource} from "./attacks.mjs";
import {MODULE_ID, calledShotFor, wrapMethod} from "./shared.mjs";
import {chooseSound, compileSoundRules} from "./sfx-rules.mjs";
import {sfxEngineSetting} from "./sfx-engine-settings.mjs";
import {playCombatSound} from "./weapon-sfx.mjs";

const effectsId = "swade-better-effects";
const detailKey = "betterCombatSfx";
const woundKey = "system.wounds.value";
const incapacitated = "incapacitated";
const rangeFlags = new Set(["short-range", "medium-range", "long-range", "extreme-range"]);
const outcomeFlag = /^(?:success|fail|critical-failure|raise-\d+)$/;
const moving = new WeakMap();
const macroActions = new Map();
let library = compileSoundRules([]);

export function setSfxEngineRules(entries) {
  library = compileSoundRules(entries);
}

const effectsApi = () => game.modules.get(effectsId)?.api;
const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);
const forActor = (trigger, actor) => library.forActor(trigger, actor?.name);
const warn = error => console.warn(`${MODULE_ID} | SFX Engine`, error);
const local = userId => userId === game.user.id;
const readiedShield = actor => !!(actor?.itemTypes?.shield ?? actor?.items ?? []).some(item => item.type === "shield" && item.isReadied);
const memoize = fn => {
  let done = false;
  let value;
  return () => {
    if (!done) { value = fn(); done = true; }
    return value;
  };
};

function play(rules, event) {
  if (!rules.length) return;
  const selected = chooseSound(rules, event, event.testPredicate);
  if (!selected) return;
  const broadcast = () => { void playCombatSound(selected.src, {broadcast: true}).catch(warn); };
  if (selected.delay > 0) setTimeout(broadcast, selected.delay);
  else broadcast();
}

function eventDetails({actor, source, target, defender, item, effect, result, band, raises, critical, rollContext, shield, actorFlags, combatRoll}) {
  const effects = effectsApi();
  const flags = (doc, token) => doc ? effects?.getFlags?.(doc, token) ?? [] : [];
  const combined = (doc, token) => [...flags(doc, token), ...flags(token)];
  const token = target?.actor === actor ? target : source?.actor === actor ? source : actor?.token;
  const context = memoize(() => {
    const context = rollContext?.();
    let roll = context?.roll ?? [];
    const range = band ? `${band}-range` : context?.attackRanges?.find(entry => entry.uuid === target?.uuid)?.flag;
    if (range && !roll.includes(range)) roll = [...roll.filter(flag => !rangeFlags.has(flag)), range];
    if (result && combatRoll) {
      const outcome = result === "hit" || result === "distracted"
        ? raises ? [`raise-${raises}`, "success"] : ["success"]
        : critical ? ["critical-failure", "fail"] : ["fail"];
      roll = [...roll.filter(flag => !outcomeFlag.test(flag)), ...outcome];
    }
    return {...context, roll, hasRoll: context?.hasRoll ?? !!combatRoll};
  });
  const lookups = {
    actor: actorFlags ?? memoize(() => combined(actor, token)),
    target: memoize(() => combined(target?.actor, target)),
    attacker: memoize(() => context().attacker ?? combined(source?.actor, source)),
    item: memoize(() => context().item ?? flags(typeof item === "function" ? item() : item))
  };
  return {effect, result, testPredicate: effects?.testPredicate,
    hasShield: shield ?? memoize(() => combatRoll && !defender ? undefined : readiedShield(defender ?? actor)),
    flagContext: key => key === "actor" ? {actor: lookups.actor()}
      : {...context(), ...(lookups[key] && {[key]: lookups[key]()}),
        ...(key === "item" && item && {hasRoll: true})}};
}

function actorSound(trigger, actor, details = {}) {
  const rules = forActor(trigger, actor);
  if (rules.length) play(rules, eventDetails({actor, ...details}));
}

function damageSound(trigger, actor, detail, effect) {
  const rules = forActor(trigger, actor);
  if (!rules.length) return;
  const message = detail?.messageId && game.messages.get(detail.messageId);
  const rollContext = memoize(() => {
    const context = message && effectsApi()?.getRollContext?.(message);
    return detail?.rollFlags ? {...context, roll: detail.rollFlags, hasRoll: true} : context;
  });
  play(rules, eventDetails({actor, effect,
    source: resolve(detail?.sourceUuid ?? message?.flags?.[MODULE_ID]?.attack?.sourceTokenUuid),
    target: resolve(detail?.targetUuid), item: () => detail?.itemUuid ? resolve(detail.itemUuid) : message && attackSource(message),
    rollContext}));
}

function actionSound(actor, details) {
  const macro = macroActions.get(actor?.uuid);
  if (macro?.played) return;
  if (macro) macro.played = true;
  actorSound("action", actor, details);
}

export function suppressionSoundShots(suppression, selectionPhase = false) {
  const selected = suppression?.selected;
  const hits = new Set(selected);
  return (suppression?.results ?? []).flatMap((row, shot) => {
    if (selectionPhase ? row.outcome !== "raise" || !selected : row.outcome === "raise" && selected === null) return [];
    const result = hits.has(row.uuid) ? "hit" : row.outcome === "miss" ? "miss" : "distracted";
    return [{...row, result, shot}];
  });
}

function attackSounds(message, attack, actor, base, selectionPhase = false) {
  const outgoing = forActor("attack", actor);
  if (!outgoing.length && !library.has("attacked")) return;
  const called = calledShotFor(message);
  const targetRecords = attack.targets ?? [];
  const targets = new Map();
  const heard = new Set();
  const effects = effectsApi();
  const roll = message.significantRoll;
  const rollContext = attack.suppression ? memoize(() => ({
    hasRoll: true, roll: ["suppressive-fire", ...(attack.profiles ?? []).flatMap(profile => profile.flags ?? [])]
  })) : base.rollContext;
  const outgoingNeedsOutcome = outgoing.some(rule => rule.needsOutcome);
  const targetInfo = row => {
    if (row && !targets.has(row.uuid)) {
      const target = resolve(row.uuid);
      targets.set(row.uuid, {target, incoming: forActor("attacked", target?.actor),
        shield: memoize(() => readiedShield(target?.actor)),
        targetFlags: memoize(() => [...effects?.getFlags?.(target?.actor, target) ?? [], ...effects?.getFlags?.(target) ?? []])});
    }
    return targets.get(row?.uuid) ?? {};
  };
  const emit = (row, shot, result, {raises, critical, flags} = {}) => {
    const {target, incoming = [], shield, targetFlags} = targetInfo(row);
    if (!incoming.length && !outgoing.length) return;
    const context = flags ? () => ({...rollContext(), roll: flags}) : rollContext;
    const details = {...base, target, defender: target?.actor, result, raises, critical, shield,
      band: row?.band, rollContext: context, combatRoll: true};
    if (incoming.length) play(incoming, eventDetails({...details, actor: target.actor, actorFlags: targetFlags}));
    if (outgoing.length && !heard.has(shot)) {
      heard.add(shot);
      play(outgoing, eventDetails({...details, actor}));
    }
  };

  if (attack.suppression) {
    for (const row of suppressionSoundShots(message.flags?.[MODULE_ID]?.suppression, selectionPhase))
      emit(row, row.shot, row.result, {flags: row.flags, raises: row.outcome === "raise" ? Math.max(1, Math.floor((row.total - 4) / 4)) : 0});
    return;
  }
  const shotsFor = attackRollShots(message, attack);
  const records = called?.tokenUuid ? [{...targetRecords.find(row => row.uuid === called.tokenUuid),
    uuid: called.tokenUuid, tn: called.targetNumber}] : targetRecords;
  const critical = message.isCritfail ?? roll?.isCritfail;
  for (const row of records) {
    const {target, incoming} = targetInfo(row);
    if (!incoming.length && !outgoing.length) continue;
    const needsOutcome = outgoingNeedsOutcome || incoming.some(rule => rule.needsOutcome);
    const context = needsOutcome && !called && target && effects?.traitAdjustment ? rollContext() : null;
    const adjustment = context?.traitTargetUuid === row.uuid ? 0
      : context ? effects.traitAdjustment(context, target).value - (context.traitApplied ?? 0) : 0;
    for (const shot of shotsFor(row, adjustment, row.tn, critical))
      emit(row, shot.shot, shot.hit ? "hit" : "miss", {raises: shot.raises, critical});
  }
  if (outgoing.length) {
    for (const shot of shotsFor(undefined, 0, roll?.targetNumber ?? 4, critical)) {
      if (!heard.has(shot.shot))
        emit(null, shot.shot, shot.hit ? "hit" : "miss", {raises: shot.raises, critical});
    }
  }
}

function messageSounds(message, _options, userId, selectionPhase = false) {
  if (!local(userId)) return;
  const attack = message.flags?.[MODULE_ID]?.attack;
  const attacking = attack?.kind && (library.has("attack") || library.has("attacked"));
  if (!attacking && (selectionPhase || !library.has("action"))) return;
  const roll = message.significantRoll;
  if (roll?.options?.[MODULE_ID]?.automaticTrait) return;
  if (!attack?.suppression && (roll?.options?.rollType !== "trait" || roll.rerollMode || roll.options.rerollMode)) return;
  const source = resolve(attack?.sourceTokenUuid) || game.scenes?.get(message.speaker?.scene)?.tokens?.get(message.speaker?.token);
  const actor = message.speakerActor ?? source?.actor;
  const base = {source, item: memoize(() => attackSource(message)),
    rollContext: memoize(() => effectsApi()?.getRollContext?.(message))};
  if (!selectionPhase) actionSound(actor, base);
  if (attacking) attackSounds(message, attack, actor, base, selectionPhase);
}

function soundEffect(effect, options, userId, created = false) {
  if (!local(userId) || !effect.active || !(library.has("effect") || library.has("incapacitated"))) return;
  const actor = effect.target ?? effect.parent;
  if (actor?.documentName !== "Actor" || actor.pack || effect.parent?.pack) return;
  const before = options[detailKey]?.effects?.[effect.uuid];
  if (!created && !before) return;
  const detail = options[detailKey];
  if (created || !before.active) damageSound("effect", actor, detail, effect);
  if (effect.statuses.has(incapacitated) && (created || !before.incapacitated)
    && !(actor.appliedEffects ?? []).some(other => other !== effect && other.active && other.statuses.has(incapacitated))) {
    damageSound("incapacitated", actor, detail, effect);
  }
}

function movementSounds(token, movement, _options, user) {
  if (!local(user?.id) || !(library.has("moveStart") || library.has("moveEnd"))) return;
  const actor = token.actor;
  const current = moving.get(token);
  if (current?.finished === movement.finished) {
    current.animation = movement.animation;
    return;
  }
  if (!movement.passed.waypoints.some(point => ["x", "y", "elevation", "level"]
    .some(key => point[key] !== undefined && point[key] !== movement.origin[key]))) return;
  if (!forActor("moveStart", actor).length && !forActor("moveEnd", actor).length) return;
  const state = {finished: movement.finished, animation: movement.animation};
  moving.set(token, state);
  const start = Promise.resolve(movement.animation?.started).then(() => actorSound("moveStart", actor, {source: token}));
  void Promise.all([start, movement.finished]).then(async () => {
    await state.animation?.ended;
    actorSound("moveEnd", actor, {source: token});
  }).catch(warn).finally(() => { if (moving.get(token) === state) moving.delete(token); });
}

export function installSfxEngine() {
  setSfxEngineRules(game.settings.get(MODULE_ID, sfxEngineSetting));
  Hooks.on("createChatMessage", messageSounds);
  Hooks.on("preUpdateChatMessage", (message, changes, options, userId) => {
    if (!local(userId) || !(library.has("attack") || library.has("attacked"))
      || message.flags?.[MODULE_ID]?.suppression?.selected !== null) return;
    const path = `flags.${MODULE_ID}.suppression.selected`;
    const selected = changes[path] ?? foundry.utils.getProperty(changes, path);
    if (Array.isArray(selected)) (options[detailKey] ??= {}).suppression = true;
  });
  Hooks.on("updateChatMessage", (message, _changes, options, userId) => {
    if (options[detailKey]?.suppression) messageSounds(message, options, userId, true);
  });
  Hooks.on("swadeBetterCombatActionTaken", (actor, detail) => {
    if (!detail?.chatMessage) actionSound(actor, {item: detail?.item});
  });
  Hooks.on("swadeConsumeItem", item => {
    if (item.type === "consumable") actionSound(item.actor, {item});
  });
  wrapMethod(CONFIG.Item.documentClass.prototype, "reload", async function (original, ...args) {
    const result = await original(...args);
    if (result === true) actionSound(this.actor, {item: this});
    return result;
  });
  wrapMethod(CONFIG.Macro?.documentClass?.prototype, "execute", async function (original, scope, ...args) {
    const item = scope?.item;
    const actor = item?.actor;
    if (!this.canExecute || !forActor("action", actor).length || macroActions.has(actor.uuid))
      return original(scope, ...args);
    macroActions.set(actor.uuid, {played: false});
    try {
      const result = await original(scope, ...args);
      if (result !== false) actionSound(actor, {item});
      return result;
    } finally { macroActions.delete(actor.uuid); }
  });
  Hooks.on("preUpdateActor", (actor, changes, options, userId) => {
    if (!local(userId) || !forActor("wound", actor).length) return;
    const value = changes[woundKey] ?? foundry.utils.getProperty(changes, woundKey);
    if (Number.isFinite(value) && value > actor.system.wounds?.value)
      ((options[detailKey] ??= {}).wounds ??= {})[actor.uuid] = actor.system.wounds.value;
  });
  Hooks.on("updateActor", (actor, _changes, options, userId) => {
    if (!local(userId)) return;
    const detail = options[detailKey];
    if (actor.system.wounds?.value > detail?.wounds?.[actor.uuid]) damageSound("wound", actor, detail);
  });
  Hooks.on("swadeBetterCombatWoundOverflow", (actor, detail) => damageSound("wound", actor, detail));
  Hooks.on("preUpdateActiveEffect", (effect, changes, options, userId) => {
    if (!local(userId) || !(library.has("effect") || library.has("incapacitated"))) return;
    const active = effect.active;
    const hadIncapacitation = active && effect.statuses.has(incapacitated);
    if (active && (!Object.hasOwn(changes, "statuses") || hadIncapacitation)) return;
    ((options[detailKey] ??= {}).effects ??= {})[effect.uuid] = {active, incapacitated: hadIncapacitation};
  });
  Hooks.on("createActiveEffect", (effect, options, userId) => soundEffect(effect, options, userId, true));
  Hooks.on("updateActiveEffect", (effect, _changes, options, userId) => soundEffect(effect, options, userId));
  Hooks.on("moveToken", movementSounds);
  Hooks.on("combatTurnChange", (combat, previous, current) => {
    if (!library.has("turn") || !combat.started || combat.system?.awaitingNextRound || !current.combatantId
      || previous.round === current.round && previous.combatantId === current.combatantId && previous.turn === current.turn) return;
    const combatant = combat.combatants.get(current.combatantId);
    if (!combatant?.actor) return;
    const authority = game.users.activeGM ?? game.users.find(user => user.active && combatant.actor.testUserPermission(user, "OWNER"));
    if (authority?.isSelf) actorSound("turn", combatant.actor, {source: combatant.token});
  });
}

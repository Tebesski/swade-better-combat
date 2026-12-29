import {MODULE_ID, wrapMethod} from "./shared.mjs";
import {attachmentEffectName, attachmentEffectSource, isAttachmentEffectLink, linkedAttachmentSource,
  referenceUuid, resolveAttachmentSource} from "./attachment-effect-links.mjs";
export {attachmentEffectName, attachmentEffectSource};

const sourceKey = "attachmentEffectSource";
const projected = new WeakMap();
const projectedCopies = new WeakMap();
const projectedIds = new WeakMap();
const betterEffects = "swade-better-effects";
const convertsLightUnits = effect => attachmentEffectSource(effect)?.distanceUnit === "ft"
  && (projectedCopies.has(effect) || !!effect.flags?.[MODULE_ID]?.gearToggleEffect);
export const attachmentEffects = item => item?.effects?.filter(attachmentEffectSource) ?? [];

function attachmentData(effect, reference) {
  const data = effect.toObject();
  data.origin = null;
  data.transfer = false;
  data.disabled = false;
  data.start = null;
  data.duration = {};
  const flags = data.flags ??= {};
  (flags[MODULE_ID] ??= {})[sourceKey] = reference;
  const sourceFlags = flags[betterEffects];
  if (sourceFlags) for (const key of ["templateUuid", "lingeringState", "lingeringParent", "lingeringProgress", "lingeringAppliedTurn", "lingeringSource"])
    delete sourceFlags[key];
  return data;
}

export async function droppedAttachmentEffects(data, attachment) {
  const Effect = CONFIG.ActiveEffect.documentClass;
  const dropped = data.type === "ActiveEffect" ? await Effect.fromDropData(data)
    : data.type === "Item" ? await CONFIG.Item.documentClass.fromDropData(data) : null;
  if (!dropped?.testUserPermission(game.user, "LIMITED")) return [];
  const sources = dropped.documentName === "ActiveEffect" ? [dropped]
    : [`${betterEffects}.effect`, "effect"].includes(dropped.type) ? dropped.effects : [];
  const existing = new Set(attachmentEffects(attachment).map(effect => attachmentEffectSource(effect).uuid));
  return Array.from(sources).flatMap(effect => {
    const reference = attachmentEffectSource(effect);
    const uuid = isAttachmentEffectLink(reference?.uuid) ? reference.uuid : effect.uuid;
    if (effect.parent === attachment || existing.has(uuid)) return [];
    existing.add(uuid);
    const source = uuid === effect.uuid ? effect : linkedAttachmentSource(effect) ?? effect;
    const data = attachmentData(source, {...reference, uuid});
    for (const key of ["_id", "_stats", "folder", "sort"]) delete data[key];
    return [data];
  });
}

function projectedId(attachment, effect) {
  const key = `${attachment.id}:${effect.id}`;
  const cached = projectedIds.get(effect);
  if (cached?.key === key) return cached.id;
  // Include both IDs so multiple copies of the same attachment remain distinct.
  let hash = 14695981039346656037n;
  for (const char of key)
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.charCodeAt(0))) * 1099511628211n);
  const id = `bcf${hash.toString(36).padStart(13, "0")}`;
  projectedIds.set(effect, {key, id});
  return id;
}

function resolveAttachmentSkill(data, actor) {
  const skill = attachmentEffectSource(data)?.skill;
  if (!skill || !actor?.itemTypes?.skill) return;
  const skills = actor.itemTypes.skill;
  if (skills.some(item => item.name === skill.name)) return;
  const match = skills.find(item => item.system.swid === skill.swid);
  if (!match) return;
  const key = `@Skill{${skill.name}}[system.die.modifier]`;
  for (const change of data.system?.changes ?? []) {
    if (change.key === key) change.key = `@Skill{${match.id}}[system.die.modifier]`;
  }
}

export function projectAttachmentEffects(host, attachments) {
  const effects = host.effects;
  if (!effects) return;
  const old = projected.get(host);
  if (!old && !attachments.length) return;
  const current = new Map();
  const equal = globalThis.foundry?.utils?.equals;
  for (const attachment of attachments) for (const effect of attachmentEffects(attachment)) {
    const id = projectedId(attachment, effect);
    const prior = old?.get(id);
    const present = effects.get(id);
    if (present && present !== prior?.copy) continue;
    const source = linkedAttachmentSource(effect, host.actor);
    const data = source ? attachmentData(source, attachmentEffectSource(effect)) : effect.toObject();
    data.name = attachmentEffectName(effect, source ?? effect);
    data._id = id;
    data.origin = attachment.uuid;
    data.transfer = data.type !== "modifier";
    data.start = null;
    data.duration = {};
    resolveAttachmentSkill(data, host.actor);
    if (present && equal?.(prior.data, data)) {
      // Preserve identity while allowing the host's normal preparation to recalculate the effect.
      projectedCopies.set(present, effect);
      current.set(id, prior);
      continue;
    }
    const copy = effects.createDocument(data);
    projectedCopies.set(copy, effect);
    effects.set(id, copy, {modifySource: false});
    current.set(id, {copy, data});
  }
  if (old) for (const [id, {copy}] of old) {
    if (!current.has(id) && effects.get(id) === copy) effects.delete(id, {modifySource: false});
  }
  if (current.size > 1) {
    const order = [...current.keys()];
    if ([...effects.keys()].filter(id => current.has(id)).some((id, index) => id !== order[index])) {
      for (const id of order) effects.delete(id, {modifySource: false});
      for (const [id, {copy}] of current) effects.set(id, copy, {modifySource: false});
    }
  }
  if (current.size) projected.set(host, current);
  else if (old) projected.delete(host);
}

export function editAttachmentEffect(effect, {standard = false} = {}) {
  const attachmentEffect = projectedCopies.get(effect) ?? effect;
  if (attachmentEffect.parent?.type !== `${MODULE_ID}.attachment` || !attachmentEffectSource(attachmentEffect)) return;
  const linked = isAttachmentEffectLink(referenceUuid(attachmentEffect));
  if (!linked && attachmentEffect === effect) return;
  return (async () => {
    const source = linked ? await resolveAttachmentSource(attachmentEffect) : attachmentEffect;
    if (!source || !source.testUserPermission(game.user, "LIMITED")) {
      ui.notifications.warn("The original attachment effect is unavailable or you lack permission to view it.");
      return;
    }
    const aegis = game.modules.get(betterEffects)?.api?.openAegis;
    if (!standard && source.isOwner && !source.compendium?.locked && aegis && source.type !== "modifier") return aegis(source.parent, source);
    return source.sheet.render({force: true});
  })().catch(error => ui.notifications.error(error.message, {console: true}));
}

export function installAttachmentEffectGuards() {
  wrapMethod(globalThis.foundry?.applications?.sheets?.ActiveEffectConfig?.prototype, "render", function (original, ...args) {
    return editAttachmentEffect(this.document, {standard: true}) ?? original(...args);
  });
  wrapMethod(CONFIG.ActiveEffect.documentClass, "applyChange", function (original, target, change, ...args) {
    if (target.documentName === "Token" && change.key === "light" && convertsLightUnits(change.effect)) {
      const units = String(target.parent?._source.grid.units ?? "").trim().toLowerCase();
      const scale = /^(m|met(er|re)s?)$/.test(units) ? 0.3048
        : /^(yds?\.?|yards?)$/.test(units) ? 1 / 3 : /^(in\.?|inch(es)?|["″])$/.test(units) ? 1 / 6 : 1;
      if (scale !== 1) change = {...change, value: {...change.value, bright: change.value.bright * scale, dim: change.value.dim * scale}};
    }
    return original(target, change, ...args);
  });
  const allowEdit = effect => {
    if (!projectedCopies.has(effect)) return;
    ui.notifications.warn("Edit or remove this effect on the attachment’s sheet.");
    return false;
  };
  Hooks.on("preUpdateActiveEffect", (effect, changes) => {
    if (allowEdit(effect) === false) return false;
    if (effect.parent?.type === `${MODULE_ID}.attachment` && isAttachmentEffectLink(referenceUuid(effect))) {
      ui.notifications.warn("Edit the original effect to update this attachment.");
      return false;
    }
    if (attachmentEffectSource(effect) && changes.transfer) changes.transfer = false;
  });
  Hooks.on("preDeleteActiveEffect", allowEdit);
}

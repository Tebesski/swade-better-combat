import {MODULE_ID} from "./shared.mjs";

const attachmentType = `${MODULE_ID}.attachment`;
const worldPattern = /^(Item\.[^.]+)\.ActiveEffect\.([^.]+)$/;
const packPattern = /^(Compendium\.([^.]+\.[^.]+)\.(?:Item\.)?[^.]+)\.ActiveEffect\.([^.]+)$/;
const packSources = new Map();
const packLoads = new Map();
const linkedSources = new Set();
const uses = new WeakMap();
const pending = new Set();
let scheduled = false;

export const attachmentEffectSource = effect => effect?.flags?.[MODULE_ID]?.attachmentEffectSource;
export const referenceUuid = effect => attachmentEffectSource(effect)?.uuid;
export const isAttachmentEffectLink = uuid => typeof uuid === "string" && (worldPattern.test(uuid) || packPattern.test(uuid));

function sourceEffect(item, id) {
  return item?.documentName === "Item" && item.type !== attachmentType ? item.effects.get(id) : undefined;
}

export function clearAttachmentEffectUses(actor) {
  uses.delete(actor);
}

function queueSourceRefresh(uuid) {
  pending.add(uuid);
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    const changed = [...pending];
    const changedSet = new Set(changed);
    pending.clear();
    const actors = new Set(game.actors);
    for (const token of globalThis.canvas?.tokens?.placeables ?? []) {
      if (!token.document.actorLink && !token.document.isLazyDelta && token.actor) actors.add(token.actor);
    }
    for (const actor of actors) {
      const refs = uses.get(actor);
      if (!refs || !changed.some(uuid => refs.has(uuid))) continue;
      actor.reset();
      const tokens = actor.isToken ? [actor.token] : actor.getActiveTokens(true, true);
      for (const token of tokens) token?._onRelatedUpdate();
      actor.render(false);
    }
    for (const app of foundry.applications.instances.values()) {
      if (app.document?.type === attachmentType && app.document.effects.some(effect => changedSet.has(referenceUuid(effect)))) {
        void app.refreshEffectRows?.().catch(error => console.error(`${MODULE_ID} | Attachment effects`, error));
      }
    }
  });
}

function loadPackSource(uuid, match) {
  const entry = {itemUuid: match[1], pack: match[2], effectId: match[3], effect: packSources.get(uuid)?.effect};
  packSources.set(uuid, entry);
  let request = packLoads.get(entry.itemUuid);
  if (!request) {
    request = Promise.resolve().then(() => foundry.utils.fromUuid(entry.itemUuid)).finally(() => {
      if (packLoads.get(entry.itemUuid) === request) packLoads.delete(entry.itemUuid);
    });
    packLoads.set(entry.itemUuid, request);
  }
  void request.then(item => {
    if (packSources.get(uuid) !== entry) return;
    entry.effect = sourceEffect(item, entry.effectId);
    queueSourceRefresh(uuid);
  }).catch(() => {
    // A client may lack access to the pack. Its saved attachment effect still works.
  });
  return entry;
}

export function linkedAttachmentSource(effect, actor) {
  const uuid = referenceUuid(effect);
  if (!isAttachmentEffectLink(uuid)) return;
  linkedSources.add(uuid);
  if (actor) {
    if (!uses.has(actor)) uses.set(actor, new Set());
    uses.get(actor).add(uuid);
  }
  const world = uuid.match(worldPattern);
  if (world) return sourceEffect(game.items.get(world[1].slice(5)), world[2]);
  const entry = packSources.get(uuid) ?? loadPackSource(uuid, uuid.match(packPattern));
  return entry.effect;
}

export function attachmentEffectName(effect, source = linkedAttachmentSource(effect)) {
  if (source?.parent?.type === "swade-better-effects.effect" && source.parent.effects.size === 1) return source.parent.name;
  return source?.name ?? effect.name;
}

export async function resolveAttachmentSource(effect) {
  const uuid = referenceUuid(effect);
  if (!isAttachmentEffectLink(uuid)) return null;
  // Re-resolve a pack entry when opening its editor, including after access changed.
  const pack = uuid.match(packPattern);
  if (pack) return sourceEffect(await foundry.utils.fromUuid(pack[1]), pack[3]);
  return linkedAttachmentSource(effect);
}

export function registerAttachmentEffectLinks() {
  const effectChanged = (effect, deleted = false) => {
    const uuid = effect.uuid;
    if (!linkedSources.has(uuid)) return;
    const entry = packSources.get(uuid);
    if (entry) packSources.set(uuid, {...entry, effect: deleted ? undefined : effect});
    queueSourceRefresh(uuid);
  };
  for (const event of ["createActiveEffect", "updateActiveEffect"]) Hooks.on(event, effect => effectChanged(effect));
  Hooks.on("deleteActiveEffect", effect => effectChanged(effect, true));
  const itemChanged = (item, changes, deleted = false) => {
    if (item.type === attachmentType || item.isEmbedded) return;
    if (changes && !("name" in changes) && !("effects" in changes)) return;
    for (const effect of item.effects) effectChanged(effect, deleted);
  };
  Hooks.on("updateItem", (item, changes) => itemChanged(item, changes));
  Hooks.on("deleteItem", item => itemChanged(item, null, true));
  Hooks.on("updateCompendium", (pack, documents, operation) => {
    const ids = new Set(documents.map(doc => doc.documentName === "ActiveEffect" ? doc.parent?.id : doc.id));
    if (operation?.parent?.documentName === "Item") ids.add(operation.parent.id);
    const refresh = [...packSources].filter(([, entry]) => entry.pack === pack.collection && ids.has(entry.itemUuid.split(".").at(-1)));
    for (const [, entry] of refresh) packLoads.delete(entry.itemUuid);
    for (const [uuid, entry] of refresh) {
      loadPackSource(uuid, uuid.match(packPattern));
    }
  });
  Hooks.on("canvasReady", () => {
    // A previously viewed unlinked token can still have a prepared actor from before the edit.
    for (const token of canvas.tokens.placeables) {
      if (!token.document.actorLink && token.document.isLazyDelta) continue;
      const actor = token.actor;
      if (!actor || !uses.get(actor)?.size) continue;
      if (!token.document.actorLink) actor.reset();
      token.document._onRelatedUpdate();
    }
  });
}

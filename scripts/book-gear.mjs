import {MODULE_ID, report} from "./shared.mjs";
import {attachedItems, isAttachmentHost} from "./attachments.mjs";

async function installIncludedAttachments(item, userId) {
  if (userId !== game.user.id || !item.actor || !isAttachmentHost(item)) return;
  const refs = item.getFlag(MODULE_ID, "bookGear")?.installed;
  if (!refs?.length) return;
  const existing = attachedItems(item).map(child => child.getFlag(MODULE_ID, "bookGear")?.installedFrom);
  const updates = [];
  for (const uuid of new Set(refs)) {
    if (existing.includes(uuid)) continue;
    const template = await foundry.utils.fromUuid(uuid);
    if (!template || ![MODULE_ID + ".attachment", "weapon"].includes(template.type)) continue;
    const data = template.toObject();
    delete data._id;
    delete data.folder;
    const flags = data.flags[MODULE_ID];
    flags.mountedTo = item.id;
    flags.bookGear.installedFrom = uuid;
    data.system.quantity = 1;
    updates.push(data);
  }
  if (updates.length && item.actor.items.has(item.id)) await item.actor.createEmbeddedDocuments("Item", updates);
}

export function installBookGear() {
  Hooks.on("createItem", (item, _options, userId) => {
    void installIncludedAttachments(item, userId).catch(report);
  });
}

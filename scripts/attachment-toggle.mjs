import {MODULE_ID, combatActionTaken} from "./shared.mjs";
import {ATTACHMENT_TYPE, attachmentEnabled, attachmentFlag, attachmentTogglePrefix, mountParent} from "./attachments.mjs";
import {withInventory} from "./equipment.mjs";
import {playCombatSound} from "./weapon-sfx.mjs";

export async function toggleAttachment(host, action) {
  const actor = host?.actor;
  if (!actor?.isOwner || !host.isOwner) return null;
  const sound = await withInventory(actor, async () => {
    const attachment = actor.items.get(action.slice(attachmentTogglePrefix.length));
    if (attachment?.type !== ATTACHMENT_TYPE || !attachment.isOwner || mountParent(attachment) !== host) return;
    const {toggleable, toggleSounds} = attachmentFlag(attachment);
    if (!toggleable) return;
    const off = attachmentEnabled(attachment);
    await attachment.setFlag(MODULE_ID, "attachmentOff", off);
    combatActionTaken(actor, {item: attachment, action: off ? "Switch off" : "Switch on"});
    return off ? toggleSounds?.off : toggleSounds?.on;
  });
  await playCombatSound(sound).catch(error => console.warn(`${MODULE_ID} | Attachment sound`, error));
  return null;
}

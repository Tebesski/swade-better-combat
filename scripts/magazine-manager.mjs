import {canUnloadMagazine, isMagazineShotDrop, loadMagazineShots, magazineCharge, magazineShot, magazineShotPlan,
  unloadMagazineShots} from "./equipment.mjs";
import {report, wrapMethod} from "./shared.mjs";

export async function promptMagazineShotDrop(magazine, shot) {
  const plan = magazineShotPlan(magazine, shot);
  if (!plan) return;
  if (plan.error) return ui.notifications.warn(plan.error);
  if (plan.swap) {
    const escape = foundry.utils.escapeHTML;
    const previous = magazineShot(magazine)?.name ?? "standard rounds";
    const confirm = await foundry.applications.api.DialogV2.confirm({
      window: {title: "Swap magazine rounds?"}, classes: ["standard-form", "better-combat-ammo-window"],
      modal: true, rejectClose: false, yes: {label: "Swap rounds"}, no: {label: "Cancel"},
      content: `<p>Return ${magazineCharge(magazine).value} rounds of ${escape(previous)} to inventory and load
        ${plan.count} rounds of ${escape(shot.name)} into ${escape(magazine.name)}?</p>`
    });
    if (confirm !== true) return;
  }
  if (!await loadMagazineShots(magazine, shot, plan)) ui.notifications.warn("The magazine or Shot stack changed. Drop it again to load.");
}

const inventoryRow = ":is(.inventory, .gear-list, .quickaccess-list) li.item[data-item-id]";

export function installMagazineInventory() {
  const sheets = [game.swade.sheets?.CharacterSheet, game.swade.sheets?.SwadeNPCSheet].filter(Boolean);
  for (const Sheet of sheets) {
    wrapMethod(Sheet.prototype, "_onDropItem", async function (original, event, data) {
      const row = event.target.closest(inventoryRow);
      const magazine = row && this.actor.items.get(row.dataset.itemId);
      if (magazineCharge(magazine)) {
        const shot = await CONFIG.Item.documentClass.fromDropData(data);
        if (isMagazineShotDrop(magazine, shot)) {
          await promptMagazineShotDrop(magazine, shot).catch(report);
          return [];
        }
      }
      return original(event, data);
    });
  }

  const roots = new WeakMap(), menus = new WeakSet();
  Hooks.on("renderApplicationV2", (app, root) => {
    if (sheets.some(Sheet => app instanceof Sheet)) roots.set(root, app.document);
  });
  const inventoryItem = row => roots.get(row.closest(".application"))?.items.get(row.dataset.itemId);
  wrapMethod(foundry.applications.ux.ContextMenu.implementation.prototype, "render", function (original, target, options) {
    if (target?.matches(inventoryRow) && inventoryItem(target) && !menus.has(this)) {
      menus.add(this);
      this.menuItems.push({
        label: "Unload", icon: '<i class="fa-solid fa-eject"></i>',
        visible: row => !!row?.matches(inventoryRow) && canUnloadMagazine(inventoryItem(row)),
        onClick: (_event, row) => void unloadMagazineShots(inventoryItem(row)).catch(report)
      });
    }
    return original(target, options);
  });
}

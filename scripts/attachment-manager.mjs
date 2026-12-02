import {MODULE_ID, report} from "./shared.mjs";
import {attachedItems, attachmentLayout, attachmentSlots, canMount, mountParent, normalizeSlot, slotType} from "./attachments.mjs";
import {commitStock, withInventory} from "./equipment.mjs";

const windows = new WeakMap();
const {ApplicationV2, HandlebarsApplicationMixin, DialogV2} = foundry.applications.api;
const mounted = `flags.${MODULE_ID}.mountedTo`;
const position = `flags.${MODULE_ID}.mountSlot`;
const escape = value => foundry.utils.escapeHTML(String(value));
const slotLabel = type => type.replace(/(^|[-_])([a-z])/g, (_match, boundary, letter) => (boundary ? " " : "") + letter.toUpperCase());

function countSlots(items) {
  const counts = new Map();
  for (const item of items) {
    const slot = slotType(item);
    counts.set(slot, (counts.get(slot) ?? 0) + 1);
  }
  return counts;
}

function slotRow({slot = "", limit = 1} = {}) {
  return `<div class="better-combat-slot-edit">
    <input name="slot" type="text" aria-label="Attachment flag" value="${foundry.utils.escapeHTML(slot)}" required>
    <input name="limit" type="number" aria-label="Maximum quantity" min="0" step="1" value="${limit}" required>
    <button type="button" data-remove aria-label="Remove slot"><i class="fa-solid fa-xmark"></i></button>
  </div>`;
}

async function editSlots(weapon) {
  if (!game.user.isGM) return;
  const rows = Object.entries(attachmentSlots(weapon)).map(([slot, limit]) => slotRow({slot, limit})).join("");
  const field = weapon.type !== "weapon" || mountParent(weapon) ? "" : `<label class="better-combat-mount-type">
    <span>Slot this weapon fits into</span>
    <input type="text" name="mountType" value="${foundry.utils.escapeHTML(slotType(weapon))}" placeholder="weapon">
  </label>`;
  const choice = await DialogV2.prompt({
    classes: ["better-combat-ammo-window"], window: {title: `${weapon.name} · Attachment slots`}, rejectClose: false,
    content: `${field}<div data-slot-rows>${rows}</div><button type="button" data-add>Add slot</button>`,
    render: (_event, app) => {
      const root = app.element.querySelector("[data-slot-rows]");
      app.element.querySelector("[data-add]").addEventListener("click", () => root.insertAdjacentHTML("beforeend", slotRow()));
      root.addEventListener("click", event => event.target.closest("[data-remove]")?.closest(".better-combat-slot-edit")?.remove());
    },
    ok: {label: "Save", callback: (_event, button) => ({
      mountType: button.form.elements.mountType?.value,
      slots: [...button.form.querySelectorAll(".better-combat-slot-edit")].map(row => ({
        slot: normalizeSlot(row.querySelector('[name="slot"]').value), limit: row.querySelector('[name="limit"]').valueAsNumber
      }))
    })}
  });
  if (!choice) return;
  const {slots, mountType} = choice;
  const bySlot = new Map(slots.map(({slot, limit}) => [slot, limit]));
  if (bySlot.size !== slots.length || slots.some(({slot, limit}) => !slot || !Number.isSafeInteger(limit) || limit < 0))
    throw new Error("Use unique attachment flags and whole quantities.");
  const save = async () => {
    for (const [type, count] of countSlots(attachedItems(weapon))) {
      if ((bySlot.get(type) ?? 0) < count)
        throw new Error(`Remove an installed ${type} attachment before reducing its slot limit.`);
    }
    const update = {[`flags.${MODULE_ID}.attachmentSlots`]: slots};
    if (mountType !== undefined && !mountParent(weapon)) update[`flags.${MODULE_ID}.attachment.slot`] = normalizeSlot(mountType) || "weapon";
    await weapon.update(update);
  };
  if (weapon.actor) await withInventory(weapon.actor, save);
  else await save();
}

class AttachmentManager extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["better-combat-ammo-window", "better-combat-attachments-window"], position: {width: 395}, window: {resizable: true},
    actions: {
      open(_event, button) { return this.weapon.actor?.items.get(button.dataset.itemId)?.sheet.render({force: true}); },
      pick(_event, button) { return this.pick(button).catch(report); },
      remove(_event, button) { return this.remove(button.dataset.itemId).catch(report); },
      slots() { return editSlots(this.weapon).then(() => this.render()).catch(report); }
    }
  };
  static PARTS = {main: {template: `modules/${MODULE_ID}/templates/attachment-manager.hbs`}};
  get title() { return `${this.weapon.name} · Attachments`; }

  async _prepareContext() {
    const weapon = this.weapon;
    const {slots, overflow} = attachmentLayout(weapon);
    const limits = attachmentSlots(weapon);
    this.installedIds = new Set([...slots, ...overflow].flatMap(({item}) => item ? [item.id] : []));
    const editable = !!(weapon.actor?.isOwner && weapon.isOwner && !mountParent(weapon));
    const summarize = item => item && {id: item.id, name: item.name, img: item.img};
    return {slots: slots.map(({type, index, item}) => ({type, index, item: summarize(item),
      label: slotLabel(type) + (limits[type] > 1 ? ` ${index + 1}` : "")})),
      overflow: overflow.map(({type, item}) => ({label: slotLabel(type), item: summarize(item)})), editable,
      showDrop: editable && slots.some(slot => !slot.item), isGM: game.user.isGM && weapon.isOwner};
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.hooks = ["createItem", "updateItem", "deleteItem"].map(hook => [hook, Hooks.on(hook, item => {
      const weapon = this.weapon;
      if (item === weapon && hook === "deleteItem") return void this.close().catch(report);
      if (item !== weapon && (item.actor !== weapon.actor ||
        !this.installedIds.has(item.id) && item.getFlag(MODULE_ID, "mountedTo") !== weapon.id)) return;
      if (this.refreshFrame != null) return;
      this.refreshFrame = requestAnimationFrame(() => {
        this.refreshFrame = null;
        if (!this.rendered) return;
        const focus = this.element.ownerDocument.activeElement;
        if (this.element.contains(focus) && focus.matches('[data-action="pick"]')) this.focusSlot = this.readSlot(focus);
        void this.render().catch(report);
      });
    })]);
  }

  async _onClose(options) {
    this.picker?.close();
    this.picker = null;
    for (const [hook, id] of this.hooks ?? []) Hooks.off(hook, id);
    if (this.refreshFrame != null) cancelAnimationFrame(this.refreshFrame);
    this.refreshFrame = null;
    await super._onClose(options);
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.picker?.close();
    this.picker = null;
    if (this.focusSlot) {
      const {type, index} = this.focusSlot;
      this.element.querySelector(`[data-slot-type="${CSS.escape(type)}"][data-slot-index="${index}"] [data-action="pick"]`)?.focus({preventScroll: true});
      this.focusSlot = null;
    }
    if (!context.editable) return;
    const list = this.element.querySelector(".better-combat-attachment-manager");
    list.addEventListener("dragover", event => event.preventDefault());
    list.addEventListener("drop", event => {
      event.preventDefault();
      event.stopPropagation();
      const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
      if (data.type === "Item") void this.install(data, this.readSlot(event.target)).catch(report);
    });
  }

  readSlot(node) {
    const {slotType: type, slotIndex, slotOccupant: occupant} = node.closest?.("[data-slot-type]")?.dataset ?? {};
    if (type) return {type, index: Number(slotIndex), occupant: occupant || null};
  }

  async pick(button) {
    const anchor = button.closest("[data-slot-type]");
    const close = this.picker?.anchor === anchor && this.picker.panel.isConnected;
    this.picker?.close();
    this.picker = null;
    if (close) return;
    const weapon = this.weapon, actor = weapon.actor, target = this.readSlot(button);
    if (!actor?.isOwner || !weapon.isOwner || !target) return;
    const occupant = target.occupant ? actor.items.get(target.occupant) : undefined;
    const options = actor.items.filter(item => item.system.quantity > 0 && slotType(item) === target.type
      && canMount(weapon, item, occupant)).sort((a, b) => a.name.localeCompare(b.name));
    const choose = item => {
      this.focusSlot = target;
      return this.mount(item, target);
    };
    const grid = game.modules.get("swade-grid-inventory")?.api;
    if (grid?.openSlotPicker) {
      this.picker = grid.openSlotPicker(anchor, button.dataset.slotLabel, options, choose, button,
        {container: this.element, slot: anchor});
      return;
    }
    if (!options.length) return ui.notifications.info("No compatible attachments in this inventory.");
    const id = await DialogV2.prompt({window: {title: button.dataset.slotLabel}, classes: ["standard-form", "better-combat-ammo-window"],
      rejectClose: false, content: `<label class="form-group stacked"><span>Attachment</span><select name="attachment">${options.map(item =>
        `<option value="${escape(item.id)}">${escape(item.name)}</option>`).join("")}</select></label>`,
      ok: {label: "Equip", callback: (_event, control) => control.form.elements.attachment.value}});
    if (id) return choose(actor.items.get(id));
  }

  async install(data, target) {
    const source = await CONFIG.Item.documentClass.fromDropData(data);
    return this.mount(source, target);
  }

  async mount(source, target) {
    const weapon = this.weapon, actor = weapon.actor;
    if (!actor?.isOwner || !weapon.isOwner || !source || (!source.isOwner && !source.visible)) return;
    if (source.actor && source.actor.uuid !== actor.uuid) throw new Error("Move the attachment to this actor’s inventory first.");
    await withInventory(actor, async () => {
      if (actor.items.get(weapon.id) !== weapon || source.actor && actor.items.get(source.id) !== source)
        throw new Error("The weapon or attachment is no longer in this inventory.");
      const type = slotType(source);
      const {slots} = attachmentLayout(weapon);
      const slot = target ? slots.find(slot => slot.type === target.type && slot.index === target.index)
        : slots.find(slot => slot.type === type && !slot.item);
      if (target && (!slot || (slot.item?.id ?? null) !== target.occupant)) throw new Error("The attachment slot changed. Select it again.");
      if (slot?.type !== type || !canMount(weapon, source, slot.item)) throw new Error("This attachment does not fit the selected slot.");
      const updates = slot.item ? [{_id: slot.item.id, [mounted]: null, [position]: null}] : [];
      const fromInventory = source.actor?.uuid === actor.uuid;
      if (fromInventory && !(source.system.quantity > 0)) throw new Error("This attachment is no longer available.");
      const split = fromInventory && source.system.quantity > 1;
      const returned = [];
      if (!fromInventory || split) {
        const copy = source.toObject();
        delete copy._id;
        delete copy.ownership;
        if (copy.flags?.["swade-grid-inventory"]) delete copy.flags["swade-grid-inventory"].placement;
        copy.system.quantity = 1;
        if (split && source.type === "weapon") {
          if (copy.system.reloadType !== "self") copy.system.currentShots = 0;
          const equipment = copy.flags?.[MODULE_ID]?.equipment;
          if (equipment) for (const key of ["ammo", "pack", "needsReplacement"]) delete equipment[key];
        }
        foundry.utils.setProperty(copy, mounted, weapon.id);
        foundry.utils.setProperty(copy, position, slot.index);
        returned.push(copy);
        if (split) updates.push({_id: source.id, "system.quantity": source.system.quantity - 1});
      } else updates.push({_id: source.id, [mounted]: weapon.id, [position]: slot.index});
      const [created] = await commitStock(actor, updates, returned, [], "The attachment could not be mounted.", {placeReturns: false});
      void game.modules.get("swade-grid-inventory")?.api?.playSound?.(created ?? source, "equip");
    });
  }

  async remove(id) {
    const weapon = this.weapon;
    if (!weapon.actor?.isOwner || !weapon.isOwner) return;
    await withInventory(weapon.actor, async () => {
      const item = attachedItems(weapon).find(item => item.id === id);
      if (item && !await item.update({[`flags.${MODULE_ID}.-=mountedTo`]: null, [`flags.${MODULE_ID}.-=mountSlot`]: null}))
        throw new Error("Foundry or another module prevented the attachment from being removed.");
    });
  }
}

export function openAttachments(weapon) {
  let app = windows.get(weapon);
  if (!app) {
    app = new AttachmentManager();
    app.weapon = weapon;
    windows.set(weapon, app);
  }
  return app.render({force: true});
}

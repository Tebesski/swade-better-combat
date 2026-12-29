import {MODULE_ID, report} from "./shared.mjs";
import {attachedItems, attachmentFit, attachmentLayout, attachmentSlots, attachmentSpace, canMount, isAttachmentHost, mountParent, normalizeSlot, occupiedAttachmentSpaces, slotType} from "./attachments.mjs";
import {commitStock, withInventory} from "./equipment.mjs";
import {MOD_SLOT, chassisConfig, chassisMod, chassisMounts} from "./chassis.mjs";
import {queueModelPreload} from "./cinematic-model-assets.mjs";

const windows = new WeakMap();
const {ApplicationV2, HandlebarsApplicationMixin, DialogV2} = foundry.applications.api;
const mounted = `flags.${MODULE_ID}.mountedTo`;
const position = `flags.${MODULE_ID}.mountSlot`;
const readyAt = `flags.${MODULE_ID}.mountReadyAt`;
const cinematicFlag = `flags.${MODULE_ID}.attachmentCinematic`;
const m4Model = `modules/${MODULE_ID}/assets/models/M4A1.glb`;
const m4Anchors = [
  {type: "scope", index: 0, point: [-0.12, 0.113, 0.018], label: [0.25, 0.14]},
  {type: "muzzle", index: 0, point: [0.49, 0.075, 0.009], label: [0.78, 0.79]}
];
const escape = value => foundry.utils.escapeHTML(String(value));
const slotLabel = type => type === MOD_SLOT ? "Modification" : type.replace(/(^|[-_])([a-z])/g,
  (_match, boundary, letter) => (boundary ? " " : "") + letter.toUpperCase());

function countSlots(items) {
  const counts = new Map();
  for (const item of items) {
    const slot = slotType(item);
    counts.set(slot, (counts.get(slot) ?? 0) + attachmentSpace(item));
  }
  return counts;
}

function cinematicSettings(weapon) {
  const config = weapon.getFlag(MODULE_ID, "attachmentCinematic") ?? {};
  const preset = weapon.type === "weapon" && /^(?:colt )?m4(?:a1)?(?: carbine)?$/i.test(weapon.name.trim());
  const path = config.path === m4Model.toLowerCase() ? m4Model : config.path || (preset ? m4Model : "");
  const anchors = Array.isArray(config.anchors) && config.anchors.length ? config.anchors : path === m4Model ? m4Anchors : [];
  return {path, preset: path === m4Model, anchors, enabled: !!path && (config.enabled ?? true),
    autoPins: config.autoPins === true, alignWeapon: config.alignWeapon === true};
}

export function attachmentWindowUpdate(changes) {
  const moduleFlags = `flags.${MODULE_ID}`;
  const paths = Object.keys(changes ?? {}).filter(path => path !== "flags");
  for (const key of Object.keys(changes?.flags ?? {})) {
    if (key !== MODULE_ID) paths.push(`flags.${key}`);
    else for (const [flag, value] of Object.entries(changes.flags[key] ?? {})) {
      const path = `${moduleFlags}.${flag}`;
      if (path === cinematicFlag && value && Object.keys(value).length)
        paths.push(...Object.keys(value).map(key => `${path}.${key}`));
      else paths.push(path);
    }
  }
  const matches = (path, key) => path === key || path.startsWith(key + ".");
  if (paths.some(path => path === moduleFlags || path === `flags.-=${MODULE_ID}`
    || path === `${moduleFlags}.-=attachmentCinematic`
    || matches(path, cinematicFlag) && !matches(path, `${cinematicFlag}.anchors`))) return "model";
  const refresh = ["attachmentSlots", "chassis", "mountedTo"].flatMap(key =>
    [`${moduleFlags}.${key}`, `${moduleFlags}.-=${key}`]);
  if (paths.some(path => path === "name" || matches(path, "ownership") || refresh.some(key => matches(path, key)))) return "slots";
  if (paths.some(path => matches(path, `${cinematicFlag}.anchors`))) return "pins";
  return null;
}

function modelUrl(path) {
  const url = new URL(path, document.baseURI);
  if (url.origin !== location.origin || !url.pathname.toLowerCase().endsWith(".glb"))
    throw new Error("Choose a .glb file from this Foundry server.");
  return url;
}

export function bindAttachmentPreload(control, item) {
  queueModelPreload(control, () => {
    const {enabled, path} = cinematicSettings(item);
    return enabled ? modelUrl(path) : null;
  });
}

function slotRow({slot = "", limit = 1} = {}) {
  return `<div class="better-combat-slot-edit">
    <input name="slot" type="text" aria-label="Attachment flag" value="${foundry.utils.escapeHTML(slot)}" required>
    <input name="limit" type="number" aria-label="Maximum spaces" min="0" step="1" value="${limit}" required>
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
      slots() { return editSlots(this.weapon).then(() => this.render()).catch(report); },
      cinematic() { return this.toggleCinematic().catch(report); },
      closeCinematic() { return this.close(); },
      cinematicModel() { return this.configureModel().catch(report); },
      cinematicPins(event, button) {
        event.preventDefault();
        if (button.getAttribute("aria-disabled") === "true" || !this.modelViewer?.model) return;
        this.editingPins = !this.editingPins;
        this.modelViewer?.setEditing(this.editingPins);
        button.setAttribute("aria-pressed", String(this.editingPins));
      }
    }
  };
  static PARTS = {main: {template: `modules/${MODULE_ID}/templates/attachment-manager.hbs`}};
  get title() { return `${this.weapon.name} · Attachments`; }

  async _prepareContext() {
    const weapon = this.weapon;
    const {slots, overflow} = attachmentLayout(weapon);
    const limits = attachmentSlots(weapon);
    const chassis = chassisConfig(weapon);
    this.installedIds = new Set([...slots, ...overflow].flatMap(({item}) => item ? [item.id] : []));
    const editable = !!(weapon.actor?.isOwner && weapon.isOwner && !mountParent(weapon));
    const cinematic = cinematicSettings(weapon);
    const summarize = item => item && {id: item.id, name: item.name, img: item.img};
    return {weaponName: weapon.name, slots: slots.map(({type, index, item, reserved}) => ({type, index, item: summarize(item), reserved,
      label: slotLabel(type) + (limits[type] > 1 ? ` ${index + 1}` : "")})),
      overflow: overflow.map(({type, item}) => ({label: slotLabel(type), item: summarize(item)})), editable,
      chassis: chassis && {used: occupiedAttachmentSpaces(attachedItems(weapon), MOD_SLOT), capacity: chassis.spaces},
      cinematic, showCinematic: cinematic.enabled, editingPins: this.editingPins,
      canConfigureModel: game.user.isGM && weapon.isOwner,
      showDrop: editable && slots.some(slot => !slot.item && !slot.reserved), isGM: !chassis && game.user.isGM && weapon.isOwner};
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.keyboard = new AbortController();
    this.element.ownerDocument.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !this.element.classList.contains("is-cinematic") || this.picker?.panel.isConnected) return;
      if (ui.activeWindow?.rendered && ui.activeWindow !== this && !this.element.contains(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void this.close().catch(report);
    }, {capture: true, signal: this.keyboard.signal});
    this.hooks = ["createItem", "updateItem", "deleteItem"].map(hook => [hook, Hooks.on(hook, (item, changes, _options, userId) => {
      const weapon = this.weapon;
      if (item === weapon && hook === "deleteItem") return void this.close().catch(report);
      if (item === weapon && hook === "updateItem") {
        const update = attachmentWindowUpdate(changes);
        if (!update) return;
        if (update === "pins") {
          if (userId !== game.user.id) this.modelViewer?.syncAnchors(cinematicSettings(weapon).anchors);
          return;
        }
        if (update === "model") this.modelChanged = true;
      }
      if (item !== weapon && (item.actor !== weapon.actor ||
        !this.installedIds.has(item.id) && item.getFlag(MODULE_ID, "mountedTo") !== weapon.id)) return;
      if (this.refreshFrame != null) return;
      this.refreshFrame = requestAnimationFrame(() => {
        this.refreshFrame = null;
        if (!this.rendered) return;
        const focus = this.element.ownerDocument.activeElement;
        if (this.element.contains(focus) && focus.matches('[data-action="pick"]')) this.focusSlot = this.readSlot(focus);
        const settings = cinematicSettings(weapon);
        const modelChanged = this.modelChanged;
        this.modelChanged = false;
        if (!modelChanged && this.modelViewer?.model && settings.enabled && settings.path === this.modelPath)
          void this.refreshCinematicSlots().catch(report);
        else void this.render().catch(report);
      });
    })]);
  }

  async refreshCinematicSlots() {
    const viewer = this.modelViewer;
    const refresh = (this.slotRefresh ?? 0) + 1;
    this.slotRefresh = refresh;
    const context = await this._prepareContext();
    const html = await foundry.applications.handlebars.renderTemplate(AttachmentManager.PARTS.main.template, context);
    if (refresh !== this.slotRefresh || viewer !== this.modelViewer || viewer.disposed) return;
    const template = document.createElement("template");
    template.innerHTML = html;
    this.picker?.close();
    this.picker = null;
    const drawer = this.element.querySelector(".better-combat-cinematic-slot-list");
    viewer.clearSlots();
    drawer.replaceChildren(...template.content.querySelector(".better-combat-cinematic-slot-list").childNodes);
    viewer.setSlots();
    this.element.querySelector(".better-combat-cinematic-toolbar h2").textContent = context.weaponName;
    if (this.focusSlot) {
      const {type, index} = this.focusSlot;
      this.element.querySelector(`[data-slot-type="${CSS.escape(type)}"][data-slot-index="${index}"] [data-action="pick"]`)?.focus({preventScroll: true});
      this.focusSlot = null;
    }
  }

  async _onClose(options) {
    this.keyboard?.abort();
    this.disposeModel();
    this.picker?.close();
    this.picker = null;
    for (const [hook, id] of this.hooks ?? []) Hooks.off(hook, id);
    if (this.refreshFrame != null) cancelAnimationFrame(this.refreshFrame);
    this.refreshFrame = null;
    await super._onClose(options);
  }

  async _preClose(options) {
    await super._preClose(options);
    if (!this.element?.classList.contains("is-cinematic") || options.animate === false) return;
    options.animate = false;
    if (this.element.ownerDocument.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    this.element.inert = true;
    const fade = this.element.animate({opacity: [1, 0]}, {duration: 200, easing: "ease-in", fill: "forwards"});
    await fade.finished.catch(() => {});
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.element.classList.toggle("is-cinematic", context.showCinematic);
    this.disposeModel();
    this.picker?.close();
    this.picker = null;
    if (this.focusSlot) {
      const {type, index} = this.focusSlot;
      this.element.querySelector(`[data-slot-type="${CSS.escape(type)}"][data-slot-index="${index}"] [data-action="pick"]`)?.focus({preventScroll: true});
      this.focusSlot = null;
    }
    const list = this.element.querySelector(".better-combat-attachment-manager");
    const stage = list.querySelector("[data-cinematic-stage]");
    if (stage) {
      list.addEventListener("keydown", event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        const pin = event.target.closest("a.better-combat-cinematic-pin, a.better-combat-cinematic-edit-pins");
        if (!pin || pin.getAttribute("aria-disabled") === "true") return;
        event.preventDefault();
        if (!event.repeat) pin.click();
      });
      void this.loadModel(stage, context);
    } else this.editingPins = false;
    if (!context.editable) return;
    list.addEventListener("dragover", event => event.preventDefault());
    list.addEventListener("drop", event => {
      event.preventDefault();
      event.stopPropagation();
      const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
      if (data.type === "Item") void this.install(data, this.readSlot(event.target)).catch(report);
    });
  }

  async toggleCinematic() {
    if (!game.user.isGM || !this.weapon.isOwner) return;
    const {enabled, path} = cinematicSettings(this.weapon);
    if (path) await this.weapon.update({[`${cinematicFlag}.enabled`]: !enabled});
  }

  async configureModel() {
    if (!game.user.isGM || !this.weapon.isOwner) return;
    const current = this.weapon.getFlag(MODULE_ID, "attachmentCinematic")?.path ?? "";
    const result = await DialogV2.prompt({window: {title: "Cinematic model"}, classes: ["standard-form", "better-combat-ammo-window"],
      rejectClose: false, content: `<label class="form-group stacked"><span>3D model</span>
        <file-picker type="any" name="model" value="${escape(current)}" placeholder="Choose a .glb file"></file-picker></label>`,
      ok: {label: "Save", callback: (_event, button) => ({path: button.form.elements.model.value.trim()})}});
    if (!result || result.path === current) return;
    if (result.path) modelUrl(result.path);
    const {enabled} = cinematicSettings(this.weapon);
    await this.weapon.update({[`${cinematicFlag}.path`]: result.path, [`${cinematicFlag}.anchors`]: [],
      [`${cinematicFlag}.autoPins`]: false, [`${cinematicFlag}.alignWeapon`]: false, [`${cinematicFlag}.enabled`]: enabled});
  }

  disposeModel() {
    if (!this.modelViewer) return;
    this.cameraView = this.modelViewer.view ?? this.cameraView;
    this.modelViewer.dispose();
    this.modelViewer = null;
  }

  async loadModel(stage, context) {
    const status = stage.querySelector("[role=status]");
    let viewer;
    try {
      const {CinematicAttachments} = await import("./attachment-cinematic.mjs");
      if (!stage.isConnected) return;
      const {path, preset, anchors, autoPins, alignWeapon} = context.cinematic;
      if (this.modelPath !== path) this.cameraView = null;
      this.modelPath = path;
      viewer = new CinematicAttachments(stage, {url: modelUrl(path), preset, anchors, autoPins, alignWeapon,
        cameraView: this.cameraView,
        save: context.canConfigureModel ? async anchors => {
          const updated = await this.weapon.update({[`${cinematicFlag}.anchors`]: anchors});
          const stored = this.weapon.getFlag(MODULE_ID, "attachmentCinematic")?.anchors;
          // Foundry returns no document when the requested values are already saved.
          return !!updated || Array.isArray(stored) && stored.length === anchors.length && anchors.every((pin, index) => {
            const saved = stored[index];
            return saved?.type === pin.type && saved.index === pin.index
              && ["point", "label"].every(key => saved[key]?.length === pin[key].length
                && pin[key].every((value, axis) => saved[key][axis] === value));
          });
        } : null});
      this.modelViewer = viewer;
      await viewer.load();
      if (viewer.disposed || this.modelViewer !== viewer) return;
      const saved = cinematicSettings(this.weapon).anchors;
      if (saved.length || !autoPins) viewer.syncAnchors(saved);
      viewer.setEditing(this.editingPins);
      const editPins = stage.closest("section").querySelector('[data-action="cinematicPins"]');
      if (editPins) {
        editPins.removeAttribute("aria-disabled");
        editPins.tabIndex = 0;
      }
    } catch (error) {
      if (!stage.isConnected || viewer && (viewer.disposed || this.modelViewer !== viewer)) return;
      this.disposeModel();
      status.textContent = "The 3D preview could not load. You can still use the attachment slots.";
      stage.classList.add("is-model-failed");
      console.warn(`${MODULE_ID} | Cinematic attachment preview`, error);
    }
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
    const fits = attachmentFit(weapon, occupant);
    const options = actor.items.filter(item => item.system.quantity > 0 && slotType(item) === target.type
      && fits(item)).sort((a, b) => a.name.localeCompare(b.name));
    const choose = item => {
      this.focusSlot = target;
      return mountAttachment(this.weapon, item, target);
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
    return mountAttachment(this.weapon, source, target);
  }

  async remove(id) {
    const weapon = this.weapon;
    if (!weapon.actor?.isOwner || !weapon.isOwner) return;
    await withInventory(weapon.actor, async () => {
      const children = attachedItems(weapon);
      const item = children.find(item => item.id === id);
      if (chassisMod(item)?.group === "weapon-mount"
        && children.filter(child => child.type === "weapon").length >= chassisMounts(children))
        throw new Error("Remove a shoulder weapon before removing this mount.");
      if (item && !await item.update({[`flags.${MODULE_ID}.-=mountedTo`]: null, [`flags.${MODULE_ID}.-=mountSlot`]: null}))
        throw new Error("Foundry or another module prevented the attachment from being removed.");
    });
  }
}

async function mountAttachment(weapon, source, target) {
  const actor = weapon.actor;
  if (!actor?.isOwner || !weapon.isOwner || !source || (!source.isOwner && !source.visible)) return;
  if (source.actor && source.actor.uuid !== actor.uuid) throw new Error("Move the attachment to this actor’s inventory first.");
  await withInventory(actor, async () => {
    if (actor.items.get(weapon.id) !== weapon || source.actor && actor.items.get(source.id) !== source)
      throw new Error("The weapon or attachment is no longer in this inventory.");
    const type = slotType(source);
    const {slots} = attachmentLayout(weapon);
    const slot = target ? slots.find(slot => slot.type === target.type && slot.index === target.index)
      : slots.find(slot => slot.type === type && !slot.item && !slot.reserved);
    if (target && (!slot || (slot.item?.id ?? null) !== target.occupant)) throw new Error("The attachment slot changed. Select it again.");
    if (slot?.type !== type || slot.reserved || !canMount(weapon, source, slot.item))
      throw new Error("This attachment does not fit the selected slot.");
    const updates = slot.item ? [{_id: slot.item.id, [mounted]: null, [position]: null}] : [];
    const fitSeconds = chassisMod(source)?.fitSeconds;
    const fittedAt = fitSeconds ? game.time.worldTime + fitSeconds : null;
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
      if (fittedAt) foundry.utils.setProperty(copy, readyAt, fittedAt);
      returned.push(copy);
      if (split) updates.push({_id: source.id, "system.quantity": source.system.quantity - 1});
    } else updates.push({_id: source.id, [mounted]: weapon.id, [position]: slot.index, ...(fittedAt && {[readyAt]: fittedAt})});
    const [created] = await commitStock(actor, updates, returned, [], "The attachment could not be mounted.", {placeReturns: false});
    void game.modules.get("swade-grid-inventory")?.api?.playSound?.(created ?? source, "equip");
  });
}

export function isNaturalAttachmentWeapon(item) {
  return item?.type === "weapon" && (item.system.isNaturalWeapon || item.flags?.["swade-grid-inventory"]?.naturalWeapon
    || /\bnatural weapons?\b/i.test([item.system.category, item.system.notes].join(" "))
    || /^(unarmed|claws?|bite)$/i.test(item.system.swid || item.name));
}

export function hasAttachmentSlots(item) {
  return isAttachmentHost(item) && !isNaturalAttachmentWeapon(item) && !mountParent(item)
    && Object.values(attachmentSlots(item)).some(limit => limit > 0);
}

export function canManageAttachments(item) {
  return !!item?.actor?.isOwner && item.isOwner && hasAttachmentSlots(item);
}

export function canDropAttachment(weapon, source) {
  return canManageAttachments(weapon) && !!source && (source.isOwner || source.visible)
    && (!source.actor || source.actor.uuid === weapon.actor.uuid && source.system.quantity > 0)
    && canMount(weapon, source);
}

export async function promptInstallAttachment(weapon, source) {
  const install = await DialogV2.confirm({
    window: {title: "Install attachment"},
    classes: ["standard-form", "better-combat-ammo-window"],
    content: `<p>Install <strong>${escape(source.name)}</strong> on <strong>${escape(weapon.name)}</strong>?</p>`,
    yes: {label: "Install"}, no: {label: "Cancel"},
    modal: true, rejectClose: false
  });
  if (install === true) await mountAttachment(weapon, source);
}

export async function openAttachments(weapon) {
  let app = windows.get(weapon);
  if (!app) {
    app = new AttachmentManager();
    app.weapon = weapon;
    windows.set(weapon, app);
  }
  if (app.rendered) {
    app.bringToFront();
    return app;
  }
  void game.modules.get("swade-grid-inventory")?.api?.playSound?.(weapon, "drag");
  return app.render({force: true});
}

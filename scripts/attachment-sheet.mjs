import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {ATTACHMENT_TYPE, ATTACHMENT_SLOTS, attachedItems, attachmentFlag, attachmentSlots, attachmentSpace,
  mountParent, normalizeSlot, occupiedAttachmentSpaces, slotType} from "./attachments.mjs";
import {chassisMod} from "./chassis.mjs";
import {attachmentEffects, attachmentEffectName, attachmentEffectSource, droppedAttachmentEffects, editAttachmentEffect} from "./attachment-effects.mjs";
import {linkedAttachmentSource} from "./attachment-effect-links.mjs";
import {withInventory} from "./equipment.mjs";
import {laserColor} from "./targeting-laser.mjs";
import {attachmentSoundFields} from "./weapon-sfx.mjs";

const fields = [
  ["shots", "Max shots", "number"], ["ap", "AP", "number"], ["parry", "Parry", "number"],
  ["rof", "Rate of fire", "number"], ["range", "Range", "text"], ["damage", "Damage formula", "text"],
  ["damageDice", "Damage dice count", "number"], ["damageDie", "Damage die", "die"],
  ["bonusDamageDice", "Raise dice count", "number"], ["bonusDamageDie", "Raise die", "die"],
  ["minStr", "Minimum Strength", "text"], ["notes", "Notes", "text"], ["trait", "Trait", "text"],
  ["traitMod", "Trait modifier", "text"], ["rangeType", "Range type", "range-type"],
  ["twoHanded", "Requires two hands", "boolean"], ["isHeavyWeapon", "Heavy Weapon", "boolean"],
  ["isVehicular", "Vehicular Weapon", "boolean"], ["armor", "Armor", "number"], ["toughness", "Toughness", "number"],
  ["isHeavyArmor", "Heavy Armor", "boolean"], ["cover", "Shield cover", "number"]
];
const actionTypes = ["trait", "damage", "resist", "macro"];
const shapes = [["scone", "Small cone"], ["cone", "Cone"], ["stream", "Stream"], ["small", "Small burst"],
  ["medium", "Medium burst"], ["large", "Large burst"]];
const effectRowsTemplate = `modules/${MODULE_ID}/templates/attachment-effect-rows.hbs`;
const defaultIcon = "icons/tools/tech/badge-communicator.webp";

function configuredField(field) {
  if (field.type === "checkbox") return field.checked;
  if (field.type === "color") return field.value !== laserColor();
  const name = field.getAttribute("name");
  if (name.endsWith(".recoil") || name.includes(".penalties.")) return !!Number(field.value);
  return !!String(field.value ?? "").trim();
}

function refreshOptionCounts(root) {
  for (const section of root?.querySelectorAll("[data-count-options]") ?? []) {
    const kind = section.dataset.countOptions;
    let count;
    if (kind === "effects") count = section.querySelectorAll("[data-attachment-effect-rows] li").length;
    else if (kind === "actions") count = [...section.querySelectorAll('[data-attachment-action] [data-field="name"]')]
      .filter(input => input.value.trim()).length;
    else count = [...section.querySelectorAll("input[name], select[name], file-picker[name]")].filter(configuredField).length;
    section.querySelector(":scope > summary > [data-option-count]").textContent = count ? ` (${count})` : "";
  }
}

function chassisRulesFor(item) {
  const mod = chassisMod(item);
  if (!mod) return [];
  const rules = [mod.requiresPower ? "Active while fitted to a worn, powered chassis." : "Works without battery power."];
  if (mod.skill) rules.push(`Adds ${mod.skill.value > 0 ? "+" : ""}${mod.skill.value} to ${mod.skill.name} rolls.`);
  if (mod.battery) rules.push(`${mod.battery.duration / 3600} hours of runtime and ${mod.battery.recharge / 3600} hours to recharge.`);
  if (mod.fitSeconds) rules.push(`Ready ${mod.fitSeconds / 60} in-game minutes after fitting.`);
  const notes = {"armor-panel": "+1 Armour per fitted panel.", "mule-pack": "Increases Weight and Bulk carrying limits by 60%.",
    "weapon-mount": "Adds a shoulder weapon slot.", "comm-unit": "Extends comm range to 500 miles.", "magnetic-grapples": "Supports movement along metal surfaces."};
  if (notes[mod.group]) rules.push(notes[mod.group]);
  return rules;
}

export function registerAttachmentType() {
  class AttachmentData extends CONFIG.Item.dataModels.gear {}
  const {HandlebarsApplicationMixin} = foundry.applications.api;
  class AttachmentSheet extends HandlebarsApplicationMixin(foundry.applications.sheets.ItemSheetV2) {
    static DEFAULT_OPTIONS = {
      classes: ["better-combat-ammunition-sheet", "better-combat-attachment-sheet"], position: {width: 560, height: 635},
      window: {resizable: true}, sheetConfig: false, form: {closeOnSubmit: true}, actions: {
        addAction() {
          const row = this.element.querySelector("[data-attachment-action-template]").content.firstElementChild.cloneNode(true);
          this.element.querySelector("[data-action-list]").append(row);
        },
        removeAction(_event, button) {
          button.closest("[data-attachment-action]").remove();
          refreshOptionCounts(this.element);
        },
        openAttachmentEffect(event, link) {
          event.preventDefault();
          const effect = this.item.effects.get(link.dataset.effectId);
          if (!effect || !attachmentEffectSource(effect)) return;
          const editor = editAttachmentEffect(effect);
          if (editor) return editor;
          const aegis = game.modules.get("swade-better-effects")?.api?.openAegis;
          if (aegis && this.isEditable && effect.type !== "modifier") return aegis(this.item, effect);
          return effect.sheet.render({force: true});
        },
        removeAttachmentEffect(event, link) {
          event.preventDefault();
          const effect = this.item.effects.get(link.dataset.effectId);
          if (!this.isEditable || !effect || !attachmentEffectSource(effect)) return;
          return withInventory(this.item, async () => {
            if (this.item.effects.has(effect.id)) await this.item.deleteEmbeddedDocuments("ActiveEffect", [effect.id], {render: false});
            await this.refreshEffectRows();
          }).catch(report);
        }
      }
    };
    static PARTS = {main: {template: `modules/${MODULE_ID}/templates/attachment.hbs`, scrollable: ["fieldset"]}};

    renderEffectRows() {
      return foundry.applications.handlebars.renderTemplate(effectRowsTemplate, {
        effects: attachmentEffects(this.item).map(effect => {
          const source = linkedAttachmentSource(effect);
          return {id: effect.id, name: attachmentEffectName(effect, source ?? effect), img: source?.img ?? effect.img};
        }), editable: this.isEditable
      });
    }

    async refreshEffectRows() {
      const rows = this.element?.querySelector("[data-attachment-effect-rows]");
      if (rows) {
        rows.innerHTML = await this.renderEffectRows();
        refreshOptionCounts(this.element);
      }
    }

    async _onRender(context, options) {
      await super._onRender(context, options);
      refreshOptionCounts(this.element);
      const body = this.element.querySelector(".better-combat-attachment-body");
      for (const event of ["input", "change"]) body.addEventListener(event, event => {
        if (event.target.closest("[data-count-options]")) refreshOptionCounts(body);
      });
      const details = this.element.querySelector("[data-attachment-effects]");
      details.addEventListener("keydown", event => {
        const link = event.target.closest("a[data-action]");
        if (!link || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        link.click();
      });
      if (!this.isEditable) return;
      details.addEventListener("dragover", event => event.preventDefault());
      details.addEventListener("drop", event => {
        event.preventDefault();
        event.stopPropagation();
        const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
        void withInventory(this.item, async () => {
          const effects = await droppedAttachmentEffects(data, this.item);
          if (!effects.length) return ui.notifications.warn("Drop an Active Effect or an Effect item that hasn’t been added yet.");
          await this.item.createEmbeddedDocuments("ActiveEffect", effects, {render: false});
          await this.refreshEffectRows();
        }).catch(report);
      });
    }

    async _prepareContext(options) {
      const context = await super._prepareContext(options);
      const data = attachmentFlag(this.item);
      const select = (key, values) => values.map(([value, label]) =>
        ({value, label, selected: String(data.stats?.[key] ?? "") === value}));
      const stats = fields.map(([key, label, type]) => ({key, label, type, value: data.stats?.[key], options: type === "boolean"
          ? select(key, [["", "Inherit"], ["true", "Yes"], ["false", "No"]])
          : type === "range-type" ? select(key, [["", "Inherit"], ["0", "Melee"], ["1", "Ranged"], ["2", "Mixed"]])
          : type === "die" ? select(key, [["", "Inherit"], ...[4, 6, 8, 10, 12, 20].map(die => [String(die), `d${die}`])]) : null}));
      const groups = {
        "Attack and handling": ["range", "rangeType", "shots", "rof", "trait", "traitMod", "minStr", "twoHanded", "isVehicular", "notes"],
        "Damage and penetration": ["damage", "ap", "damageDice", "damageDie", "bonusDamageDice", "bonusDamageDie", "isHeavyWeapon"],
        "Protection": ["parry", "armor", "toughness", "isHeavyArmor", "cover"]
      };
      const description = await foundry.applications.ux.TextEditor.implementation.enrichHTML(this.item.system.description,
        {relativeTo: this.item, secrets: this.item.isOwner});
      return {...context, item: this.item, system: this.item.system, slot: data.slot || "scope", slots: ATTACHMENT_SLOTS,
        description, effectRows: await this.renderEffectRows(), hasEffects: attachmentEffects(this.item).length > 0,
        flags: (data.flags ?? []).join(", "), space: attachmentSpace(this.item), chassisRules: chassisRulesFor(this.item),
        mounted: !!mountParent(this.item),
        toggleable: data.toggleable, toggleSounds: data.toggleSounds, laser: data.laser, laserColor: laserColor(data.laser?.color),
        weaponSounds: Object.entries(attachmentSoundFields).map(([key, label]) => ({key, label, value: data.weaponSounds?.[key]})),
        recoil: data.recoil,
        groups: Object.entries(groups).map(([label, keys]) => ({label, stats: keys.map(key => stats.find(stat => stat.key === key))})),
        bands: ["short", "medium", "long"].map(key => ({key, value: data.penalties?.[key]})),
        shapes: shapes.map(([key, label]) => ({key, label, options: [["", "Inherit"], ["true", "Enable"], ["false", "Disable"]]
          .map(([value, name]) => ({value, name, selected: value === String(data.templates?.[key] ?? "")}))})),
        actions: Object.values(data.actions ?? {}).map(action => ({...action, types: actionTypes.map(value =>
          ({value, selected: value === action.type}))})), newAction: {dice: 1, resourcesUsed: 1, types: actionTypes.map(value => ({value}))}};
    }

    _processFormData(event, form, formData) {
      const data = super._processFormData(event, form, formData);
      const config = data.flags?.[MODULE_ID]?.attachment;
      if (!config) return data;
      const parent = mountParent(this.item);
      config.slot = parent ? slotType(this.item) : normalizeSlot(config.slot);
      if (!config.slot) throw new Error("Enter an attachment type.");
      config.space = Number(config.space);
      if (!Number.isSafeInteger(config.space) || config.space < 1) throw new Error("Enter a whole number of attachment spaces, at least 1.");
      if (parent && config.space > attachmentSpace(this.item)) {
        const others = attachedItems(parent).filter(item => item !== this.item);
        const available = attachmentSlots(parent)[config.slot] - occupiedAttachmentSpaces(others, config.slot);
        if (!(config.space <= available)) throw new Error("The host does not have enough spaces of this type.");
      }
      const flags = String(config.flags ?? "").split(/[,\n]/).map(flag => flag.trim()).filter(Boolean);
      config.flags = [...new Set(flags.map(flag => game.modules.get("swade-better-effects")?.api?.normalizeFlag?.(flag) ?? flag.toLowerCase()).filter(Boolean))];
      config.toggleSounds = {on: config.toggleSounds?.on?.trim() ?? "", off: config.toggleSounds?.off?.trim() ?? ""};
      config.weaponSounds = Object.fromEntries(Object.keys(attachmentSoundFields).map(key =>
        [key, config.weaponSounds?.[key]?.trim() ?? ""]));
      config.laser = {enabled: config.laser?.enabled === true, color: laserColor(config.laser?.color)};
      const recoil = Number(config.recoil || 0);
      if (!Number.isSafeInteger(recoil)) throw new Error("Enter a whole-number Recoil modifier.");
      config.recoil = recoil || null;
      if (!config.toggleable && this.item.getFlag(MODULE_ID, "attachmentOff")) data.flags[MODULE_ID].attachmentOff = false;
      for (const [key, , type] of fields) {
        const value = String(config.stats?.[key] ?? "").trim();
        config.stats[key] = value === "" ? null : type === "boolean" ? value === "true"
          : ["number", "range-type", "die"].includes(type) ? Number(value) : value;
        if (["shots", "ap", "rof", "damageDice", "bonusDamageDice", "armor", "toughness"].includes(key) && value
          && (!Number.isSafeInteger(Number(value)) || Number(value) < (["rof", "damageDice", "bonusDamageDice"].includes(key) ? 1 : 0)))
          throw new Error(`Invalid ${key} override.`);
        if (["damage", "traitMod"].includes(key) && value && !Roll.validate(key === "damage" ? value.replace(/@str\b/gi, "1d6x") : `1${/^[+-]/.test(value) ? "" : "+"}${value}`))
          throw new Error(`Invalid ${key} formula.`);
      }
      config.penalties = Object.fromEntries(["short", "medium", "long"].map(key => [key, Number(config.penalties?.[key]) || 0]));
      config.templates = Object.fromEntries(shapes.map(([key]) => {
        const value = String(config.templates?.[key] ?? "");
        return [key, value === "" ? null : value === "true"];
      }));
      config.actions = [...form.querySelectorAll("[data-attachment-action]")].map(row => {
        const read = key => row.querySelector(`[data-field="${key}"]`).value.trim();
        return {name: read("name"), type: read("type"), override: read("override"), modifier: read("modifier"), range: read("range"),
          dice: Math.max(1, Number(read("dice")) || 1), resourcesUsed: Math.max(0, Number(read("resourcesUsed")) || 0),
          ap: null, isHeavyWeapon: false, macroActor: "default", uuid: read("uuid") || null};
      }).filter(action => action.name);
      return data;
    }
  }
  CONFIG.Item.dataModels[ATTACHMENT_TYPE] = AttachmentData;
  CONFIG.Item.typeLabels[ATTACHMENT_TYPE] = "TYPES.Item.swade-better-combat.attachment";
  wrapMethod(CONFIG.Item.documentClass, "getDefaultArtwork", function (original, data) {
    const artwork = original(data);
    return data?.type === ATTACHMENT_TYPE ? {...artwork, img: defaultIcon} : artwork;
  });
  Hooks.on("preCreateItem", (item, data) => {
    if (item.type !== ATTACHMENT_TYPE) return;
    const img = data.img ?? item.img;
    if (!img || img === CONFIG.Item.documentClass.DEFAULT_ICON || img === `systems/swade/assets/icons/${ATTACHMENT_TYPE}.svg`)
      item.updateSource({img: defaultIcon});
  });
  foundry.documents.collections.Items.registerSheet(MODULE_ID, AttachmentSheet, {types: [ATTACHMENT_TYPE], makeDefault: true, label: "Attachment"});
  wrapMethod(CONFIG.Item.documentClass.prototype, "_getSheetClass", function (original, ...args) {
    return this.type === ATTACHMENT_TYPE ? AttachmentSheet : original(...args);
  });
}

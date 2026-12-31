import {isAttackWeapon, wrapMethod} from "./shared.mjs";
import {parseTargetRange} from "./targeting-range.mjs";

const handModes = {MAIN_HAND: "MainHand", OFF_HAND: "OffHand", TWO_HANDS: "TwoHands"};
const equipStates = () => CONFIG.SWADE.CONST.EQUIP_STATE;
const equipLabel = mode => "SWADE.ItemEquipStatus." + mode;
const menus = new WeakSet();

export function registerShields() {
  const models = CONFIG.Item.dataModels;
  const DamageField = models.weapon.defineSchema().damage.constructor;
  const {StringField, NumberField} = foundry.data.fields;
  class CombatShieldData extends models.shield {
    static defineSchema() {
      return {...super.defineSchema(),
        damage: new DamageField({initial: "@str+1d4", label: "SWADE.Dmg"}),
        ap: new NumberField({initial: 0, integer: true, min: 0, label: "SWADE.Ap"}),
        range: new StringField({initial: "", label: "SWADE.Range._name"})};
    }

    get isMelee() { return !!this.damage?.trim(); }
    get isRanged() { return this.isMelee && !!parseTargetRange(this.range); }

    get traitModifiers() {
      if (!this.isMelee) return super.traitModifiers;
      const actor = this.parent.actor;
      const modifiers = [...super.traitModifiers ?? [], ...actor?.system.stats?.globalMods?.attack ?? []];
      if (this.equipStatus === equipStates().OFF_HAND && !actor?.getFlag("swade", "ambidextrous"))
        modifiers.push({label: game.i18n.localize("SWADE.OffHandPenalty"), value: -2});
      return modifiers;
    }

    prepareDerivedData() {
      super.prepareDerivedData();
      if (this.isMelee && !this.actions.trait?.trim())
        this.actions.trait = game.i18n.localize("SWADE.Skills.Fighting");
    }
  }
  models.shield = CombatShieldData;
}

export function addHeldShieldParry(actorData, parry) {
  const {MAIN_HAND, OFF_HAND, TWO_HANDS} = equipStates();
  const sources = actorData.stats.parry;
  for (const shield of actorData.parent.itemTypes.shield ?? []) {
    if (![MAIN_HAND, OFF_HAND, TWO_HANDS].includes(shield.system.equipStatus)) continue;
    const value = shield.system.parry ?? 0;
    parry += value;
    sources.shield += value;
    sources.sources.push({label: shield.name, value});
  }
  return parry;
}

export function restrictShieldCover(target, ranged, modifiers) {
  if (ranged || modifiers?.bestCover?.label !== "SWADE.Cover.Shield") return;
  const cover = CONFIG.SWADE.rollModifiers.cover.modifiers;
  let bestCover;
  // SWADE keeps only the strongest Cover modifier. Recover any scene Cover the shield displaced.
  for (const region of target?.regions ?? []) {
    for (const behavior of region.behaviors ?? []) {
      if (behavior.disabled || behavior.type !== "attackModifiers") continue;
      const modifier = cover[behavior.system.cover];
      if (modifier && (!bestCover || modifier.value < bestCover.value)) bestCover = modifier;
    }
  }
  modifiers.bestCover = bestCover;
}

export function installShields() {
  // Native weapon rolls call the system's internal calculator before emitting this hook.
  Hooks.on("swadeCalculateDefaultAttackMods", (_source, target, _skill, _item, ranged, _melee, _additional, best) => {
    restrictShieldCover(target, ranged, best);
  });
  // Shield attacks and per-target calculations call the exported calculator directly.
  wrapMethod(game.swade.util, "getDefaultAttackModifiers", function (original, source, target, item, ranged, melee, ...args) {
    const result = original(source, target, item, ranged, melee, ...args);
    restrictShieldCover(target, ranged, result.bestNonStackingMods);
    return result;
  });
  const prototypes = new Set(Object.values(CONFIG.Actor.dataModels).map(model => model.prototype));
  for (const prototype of prototypes) {
    if (Object.hasOwn(prototype, "calcParry")) wrapMethod(prototype, "calcParry", function (original, ...args) {
      return addHeldShieldParry(this, original(...args));
    });
  }
  wrapMethod(game.swade.sheets.SwadeItemSheetV2.prototype, "_prepareContext", async function (original, options) {
    const context = await original(options);
    if (this.item.type === "shield") {
      for (const [state, mode] of Object.entries(handModes))
        context.equipStatusOptions[equipStates()[state]] = equipLabel(mode);
    }
    return context;
  });
  const dialog = game.swade.RollDialog.prototype;
  const attack = Object.getOwnPropertyDescriptor(dialog, "isAttack");
  if (attack?.get) Object.defineProperty(dialog, "isAttack", {...attack, get() {
    return attack.get.call(this) || (this.isTraitRoll && this.ctx?.item?.type === "shield" && isAttackWeapon(this.ctx.item));
  }});
  Hooks.on("renderApplicationV2", app => {
    const actor = app.document;
    const menu = app._equipStateMenu;
    if (actor?.documentName !== "Actor" || !Array.isArray(menu?.menuItems) || menus.has(menu)) return;
    menus.add(menu);
    for (const entry of menu.menuItems) {
      if (!Object.values(handModes).some(mode => entry.label === game.i18n.localize(equipLabel(mode)))) continue;
      const visible = entry.visible;
      entry.visible = row => actor.items.get(row.closest(".item")?.dataset.itemId)?.type === "shield"
        || (typeof visible === "function" ? visible(row) : visible);
    }
  });
}

export function renderShieldFields(item, root, editable) {
  const anchor = root.querySelector('.sheet-sidebar [name="system.parry"]')?.closest(".form-group");
  if (!anchor || root.querySelector('.sheet-sidebar [name="system.damage"]')) return;
  const doc = root.ownerDocument;
  const rows = [["range", "SWADE.Range._name", "text"], ["damage", "SWADE.Dmg", "text"], ["ap", "SWADE.Ap", "number"]]
    .map(([key, label, type]) => {
      const row = doc.createElement("div");
      row.className = "form-group";
      const caption = doc.createElement("label");
      const fields = doc.createElement("span");
      fields.className = "form-fields";
      const input = doc.createElement("input");
      Object.assign(input, {id: item.uuid + "-" + key, name: "system." + key, type, value: item.system[key], disabled: !editable});
      if (type === "number") {
        input.min = "0";
        input.step = "1";
        input.dataset.dtype = "Number";
      }
      caption.htmlFor = input.id;
      caption.textContent = game.i18n.localize(label);
      fields.append(input);
      row.append(caption, fields);
      return row;
    });
  anchor.before(...rows);
}

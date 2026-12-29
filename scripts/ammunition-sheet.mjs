import {MODULE_ID, report, wrapMethod} from "./shared.mjs";
import {AMMUNITION_TYPE, ammoRangeBands, ammunitionNameFlag, chargeExpired, isAmmunitionSupply, magazineShot,
  parseAmmunitionFlags, supplyData} from "./equipment.mjs";
import {formatMagazineNames, magazineNames} from "./magazine-profile.mjs";
import {ATTACHMENT_TYPE} from "./attachments.mjs";
import {damageBands, supplyDamageOverride, validDamageFormula} from "./range-damage.mjs";
import {ammoBehaviorDocument, ammoBehaviorLabels, ammoBehaviorTriggers, ammoBehaviors} from "./ammunition-behaviors.mjs";

const defaultIcon = "icons/weapons/ammunition/arrows-war-white.webp";
const needsDefaultIcon = img => !img || img === "icons/svg/item-bag.svg" || img === "icons/svg/mystery-man.svg"
  || img === `systems/swade/assets/icons/${AMMUNITION_TYPE}.svg`
  || img === CONFIG.Item.documentClass.DEFAULT_ICON;

export function registerAmmunition() {
  const {NumberField, StringField, BooleanField} = foundry.data.fields;
  class AmmunitionData extends CONFIG.Item.dataModels.gear {
    static defineSchema() {
      return {...super.defineSchema(),
        quantity: new NumberField({initial: 1, min: 0, integer: true}),
        subtype: new StringField({initial: "loose", choices: ["loose", "magazine", "charge"]}),
        ammoCode: new StringField({initial: () => foundry.utils.randomID()}),
        destroyWhenEmpty: new BooleanField({initial: true})
      };
    }
  }
  const {HandlebarsApplicationMixin} = foundry.applications.api;
  const {ItemSheetV2} = foundry.applications.sheets;
  class AmmunitionSheet extends HandlebarsApplicationMixin(ItemSheetV2) {
    static DEFAULT_OPTIONS = {
      classes: ["better-combat-ammunition-sheet"], position: {width: 460, height: 720},
      window: {resizable: true}, sheetConfig: false, form: {closeOnSubmit: true},
    };
    static PARTS = {main: {template: `modules/${MODULE_ID}/templates/ammunition.hbs`, scrollable: ["fieldset"]}};

    async _prepareContext(options) {
      const context = await super._prepareContext(options);
      const supply = supplyData(this.item);
      const {system} = this.item;
      const showBulk = game.modules.get("swade-grid-inventory")?.active
        && game.settings.get("swade-grid-inventory", "bulkEnabled") === true;
      const magazine = system.subtype === "magazine", power = system.subtype === "charge";
      const shotName = magazine && system.charges.default?.value && magazineShot(this.item)?.name;
      const behaviors = Object.entries(ammoBehaviorLabels).map(([type, label]) =>
        ({type, label, ...supply.behaviors?.[type], when: supply.behaviors?.[type]?.when ?? "use"}));
      return {...context, item: this.item, system, supply, showBulk, magazine, power, hasPool: magazine || power,
        behaviors, behaviorTriggers: ammoBehaviorTriggers,
        damageBands: damageBands.map(band => ({band, label: band[0].toUpperCase() + band.slice(1), value: supply.rangeDamage?.[band]})),
        displayImg: this.item.img,
        expired: power && chargeExpired(supply),
        loose: !magazine && !power, charge: magazine || power ? system.charges.default ?? {value: 1, max: 1} : {value: 1, max: 1},
        raiseDice: [0, 4, 6, 8, 10, 12].map(value => ({value, label: value ? `d${value}` : "Inherit", selected: value === (supply.raiseDie ?? 0)})),
        ammoFlags: parseAmmunitionFlags([ammunitionNameFlag(this.item.name), ...parseAmmunitionFlags(supply.ammoFlags)]).join(", "),
        rollFlags: (supply.flags ?? []).join(", "), forMagazines: formatMagazineNames(supply.forMagazines),
        shotHeavyOn: supply.heavy === true, shotHeavyOff: supply.heavy === false, shotName,
        bulk: this.item.flags["swade-grid-inventory"]?.item?.bulk?.value ?? ""};
    }

    async _onRender(context, options) {
      await super._onRender(context, options);
      const select = this.element.querySelector('[name="system.subtype"]');
      const byRange = this.element.querySelector("[data-ammo-damage-toggle]");
      const name = this.element.querySelector('[name="name"]');
      const getFlags = () => this.element.querySelector('[name="flags.swade-better-combat.supply.ammoFlags"]');
      const flags = getFlags();
      if (this.isEditable) {
        const effects = game.modules.get("swade-better-effects")?.api;
        if (effects?.pickDamageType && !flags.parentElement.querySelector(".fa-droplet")) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "icon fa-solid fa-droplet";
          button.title = button.ariaLabel = game.i18n.localize("SBE.DamageTypes.Pick");
          button.addEventListener("click", () => effects.pickDamageType(getFlags(), {sheet: this}).catch(report));
          flags.after(button);
        }
        game.modules.get("swade-grid-inventory")?.api?.bindSoundFlagPicker?.(getFlags, {sheet: this});
      }
      let nameFlag = ammunitionNameFlag(name.value);
      name.addEventListener("input", () => {
        const custom = parseAmmunitionFlags(flags.value).filter(flag => flag !== nameFlag);
        nameFlag = ammunitionNameFlag(name.value);
        flags.value = parseAmmunitionFlags([nameFlag, ...custom]).join(", ");
      });
      const update = () => {
        const power = select.value === "charge", loose = select.value === "loose";
        this.element.querySelector("[data-charge-pool]").hidden = loose;
        this.element.querySelector("[data-pool-name]").textContent = power ? "Charges" : "Rounds";
        for (const field of this.element.querySelectorAll("[data-power-only]")) field.hidden = !power;
        this.element.querySelector("[data-ammo-range]").hidden = power;
        this.element.querySelector("[data-ammo-damage]").hidden = power;
        this.element.querySelector("[data-ammo-only]").hidden = power;
        this.element.querySelector("[data-ammo-damage-flat]").hidden = byRange.checked;
        this.element.querySelector("[data-ammo-damage-bands]").hidden = !byRange.checked;
        this.element.querySelector("[data-heavy-label]").textContent = power ? "Heavy Weapon / Armor" : "Heavy Weapon";
        for (const field of this.element.querySelectorAll("[data-shot-only]")) field.hidden = !loose;
        this.element.querySelector("[data-not-shot]").hidden = loose;
      };
      select.addEventListener("change", update);
      byRange.addEventListener("change", update);
      update();
      for (const row of this.element.querySelectorAll("[data-ammo-behavior]")) {
        const type = row.dataset.ammoBehavior;
        const toggle = row.querySelector('input[type="checkbox"]');
        const fields = row.querySelector("[data-ammo-behavior-fields]");
        const uuid = row.querySelector("[data-ammo-reference]");
        const link = row.querySelector("[data-ammo-link]");
        const remove = row.querySelector("[data-ammo-remove]");
        let document;
        async function refreshLink() {
          const value = uuid.value.trim();
          const resolved = value && await ammoBehaviorDocument(type, value).catch(() => null);
          if (!row.isConnected || value !== uuid.value.trim()) return;
          document = resolved;
          link.hidden = !document;
          remove.hidden = !value;
          uuid.hidden = !!document;
          if (!document) return;
          uuid.value = document.uuid;
          link.querySelector("span").textContent = document.name;
          const img = link.querySelector("img");
          img.src = document.img || "icons/svg/item-bag.svg";
        }
        toggle.addEventListener("change", () => { fields.hidden = !toggle.checked; });
        uuid.addEventListener("change", () => void refreshLink());
        remove.addEventListener("click", () => {
          uuid.value = "";
          void refreshLink().then(() => uuid.focus());
        });
        link.addEventListener("click", () => document?.sheet?.render({force: true}));
        const zone = uuid.parentElement;
        zone.addEventListener("dragover", event => { if (this.isEditable) event.preventDefault(); });
        zone.addEventListener("drop", event => {
          if (!this.isEditable) return;
          event.preventDefault();
          event.stopPropagation();
          const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
          if (data.uuid) {
            uuid.value = data.uuid;
            void refreshLink();
          }
        });
        void refreshLink();
      }
      const capacity = this.element.querySelector('[name="magazineCapacity"]');
      const rounds = this.element.querySelector('[name="magazineRounds"]');
      capacity.addEventListener("change", () => {
        const max = capacity.valueAsNumber;
        if (Number.isSafeInteger(max) && max > 0 && rounds.valueAsNumber > max) rounds.value = max;
      });
    }

    async _processSubmitData(event, form, data, options) {
      const supply = data.flags?.[MODULE_ID]?.supply;
      if (supply && data.system.subtype !== "charge") {
        for (const [type, {uuid}] of Object.entries(ammoBehaviors(supply.behaviors))) {
          if (!await ammoBehaviorDocument(type, uuid).catch(() => null))
            throw new Error(`Choose an accessible reference for ${ammoBehaviorLabels[type]}.`);
        }
      }
      return super._processSubmitData(event, form, data, options);
    }

    _processFormData(event, form, formData) {
      const data = super._processFormData(event, form, formData);
      const supply = data.flags?.[MODULE_ID]?.supply;
      if (!supply) return data;
      const power = data.system.subtype === "charge", loose = data.system.subtype === "loose";
      const loaded = this.item.system.subtype === "magazine" && this.item.system.charges.default?.value
        && magazineShot(this.item);
      if (loaded && data.system.subtype !== "magazine")
        throw new Error("Unload the Shot before changing the magazine’s format.");
      supply.kind = power ? "pack" : "ammo";
      supply.code = supplyData(this.item).code;
      if (loose) supply.heavy = data.shotHeavy === "on" ? true : data.shotHeavy === "off" ? false : null;
      delete data.shotHeavy;
      supply.forMagazines = loose ? magazineNames(supply.forMagazines) : [];
      supply.damage = String(supply.damage ?? "").trim();
      supply.range = String(supply.range ?? "").trim();
      supply.damageOverride = String(supply.damageOverride ?? "").trim();
      supply.rangeDamage = Object.fromEntries(damageBands.map(band => [band, String(supply.rangeDamage?.[band] ?? "").trim()]));
      const override = !power && supplyDamageOverride(supply);
      if (override && !Object.values(typeof override === "string" ? [override] : override).every(validDamageFormula))
        throw new Error("Enter a valid damage formula in Override Damage.");
      if (supply.damage && !Roll.validate(`1${/^[+-]/.test(supply.damage) ? "" : "+"}${supply.damage}`))
        throw new Error("Enter a valid damage modifier.");
      if (supply.range && !ammoRangeBands(supply.range)) throw new Error("Enter three increasing range bands, such as 12/24/48.");
      const optionalNumber = value => [undefined, null, ""].includes(value) ? null : Number(value);
      supply.rangeScale = optionalNumber(supply.rangeScale) ?? (loose ? null : 1);
      if (supply.rangeScale !== null && (!Number.isFinite(supply.rangeScale) || supply.rangeScale <= 0))
        throw new Error("Enter a positive range multiplier.");
      supply.damageDieSteps = optionalNumber(supply.damageDieSteps) ?? (loose ? null : 0);
      if (supply.damageDieSteps !== null && (!Number.isInteger(supply.damageDieSteps) || Math.abs(supply.damageDieSteps) > 4))
        throw new Error("Enter a whole number from −4 to 4 for damage die steps.");
      const nameFlag = ammunitionNameFlag(data.name ?? this.item.name);
      supply.ammoFlags = parseAmmunitionFlags(supply.ammoFlags).filter(flag => flag !== nameFlag);
      supply.flags = parseAmmunitionFlags(supply.flags);
      const bulk = data.flags["swade-grid-inventory"]?.item?.bulk;
      if (bulk && !/^(?:|L|\d+)$/i.test(bulk.value.trim())) throw new Error("Bulk must be blank, L, or a nonnegative whole number.");
      const {magazineRounds, magazineCapacity} = data;
      delete data.magazineRounds;
      delete data.magazineCapacity;
      if (data.system.subtype === "magazine" || power) {
        const rounds = Number(magazineRounds), max = Number(magazineCapacity);
        const previous = this.item.system.charges.default?.max ?? 1;
        if (!Number.isSafeInteger(rounds) || !Number.isSafeInteger(max) || rounds < 0 || max < 1 || (rounds > max && max >= previous))
          throw new Error(`${power ? "Charges" : "Rounds"} must be between zero and capacity.`);
        const value = Math.min(rounds, max);
        if (!value && data.system.subtype === "magazine" && this.item.getFlag(MODULE_ID, "magazineShot"))
          data.flags[MODULE_ID].magazineShot = foundry.data.operators.ForcedDeletion.create();
        const charges = this.item.toObject().system.charges.charges;
        const rechargeType = power && !supply.expendable ? "manual" : "finite";
        data.system.charges = {hasCharges: true, charges: [{...charges[0], value, max, rechargeType}, ...charges.slice(1)]};
        if (power) {
          const durationHours = Number(supply.durationHours);
          if (!Number.isFinite(durationHours) || durationHours < 0) throw new Error("Enter a nonnegative duration in hours.");
          supply.durationHours = durationHours;
          supply.raiseDie = Number(supply.raiseDie) || 0;
          if (this.item.system.subtype !== "charge" || value > (this.item.system.charges.default?.value ?? 0)) {
            supply.expiresAt = null;
            supply.remainingDuration = null;
          }
        }
      }
      return data;
    }
  }
  CONFIG.Item.dataModels[AMMUNITION_TYPE] = AmmunitionData;
  CONFIG.Item.typeLabels[AMMUNITION_TYPE] = "TYPES.Item.swade-better-combat.ammunition";
  CONFIG.Item.typeIcons ??= {};
  CONFIG.Item.typeIcons[AMMUNITION_TYPE] = "fa-solid fa-bullseye";
  wrapMethod(CONFIG.Item.documentClass, "getDefaultArtwork", function (original, data) {
    const artwork = original(data);
    return data?.type === AMMUNITION_TYPE ? {...artwork, img: defaultIcon} : artwork;
  });
  Hooks.on("preCreateItem", (item, data) => {
    if (item.type === AMMUNITION_TYPE && needsDefaultIcon(data.img ?? item.img)) item.updateSource({img: defaultIcon});
  });
  foundry.documents.collections.Items.registerSheet(MODULE_ID, AmmunitionSheet, {types: [AMMUNITION_TYPE],
    makeDefault: true, label: "Ammunition"});
  wrapMethod(CONFIG.Item.documentClass.prototype, "_getSheetClass", function (original, ...args) {
    return this.type === AMMUNITION_TYPE ? AmmunitionSheet : original(...args);
  });
}

export function installAmmunitionInventory() {
  // SWADE's standard inventory template renders a fixed Gear section.
  for (const Sheet of [game.swade.sheets?.CharacterSheet, game.swade.sheets?.SwadeNPCSheet]) {
    if (!Sheet) continue;
    wrapMethod(Sheet.prototype, "_prepareContext", async function (original, options) {
      const context = await original(options);
      for (const type of [AMMUNITION_TYPE, ATTACHMENT_TYPE]) {
        const items = context.itemTypes?.[type];
        if (items?.length) context.itemTypes.gear = [...(context.itemTypes.gear ?? []), ...items];
      }
      return context;
    });
  }
  const roots = new WeakSet();
  Hooks.on("renderApplicationV2", (app, root) => {
    const actor = app.document;
    if (actor?.documentName !== "Actor" || roots.has(root)) return;
    roots.add(root);
    root.addEventListener("dblclick", event => {
      if (event.button !== 0 || event.shiftKey) return;
      const row = event.target.closest(".inventory [data-item-id], .quickaccess-list [data-item-id]");
      const item = row && actor.items.get(row.dataset.itemId);
      if (!isAmmunitionSupply(item)) return;
      event.preventDefault();
      event.stopPropagation();
      void item.sheet.render({force: true});
    }, {capture: true});
  });
}

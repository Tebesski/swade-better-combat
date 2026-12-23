import {MODULE_ID, report} from "./shared.mjs";
import {equipmentData, isCombatSupply, parseAmmunitionFlags, SUCCESSFUL_ATTACK, supplyIdentity, withInventory} from "./equipment.mjs";
import {automaticPowerAction, behaviorTypes, legacyPoweredActions, rollBehaviors} from "./powered-actions.mjs";
import {formatMagazineNames, magazineNames} from "./magazine-profile.mjs";
import {parseReach, parseTargetRange} from "./targeting-range.mjs";

const {ApplicationV2, HandlebarsApplicationMixin} = foundry.applications.api;
const windows = new WeakMap();
const powerWindows = new WeakMap();
const entryKey = entry => entry.uuid ?? entry.code;
const equipmentFlag = "flags." + MODULE_ID + ".equipment.";

class SupplySettings extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["better-combat-ammo-window"],
    position: {width: 380},
    actions: {
      openSupply(event, target) {
        event.preventDefault();
        void foundry.utils.fromUuid(target.dataset.uuid).then(item => item?.sheet?.render({force: true})).catch(report);
      },
      removeSupply(event, target) {
        event.preventDefault();
        void this.updateEntries(entries => entries.filter(entry => entryKey(entry) !== target.dataset.key)).catch(report);
      }
    }
  };
  static PARTS = {main: {template: `modules/${MODULE_ID}/templates/ammunition-settings.hbs`}};

  get title() { return `${this.item.name} · Ammunition settings`; }
  get supplyKind() { return "ammo"; }
  get listKey() { return "ammunition"; }
  get dropLabel() { return "Drop ammunition here"; }
  get entries() { return equipmentData(this.item)[this.listKey] ?? []; }

  async _prepareContext() {
    let known;
    const matches = (item, code) => {
      const profile = isCombatSupply(item) && supplyIdentity(item, {legacy: this.supplyKind === "ammo"});
      return profile?.kind === this.supplyKind && profile.code === code;
    };
    const entries = await Promise.all(this.entries.map(async entry => {
      const linked = entry.uuid ? await foundry.utils.fromUuid(entry.uuid).catch(() => null) : null;
      if (!linked) known ??= [...this.item.actor?.items ?? [], ...game.items];
      const supply = linked ?? known.find(item => item.name === entry.name && matches(item, entry.code))
        ?? known.find(item => matches(item, entry.code));
      return {key: entryKey(entry), uuid: supply?.uuid, img: supply?.img ?? entry.img ?? "icons/svg/item-bag.svg", name: supply?.name ?? entry.name};
    }));
    return {entries, dropLabel: this.dropLabel,
      acceptedAmmoFlags: formatMagazineNames(equipmentData(this.item).acceptedAmmoFlags)};
  }

  _attachPartListeners(partId, element, options) {
    super._attachPartListeners(partId, element, options);
    const field = element.querySelector('[name="acceptedAmmoFlags"]');
    if (!field) return;
    field.addEventListener("change", () => {
      const acceptedAmmoFlags = parseAmmunitionFlags(magazineNames(field.value));
      field.value = formatMagazineNames(acceptedAmmoFlags);
      void this.save(() => ({acceptedAmmoFlags})).catch(report);
    });
    field.addEventListener("keydown", event => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      field.blur();
    });
  }

  _attachFrameListeners() {
    super._attachFrameListeners();
    this.element.addEventListener("dragover", event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    this.element.addEventListener("drop", event => {
      event.preventDefault();
      event.stopPropagation();
      void this.addSupply(event).catch(report);
    });
    this.element.addEventListener("keydown", event => {
      if (!["Enter", " "].includes(event.key) || !event.target.matches(".better-combat-ammo-list a[data-action]")) return;
      event.preventDefault();
      event.target.click();
    });
  }

  async addSupply(event) {
    const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
    const supply = data.type === "Item" && await CONFIG.Item.documentClass.fromDropData(data);
    const legacy = this.supplyKind === "ammo" && supply?.name === this.item.system.ammo;
    const profile = isCombatSupply(supply) && supplyIdentity(supply, {legacy});
    if (profile?.kind !== this.supplyKind) return ui.notifications.warn(this.supplyKind === "pack" ? "Drop a charge or power pack." : "Drop an ammunition item.");
    const entry = {code: profile.code, name: supply.name, uuid: supply.uuid, img: supply.img};
    await this.updateEntries(entries => {
      const index = entries.findIndex(existing => this.supplyKind === "pack" ? existing.code === entry.code : existing.uuid ? existing.uuid === entry.uuid
        : existing.code === entry.code && existing.name === entry.name);
      return index < 0 ? [...entries, entry] : entries.with(index, entry);
    });
  }

  async updateEntries(change) {
    if (!this.item.isOwner) return;
    await this.save(() => ({[this.listKey]: change(this.entries)}));
    if (this.rendered) await this.render();
  }

  async save(changes) {
    if (!this.item.isOwner) return;
    return withInventory(this.item.actor ?? this.item, () => this.item.update(Object.fromEntries(
      Object.entries(changes()).map(([key, value]) => [equipmentFlag + key, value]))));
  }
}

class PowerSettings extends SupplySettings {
  static DEFAULT_OPTIONS = {classes: ["better-combat-power-window"], position: {width: 540, height: 520}, window: {resizable: true},
    actions: {
      addPoweredAction() {
        const id = foundry.utils.randomID();
        this.openRows.add(id);
        return this.editRules(rules => rules.push({id, name: "Powered Action", trigger: this.item.type === "weapon" ? "attack" : "hit",
          mode: "spend", cost: 1, pack: "", automatic: false, burnout: false, behaviors: []})).catch(report);
      },
      removePoweredAction(_event, control) {
        return this.editRules(rules => {
          const index = rules.findIndex(rule => rule.id === control.dataset.actionId);
          if (index >= 0) rules.splice(index, 1);
        }).catch(report);
      },
      addBehavior(_event, control) {
        const id = foundry.utils.randomID();
        this.openRows.add(id);
        return this.editRules(rules => rules.find(rule => rule.id === control.dataset.actionId)?.behaviors.push({id, type: "note"})).catch(report);
      },
      removeBehavior(_event, control) {
        return this.editRules(rules => {
          const rule = rules.find(rule => rule.id === control.dataset.actionId);
          if (rule) rule.behaviors = rule.behaviors.filter(entry => entry.id !== control.dataset.behaviorId);
        }).catch(report);
      },
      clearPowerReference(_event, control) {
        const field = control.closest("[data-power-behavior]").querySelector("[data-power-reference]");
        field.value = "";
        return this.saveField(field).catch(report);
      }
    }};
  static PARTS = {main: {template: "modules/" + MODULE_ID + "/templates/ammunition-settings.hbs", scrollable: [""]}};
  openRows = new Set();

  get title() { return this.item.name + " · Power settings"; }
  get supplyKind() { return "pack"; }
  get listKey() { return "packs"; }
  get dropLabel() { return "Drop a charge here"; }

  async _prepareContext() {
    const context = await super._prepareContext();
    const item = this.item;
    if (item.type === "gear") return {...context, power: true, chargesOnly: true};
    const data = equipmentData(item);
    const triggers = item.type === "weapon" ? {attack: "Attack", damage: "Damage", action: "On Action use"}
      : {hit: "On hit", "damage-taken": "On damage", action: "On Action use"};
    const named = Object.fromEntries(Object.entries(item.system.actions?.additional ?? {})
      .map(([id, action]) => [id, action.name || id]));
    const packs = {"": "Any compatible charge", ...Object.fromEntries(this.entries.map(({code, name}) => [code, name]))};
    const rows = await Promise.all(legacyPoweredActions(item, data).map(async rule => {
      const types = {...triggers};
      if (rule.trigger === SUCCESSFUL_ATTACK) types[SUCCESSFUL_ATTACK] = "On successful attack (legacy)";
      const available = behaviorTypes[rule.trigger] ?? behaviorTypes.attack;
      const choices = {"": "Choose an Action", ...(rule.action === "formula" ? {formula: "Attack"} : {}),
        ...(rule.action === "damage" ? {damage: "Damage"} : {}), ...named};
      const supply = {...packs, ...(rule.pack && !Object.hasOwn(packs, rule.pack) ? {[rule.pack]: rule.pack + " (unlinked)"} : {})};
      return {...rule, types, choices, supply, open: this.openRows.has(rule.id), spends: rule.mode !== "continuous", named: rule.trigger === "action",
        enabled: rule.enabled !== false, automatic: automaticPowerAction(rule, data),
        behaviors: await Promise.all((rule.behaviors ?? []).map(async behavior => {
          const {type} = behavior;
          const drop = {macro: "Macro", effect: "Effect", power: "Power"}[type];
          const document = drop && behavior.uuid ? await foundry.utils.fromUuid(behavior.uuid).catch(() => null) : null;
          const link = document && {uuid: document.uuid, name: document.name, img: document.img};
          return {...behavior, type, available, label: available[type] ?? type, open: this.openRows.has(behavior.id),
            rolls: type === "request", drop, link, text: {chat: "Chat message", note: "Note text"}[type], flags: type === "flags", damage: type === "damage",
            recipientOptions: ["request", "effect"].includes(type) ? {"": "Default", source: "Item user", target: "Target"} : null,
            range: type === "range", number: ["attack", "ap"].includes(type), canCondition: rule.trigger === "damage" && !rollBehaviors.has(type),
            damageModes: {replace: "Replace formula", add: "Add formula", step: "Step base die", raise: "Set raise die"},
            dieSteps: behavior.mode === "step", raiseDie: behavior.mode === "raise",
            raiseDice: {4: "d4", 6: "d6", 8: "d8", 10: "d10", 12: "d12", 20: "d20"}};
        }))};
    }));
    return {...context, power: true, rows, requiresPower: data.requiresPower, soundBurnout: data.soundBurnout,
      modes: {continuous: "Continuous charge", spend: "Spends charges"},
      conditions: {"": "Any damage result", shaken: "Only on Shaken", wounded: "Only on Wounded"}};
  }

  _attachPartListeners(partId, element, options) {
    super._attachPartListeners(partId, element, options);
    element.addEventListener("change", event => { void this.saveField(event.target).catch(report); });
    for (const details of element.querySelectorAll("details[data-open-key]")) details.addEventListener("toggle", () => {
      if (details.open) this.openRows.add(details.dataset.openKey);
      else this.openRows.delete(details.dataset.openKey);
    });
    for (const zone of element.querySelectorAll("[data-power-drop]")) {
      zone.addEventListener("dragover", event => { event.preventDefault(); });
      zone.addEventListener("drop", async event => {
        event.preventDefault();
        event.stopPropagation();
        try {
          const {uuid} = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
          if (!uuid) return;
          const field = zone.querySelector("[data-power-reference]");
          field.value = uuid;
          await this.saveField(field);
        } catch (error) { report(error); }
      });
    }
  }

  async _onClose(options) {
    this.openRows.clear();
    await super._onClose(options);
  }

  async editRules(change, refresh = true) {
    await this.save(() => {
      const data = equipmentData(this.item);
      const poweredActions = structuredClone(legacyPoweredActions(this.item, data)
        .map(rule => ({...rule, automatic: automaticPowerAction(rule, data)})));
      change(poweredActions);
      return {poweredActions};
    });
    if (refresh && this.rendered) await this.render();
  }

  async saveField(field) {
    const key = field.name;
    if (!key || field.checkValidity?.() === false) return field.reportValidity?.();
    if (key === "requiresPower") return this.save(() => ({requiresPower: field.checked}));
    if (key === "soundBurnout") return this.save(() => ({soundBurnout: field.value.trim()}));
    const actionId = field.closest("[data-power-action]")?.dataset.powerAction;
    const behaviorId = field.closest("[data-power-behavior]")?.dataset.powerBehavior;
    if (!actionId) return;
    const value = field.type === "checkbox" ? field.checked : field.type === "number" ? field.valueAsNumber || 0 : field.value.trim();
    if (key === "uuid" && value) {
      const item = await foundry.utils.fromUuid(value);
      const expected = field.dataset.powerReference;
      const valid = expected === "Macro" ? item?.documentName === "Macro" && item.canExecute
        : expected === "Power" ? item?.type === "power"
          : item?.documentName === "ActiveEffect" || item?.documentName === "Item" && item.effects?.size;
      if (!valid || !item.testUserPermission(game.user, "LIMITED")) throw new Error("Choose an accessible " + expected + ".");
    }
    await this.editRules(rules => {
      const rule = rules.find(entry => entry.id === actionId);
      if (!rule) return;
      if (behaviorId) {
        const index = rule.behaviors.findIndex(entry => entry.id === behaviorId);
        if (index < 0) return;
        const behavior = rule.behaviors[index];
        if (key === "value" && value && behavior.type === "range" && (parseTargetRange(value)?.length ?? 0) < 3
          && parseReach(value, game.i18n.localize("SWADE.Reach")) === null && !/^touch$/i.test(value))
          throw new Error("Enter a range such as 3/6/12, Reach+1, or Touch.");
        if (key === "value" && value && behavior.type === "damage") {
          if (behavior.mode === "raise" && ![4, 6, 8, 10, 12, 20].includes(Number(value))) throw new Error("Choose a valid die size, such as 8.");
          if (["replace", "add"].includes(behavior.mode)) {
            const formula = String(value).replace(/@str\b/gi, "1d6x");
            const testFormula = behavior.mode === "add" ? `1${/^[+-]/.test(formula) ? "" : "+"}${formula}` : formula;
            if (!Roll.validate(testFormula))
              throw new Error("Enter a valid damage formula.");
          }
        }
        if (key === "type") rule.behaviors[index] = {id: behaviorId, type: value, ...(value === "damage" ? {mode: "add"} : {})};
        else {
          rule.behaviors[index][key] = value;
          if (key === "mode") rule.behaviors[index].value = value === "raise" ? 6 : value === "step" ? 1 : "";
        }
      } else {
        rule[key] = value;
        if (key === "trigger") {
          const supported = behaviorTypes[value] ?? behaviorTypes.attack;
          rule.behaviors = rule.behaviors.filter(entry => Object.hasOwn(supported, entry.type));
        }
      }
    }, ["type", "mode", "trigger", "name", "uuid"].includes(key));
  }
}

function openSupplySettings(item, apps, App) {
  if (!item.isOwner) return;
  let app = apps.get(item);
  if (!app) {
    app = new App();
    app.item = item;
    apps.set(item, app);
  }
  return app.render({force: true});
}

export const openAmmunitionSettings = item => openSupplySettings(item, windows, SupplySettings);
export const openPowerSettings = item => openSupplySettings(item, powerWindows, PowerSettings);

import {MODULE_ID, report} from "./shared.mjs";
import {ammoCapacity, ammoChoices, ammoLoadPlan, ammoState, ammoStockSnapshot, equipmentData, isCombatSupply, isShot, reloadAmmo, supplyData, supplyFits, supplyIdentity,
  unloadAmmo, usesBetterCombatAmmo} from "./equipment.mjs";
import {magazineNames} from "./magazine-profile.mjs";
import {supplySummary} from "./supply-view.mjs";
import {attachedItems} from "./attachments.mjs";

const {ApplicationV2, HandlebarsApplicationMixin, DialogV2} = foundry.applications.api;
const windows = new WeakMap();

export function canManageAmmo(item) {
  return !!(item?.isOwner && item.actor?.isOwner && usesBetterCombatAmmo(item)
    && (ammoCapacity(item) || ammoState(item).batches.length));
}

export function isAmmunitionDrop(weapon, source) {
  return !!(weapon?.actor?.isOwner && weapon.isOwner && usesBetterCombatAmmo(weapon)
    && source && source.actor?.uuid === weapon.actor.uuid && weapon.actor.items.get(source.id) === source
    && isCombatSupply(source) && supplyIdentity(source, {legacy: source.name === weapon.system.ammo})?.kind === "ammo");
}

export async function promptAmmunitionDrop(weapon, source) {
  const plan = ammoLoadPlan(weapon, source.id, Infinity, {onlySource: true});
  if (!plan) {
    if (isShot(source) && magazineNames(supplyData(source).forMagazines).length
      && (weapon.system.reloadType === "magazine" || ammoState(weapon).magazine)) {
      ui.notifications.warn("Eject the magazine first, then drop the Shot onto a compatible magazine in inventory.");
      return;
    }
    ui.notifications.warn(`${source.name} cannot be loaded into ${weapon.name}. Check compatibility, capacity, and available rounds.`);
    return;
  }
  if (plan.state.rounds && !plan.state.profile) {
    ui.notifications.warn("Eject the untyped rounds before loading this ammunition.");
    return;
  }
  const {choice, state, loaded, same, count} = plan;
  const replace = !same && (state.rounds || state.magazine);
  const action = replace ? "Replace ammunition" : "Load ammunition";
  const escape = foundry.utils.escapeHTML;
  const confirm = await DialogV2.confirm({
    window: {title: action}, classes: ["standard-form", "better-combat-ammo-window"], modal: true, rejectClose: false,
    content: (choice.magazine && count === 0
      ? `<p>Load the empty <strong>${escape(choice.profile.name)}</strong> into ${escape(weapon.name)}?</p>`
      : `<p>Load <strong>${count} ${count === 1 ? "round" : "rounds"}</strong> of ${escape(choice.profile.shotName ?? choice.profile.name)} into ${escape(weapon.name)}?</p>`)
      + (replace ? "<p>The currently loaded ammunition will be returned to inventory.</p>" : ""),
    yes: {label: replace ? "Replace" : "Load"}, no: {label: "Cancel"}
  });
  if (confirm !== true) return;
  const changed = await reloadAmmo(weapon, source.id, count,
    {loaded, variant: choice.variant, capacity: choice.capacity, exact: true, onlySource: true});
  if (changed === false) ui.notifications.warn("The loaded ammunition or reserve changed. Drop the ammunition again to review the new amounts.");
}

class AmmunitionManager extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["better-combat-ammo-window"], position: {width: 420},
    actions: {
      apply() { return this.apply(false).catch(report); },
      eject() { return this.apply(true).catch(report); }
    }
  };
  static PARTS = {main: {template: `modules/${MODULE_ID}/templates/ammunition-manager.hbs`}};

  get title() { return `${this.item.name} · Manage ammunition`; }

  resetSelection() {
    this.variant = null;
    this.amount = null;
  }

  async _prepareContext() {
    this.attachmentIds = new Set(attachedItems(this.item).map(item => item.id));
    const state = ammoState(this.item);
    const {rounds, profile, magazine} = state;
    const loaded = ammoStockSnapshot(state);
    const capacity = ammoCapacity(this.item);
    const {variant} = loaded;
    const {defaultAmmoVariant} = equipmentData(this.item);
    if (!this.stock) {
      this.stock = ammoChoices(this.item, {includeBlocked: true});
      this.supplyIds = new Set(this.stock.flatMap(choice => choice.sources.map(source => source.id)));
    }
    const stock = this.stock;
    const loadable = stock.filter(choice => !choice.exceedsLimit);
    const selected = loadable.find(choice => choice.key === this.variant)
      ?? loadable.find(choice => choice.variant === defaultAmmoVariant && choice.reserve > 0)
      ?? loadable.find(choice => choice.variant === defaultAmmoVariant)
      ?? loadable.find(choice => choice.variant === variant) ?? loadable[0];
    const topUp = !magazine && !selected?.magazine && selected?.variant === variant;
    const maximum = selected?.magazine ? selected.rounds
      : Math.max(0, Math.min(selected?.reserve ?? 0, capacity - (topUp ? rounds : 0)));
    const fixedAmount = selected?.magazine;
    const canEject = !!(rounds || magazine);
    const canApply = (!!fixedAmount || maximum > 0) && !(rounds && !profile);
    const amount = this.amount == null ? maximum : this.amount === "" ? "" : Math.min(maximum, Number(this.amount));
    this.preview = {loaded, selected, maximum, fixedAmount, canApply, canEject};
    const changes = supplySummary(selected?.profile);
    const loadedName = profile?.name ?? (rounds ? "Untyped rounds" : "Empty");
    const loadedShot = magazine && rounds ? profile?.shotName ?? (profile ? "Standard rounds" : "Untyped rounds") : null;
    const choices = stock.map(choice => ({key: choice.key, name: choice.profile.name, selected: choice === selected, blocked: choice.exceedsLimit,
        stockLabel: choice.magazine ? [choice.profile.shotName,
          `${choice.rounds}/${choice.capacity} rounds${choice.quantity > 1 ? ` ×${choice.quantity}` : ""}`].filter(Boolean).join(" · ")
          : `${choice.reserve} available`}));
    return {rounds, capacity, loadedName, loadedShot, canEject, canPick: stock.length > 1 || choices.some(choice => choice.blocked), hasLoadable: !!selected,
      choices, isDefault: !!selected && selected.variant === defaultAmmoVariant,
      maximum, amount, changes, fixedAmount, canApply,
      note: canApply ? "" : rounds && !profile ? "Eject the untyped rounds to reload."
        : !capacity ? "Set the magazine capacity on the weapon sheet."
          : !selected ? (stock.length ? "" : "No compatible ammunition in reserve.")
            : loadable.length > 1 ? "The magazine is full. Choose other ammunition to switch types." : "The magazine is full."};
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    const refresh = item => {
      if (item?.actor?.uuid !== this.item.actor?.uuid) return;
      if (item.uuid !== this.item.uuid && !this.attachmentIds.has(item.id) && item.getFlag(MODULE_ID, "mountedTo") !== this.item.id
        && !this.supplyIds.has(item.id) && !supplyFits(this.item, item) && !(isCombatSupply(item) && item.name === this.item.system.ammo)) return;
      this.stock = undefined;
      if (this.busy || this.refreshFrame !== undefined) return;
      this.refreshFrame = requestAnimationFrame(() => {
        this.refreshFrame = undefined;
        if (this.rendered && !this.busy) {
          const focused = this.element.ownerDocument.activeElement;
          this.restoreAmountFocus = focused?.matches('[name="rounds"]') && this.element.contains(focused);
          this.restoreVariantFocus = focused?.matches('[name="variant"]') && this.element.contains(focused);
          void this.render().catch(report);
        }
      });
    };
    this.inventoryHooks = ["createItem", "updateItem", "deleteItem"].map(event => [event, Hooks.on(event, item => {
      if (item.uuid === this.item.uuid && event === "deleteItem") return void this.close().catch(report);
      refresh(item);
    })]);
    for (const event of ["createActiveEffect", "updateActiveEffect", "deleteActiveEffect"]) {
      this.inventoryHooks.push([event, Hooks.on(event, effect => {
        if (isCombatSupply(effect.parent)) refresh(effect.parent);
      })]);
    }
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.element.querySelector('[name="variant"]')?.addEventListener("change", event => {
      this.variant = event.target.value;
      this.amount = null;
      this.restoreVariantFocus = true;
      void this.render().catch(report);
    });
    this.element.querySelector('[name="defaultAmmo"]')?.addEventListener("change", event => {
      void this.setDefaultAmmo(event.target).catch(report);
    });
    const amount = this.element.querySelector('[name="rounds"]');
    amount?.addEventListener("input", event => { this.amount = event.target.value; });
    const variant = this.element.querySelector('[name="variant"]:enabled');
    if (this.restoreAmountFocus) (amount ?? variant)?.focus({preventScroll: true});
    if (this.restoreVariantFocus) (variant ?? amount)?.focus({preventScroll: true});
    if (this.focusEject) this.element.querySelector('[data-action="eject"]')?.focus();
    this.focusEject = false;
    this.restoreAmountFocus = false;
    this.restoreVariantFocus = false;
  }

  async setDefaultAmmo(control) {
    const {selected} = this.preview;
    if (this.busy || !selected || !canManageAmmo(this.item)) return;
    this.busy = control.disabled = true;
    this.variant = selected.key;
    try {
      if (control.checked) await this.item.setFlag(MODULE_ID, "equipment.defaultAmmoVariant", selected.variant);
      else await this.item.unsetFlag(MODULE_ID, "equipment.defaultAmmoVariant");
    } finally {
      this.busy = false;
      if (this.rendered) {
        await this.render();
        this.element.querySelector('[name="defaultAmmo"]')?.focus();
      }
    }
  }

  async _onClose(options) {
    for (const [event, id] of this.inventoryHooks ?? []) Hooks.off(event, id);
    cancelAnimationFrame(this.refreshFrame);
    this.refreshFrame = undefined;
    this.stock = undefined;
    this.operation?.resolve(false);
    this.operation = null;
    await super._onClose(options);
  }

  async apply(unloading) {
    if (this.busy || !canManageAmmo(this.item)) return;
    const {loaded, selected, fixedAmount, maximum, canApply, canEject} = this.preview;
    const field = this.element.querySelector('[name="rounds"]');
    if (unloading ? !canEject : !canApply || (!fixedAmount && !field?.reportValidity())) return;
    const amount = unloading ? Infinity : fixedAmount ? maximum : field.valueAsNumber;
    this.busy = true;
    const button = this.element.querySelector(`[data-action="${unloading ? "eject" : "apply"}"]`);
    button.disabled = true;
    try {
      const discardUntyped = unloading && loaded.variant === null;
      if (discardUntyped && !await DialogV2.confirm({
        window: {title: "Discard untyped rounds?"},
        content: "<p>Untyped rounds have no inventory stack to return to.</p>", rejectClose: false
      })) return;
      const changed = unloading ? await unloadAmmo(this.item, {amount, discardUntyped, loaded})
        : await reloadAmmo(this.item, selected.sources[0].id, amount, {loaded, variant: selected.variant, exact: true});
      if (changed === false) ui.notifications.warn("The loaded ammunition or reserve changed. Review the updated amounts.");
      else if (changed) {
        this.operation?.resolve(true);
        this.operation = null;
        this.resetSelection();
        if (!unloading && this.rendered) await this.close();
      }
    } finally {
      this.stock = undefined;
      this.busy = false;
      if (this.rendered) await this.render();
    }
  }
}

export async function openAmmunitionManager(item, mode = "reload") {
  if (!canManageAmmo(item)) return false;
  let app = windows.get(item);
  if (!app) {
    app = new AmmunitionManager();
    app.item = item;
    windows.set(item, app);
  }
  if (!app.rendered) app.resetSelection();
  app.focusEject = mode === "unload";
  const operation = app.operation ??= Promise.withResolvers();
  try {
    await app.render({force: true});
  } catch (error) {
    operation.resolve(false);
    if (app.operation === operation) app.operation = null;
    throw error;
  }
  return operation.promise;
}

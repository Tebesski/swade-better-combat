import {MODULE_ID, combatActionTaken, isAttackWeapon} from "./shared.mjs";
import {installAdvancedTargeting, registerAdvancedTargeting, withAdvancedTargeting} from "./advanced-targeting.mjs";
import {reachDistance} from "./targeting-range.mjs";
import {installAttacks, attackOutcome, attackRollShots, attackSource, copyAttackSource, damageProfiles, renderAttack, rollAdjustment, rollAttackDamage, spendStationResources, weaponDamageFormula} from "./attacks.mjs";
import {applyWounds, calculateDamage, canApplyDamage, damageTargets, installDamage, resolveMessageDamage} from "./damage.mjs";
import {damageBreakdown} from "./damage-breakdown.mjs";
import {maneuverDamageModifiers, registerManeuvers} from "./maneuvers.mjs";
import {addWeaponFlags, ammoChoices, armedPoweredActions, bonusDamageFormula, canManageCharge, canUnloadMagazine, damageOptions, installEquipment, isAmmunitionSupply,
  isMagazineShotDrop, loadedAmmoInfo, loadedChargeInfo, reachFromFlags, reloadAmmo, servicePack, supplyFits, unloadAmmo, unloadMagazineShots, weaponMeleeReach, weaponRangeInput,
  withInventory} from "./equipment.mjs";
import {canManageAmmo, isAmmunitionDrop, promptAmmunitionDrop} from "./ammunition-manager.mjs";
import {manageEquipment, openReload, renderEquipment} from "./equipment-ui.mjs";
import {openChargeManager, openPack} from "./charge-manager.mjs";
import {openPoweredActionDescription, openSupplyView} from "./supply-view.mjs";
import {installIllumination, registerIllumination} from "./illumination.mjs";
import {installTurnActions, registerTurnActions} from "./turn-actions.mjs";
import {installIncapacitation, waitForIncapacitation} from "./incapacitation.mjs";
import {installAmmunitionInventory, registerAmmunition} from "./ammunition-sheet.mjs";
import {installMagazineInventory, promptMagazineShotDrop} from "./magazine-manager.mjs";
import {ammunitionNote, renderAmmunitionNote} from "./ammunition-notes.mjs";
import {registerAttachmentType} from "./attachment-sheet.mjs";
import {attachedItems, attachmentEnabled, attachmentFlags, chassisCarryMultiplier, installAttachmentPreparation, mountParent, requiresTwoHands} from "./attachments.mjs";
import {chassisConfig, chassisMod, chassisOperating} from "./chassis.mjs";
import {bindAttachmentPreload, canDropAttachment, canManageAttachments, openAttachments, promptInstallAttachment} from "./attachment-manager.mjs";
import {editAttachmentEffect, installAttachmentEffectGuards} from "./attachment-effects.mjs";
import {registerAttachmentEffectLinks} from "./attachment-effect-links.mjs";
import {registerWeaponSounds} from "./weapon-sfx.mjs";
import {installAutomaticDamage, registerAutomaticDamage} from "./automatic-damage.mjs";
import {installLegacyCombat} from "./legacy-combat.mjs";
import {armorDefenseFor, installArmorCharges, spendArmorForDamage, waitForHitArmor} from "./armor-charges.mjs";
import {canRecoverShaken, installStunCharge, runStunChargeMacro, stunAfterDamage} from "./stun-charge.mjs";
import {registerBreachingSledgeMigration} from "./breaching-sledge.mjs";
import {installSleepingShot, runSleepingShotMacro} from "./sleeping-shot.mjs";
import {installReactions, registerReactions} from "./reactions.mjs";
import {installPoweredOutcomes, poweredAfterDamage} from "./powered-outcomes.mjs";
import {gearToggleConfig, gearUses, installGearToggles} from "./gear-toggle.mjs";
import {aim, installAim} from "./aim.mjs";
import {aimActionId} from "./aim-library.mjs";
import {installSuppression, suppressionCosts, suppressiveFire, supportsSuppression} from "./suppressive-fire.mjs";
import {suppressionActionId} from "./suppression-library.mjs";
import {installEncounterSelection} from "./encounter-selection.mjs";
import {installBookGear} from "./book-gear.mjs";
import {registerCompendiumFolders} from "./compendium-folders.mjs";
import {installProneMovement, waitForStanding} from "./combat-positions.mjs";
import {installBystanders, registerBystanders} from "./bystanders.mjs";
import {endBerserk, installBerserk} from "./berserk.mjs";
import {installRecoilTracking} from "./recoil.mjs";
import {installShields, registerShields} from "./shields.mjs";

Hooks.once("init", () => {
  registerAdvancedTargeting();
  registerIllumination();
  registerWeaponSounds();
  registerAutomaticDamage();
  registerAmmunition();
  registerShields();
  registerAttachmentType();
  registerReactions();
  registerTurnActions();
  registerCompendiumFolders();
  registerBystanders();
});

Hooks.once("setup", () => {
  const nativeMacro = game.swade.rollItemMacro.bind(game.swade);
  Hooks.once("ready", () => installLegacyCombat(nativeMacro).catch(error => {
    console.error(`${MODULE_ID} | SWADE Tools compatibility`, error);
    ui.notifications.warn("Better Combat could not redirect SWADE Tools combat rolls.");
  }));
  registerManeuvers();
  installAmmunitionInventory();
  installShields();
  installMagazineInventory();
  installAttachmentPreparation();
  installAttachmentEffectGuards();
  registerAttachmentEffectLinks();
  installEquipment(openReload);
  installGearToggles();
  installIllumination();
  installAttacks(openReload);
  installRecoilTracking();
  installReactions();
  installAdvancedTargeting();
  installDamage();
  installArmorCharges();
  installPoweredOutcomes();
  installIncapacitation();
  installStunCharge();
  installSleepingShot();
  registerBreachingSledgeMigration();
  installTurnActions();
  installAim();
  installSuppression();
  installEncounterSelection();
  installProneMovement();
  installBystanders();
  installBerserk();
  installAutomaticDamage();
  installBookGear();
  Hooks.on("renderApplicationV2", renderEquipment);
  Hooks.on("renderChatMessageHTML", renderAttack);
  Hooks.on("renderChatMessageHTML", renderAmmunitionNote);
  Hooks.on("swadeBetterEffectsAutomaticFlags", (item, flags, options) => {
    flags.push(...attachmentFlags(item));
    addWeaponFlags(item, flags, options);
  });
  game.modules.get(MODULE_ID).api = Object.freeze({withAdvancedTargeting, reachDistance, isAttackWeapon, copyAttackSource, attackOutcome, attackRollShots, attackSource,
    rollAdjustment, rollAttackDamage, spendStationResources, maneuverDamageModifiers, damageProfiles, damageOptions, weaponDamageFormula, bonusDamageFormula, calculateDamage, damageTargets,
    resolveMessageDamage, damageBreakdown, ammunitionNote, canApplyDamage, applyWounds, canManageAmmo, isAmmunitionSupply,
    isAmmunitionDrop, promptAmmunitionDrop, isMagazineShotDrop, promptMagazineShotDrop, canUnloadMagazine, unloadMagazineShots,
    loadedAmmoInfo, ammoChoices, supplyFits, openReload, reloadAmmo, unloadAmmo, openPack, servicePack, mountParent, chassisCarryMultiplier, loadedChargeInfo, armedPoweredActions, canManageCharge, openChargeManager, openSupplyView, openPoweredActionDescription,
    manageEquipment, canManageAttachments, openAttachments, bindAttachmentPreload, canDropAttachment, promptInstallAttachment, requiresTwoHands,
    editAttachmentEffect, aim, suppressionCosts, suppressiveFire, supportsSuppression, reachFromFlags, weaponMeleeReach, weaponRangeInput,
    poweredEquipment: Object.freeze({chassisConfig, chassisMod, chassisOperating, attachedItems, attachmentEnabled, withInventory, combatActionTaken}),
    async libraryActions() {
      const pack = game.packs.get(MODULE_ID + ".actions");
      if (!pack?.visible) return [];
      return (await Promise.all([aimActionId, suppressionActionId].map(id => pack.getDocument(id)))).filter(Boolean);
    },
    async waitForDamageRecovery(actor) {
      await waitForIncapacitation(actor);
      await waitForStanding(actor);
    },
    endBerserk, runSleepingShotMacro,
    usableItemUses(item) {
      const config = gearToggleConfig(item);
      return config.enabled && config.usable ? gearUses(config) : null;
    },
    armorDefenseFor, spendArmorForDamage, waitForHitArmor, canRecoverShaken, runStunChargeMacro, stunAfterDamage, poweredAfterDamage});
});

import {MODULE_ID} from "./shared.mjs";

const setting = "organizedCompendiumFolders";
const bookFolderSetting = "organizedModernArmsBookFolders";
const modernArms = "swade-modern-arms";
const packages = [MODULE_ID, "swade-better-setting", "swade-better-mounts", "swade-better-vehicles",
  "swade-grid-inventory", "swade-hud", modernArms];

function* folderAssignments(packageId, destinations, parents = []) {
  for (const destination of destinations) {
    const path = [...parents, destination];
    for (const pack of destination.packs ?? []) yield [`${packageId}.${pack}`, path];
    yield* folderAssignments(packageId, destination.folders ?? [], path);
  }
}

async function ensureFolder(path) {
  let parent = null;
  for (const {name, sorting} of path) {
    const existing = game.folders.find(folder => folder.type === "Compendium" && folder.name === name
      && (folder.folder?.id ?? null) === parent);
    const folder = existing ?? await foundry.documents.Folder.create({type: "Compendium", name, sorting, folder: parent});
    parent = folder.id;
  }
  return parent;
}

async function migrateCompendiumFolders() {
  if (game.users.activeGM?.id !== game.user.id) return;
  const reorganizeRoot = !game.settings.get(MODULE_ID, setting);
  const reorganizeBooks = game.modules.get(modernArms)?.active && !game.settings.get(MODULE_ID, bookFolderSetting);
  if (!reorganizeRoot && !reorganizeBooks) return;
  // Foundry applies the manifest defaults, but preserves packs explicitly saved at the sidebar root.
  const configuration = foundry.utils.deepClone(game.settings.get("core", "compendiumConfiguration"));
  let changed = false;
  for (const id of packages) {
    const module = game.modules.get(id);
    const isBookModule = id === modernArms && reorganizeBooks;
    if (!module?.active || (!reorganizeRoot && !isBookModule)) continue;
    const previousRoot = isBookModule ? game.folders.find(folder => folder.type === "Compendium"
      && !folder.folder && folder.name === [...module.packFolders][0]?.name)?.id : undefined;
    for (const [pack, path] of folderAssignments(id, module.packFolders)) {
      if (!game.packs.has(pack)) continue;
      const folder = configuration[pack]?.folder;
      const inLegacyBookRoot = previousRoot && folder === previousRoot && path.length > 1;
      if (folder !== null && !inLegacyBookRoot) continue;
      configuration[pack].folder = await ensureFolder(path);
      changed = true;
    }
  }
  if (changed) await game.settings.set("core", "compendiumConfiguration", configuration);
  if (reorganizeRoot) await game.settings.set(MODULE_ID, setting, true);
  if (reorganizeBooks) await game.settings.set(MODULE_ID, bookFolderSetting, true);
}

export function registerCompendiumFolders() {
  game.settings.register(MODULE_ID, setting, {scope: "world", config: false, type: Boolean, default: false});
  game.settings.register(MODULE_ID, bookFolderSetting, {scope: "world", config: false, type: Boolean, default: false});
  Hooks.once("ready", () => migrateCompendiumFolders().catch(error => {
    console.error(`${MODULE_ID} | Compendium folder migration`, error);
  }));
}

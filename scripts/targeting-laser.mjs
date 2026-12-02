import {ATTACHMENT_TYPE, attachedItems, attachmentEnabled, attachmentFlag} from "./attachments.mjs";
import {gearIsOn, gearNeedsCharge, gearToggleConfig} from "./gear-toggle.mjs";
import {MODULE_ID} from "./shared.mjs";

const height = 18;
const visorColors = {green: "#70ff9a", blue: "#68baff"};
const channel = `module.${MODULE_ID}`;
let geometryVersion = 0;

export function laserColor(value) {
  return typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : "#ff3949";
}

function mountedLaser(host) {
  for (const attachment of attachedItems(host)) {
    if (attachment.type !== ATTACHMENT_TYPE) continue;
    const {toggleable, laser} = attachmentFlag(attachment);
    if (toggleable && laser?.enabled && attachmentEnabled(attachment)) return laser;
  }
}

export function activeLaser(actor, item) {
  const mounted = mountedLaser(item);
  if (mounted) return mounted;
  const carried = CONFIG.SWADE.CONST.EQUIP_STATE.CARRIED;
  let worn;
  for (const gear of actor.items) {
    if (gear.type === "gear" && gear.system.quantity > 0) {
      const {enabled, laser} = gearToggleConfig(gear);
      if (enabled && laser?.enabled && gearIsOn(gear) && !gearNeedsCharge(gear)) return laser;
    } else if (!worn && ["armor", "shield"].includes(gear.type) && gear.system.equipStatus > carried) {
      worn = mountedLaser(gear);
    }
  }
  return worn ?? null;
}

// Foundry represents gridded tokens with polygons, and gridless tokens with rectangles or ellipses.
export function laserIntersection(origin, end, shape) {
  if (shape.contains?.(origin.x, origin.y)) return 0;
  const dx = end.x - origin.x, dy = end.y - origin.y;
  if (shape.radius !== undefined || (globalThis.PIXI?.Ellipse && shape instanceof PIXI.Ellipse)) {
    const rx = shape.radius ?? shape.width, ry = shape.radius ?? shape.height;
    if (!(rx > 0 && ry > 0)) return Infinity;
    const x = (origin.x - shape.x) / rx, y = (origin.y - shape.y) / ry;
    const u = dx / rx, v = dy / ry;
    const a = u * u + v * v, b = x * u + y * v;
    const discriminant = b * b - a * (x * x + y * y - 1);
    if (!a || discriminant < 0) return Infinity;
    const t = (-b - Math.sqrt(discriminant)) / a;
    return t >= 0 && t <= 1 ? t : Infinity;
  }
  const {x, y, width, height} = shape;
  const points = shape.points ?? [x, y, x + width, y, x + width, y + height, x, y + height];
  let first = Infinity;
  for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
    const ex = points[i] - points[j], ey = points[i + 1] - points[j + 1];
    const px = points[j] - origin.x, py = points[j + 1] - origin.y;
    const cross = dx * ey - dy * ex;
    if (!cross) continue;
    const t = (px * ey - py * ex) / cross;
    const alongEdge = (px * dy - py * dx) / cross;
    if (t >= 0 && t <= 1 && alongEdge >= 0 && alongEdge <= 1) first = Math.min(first, t);
  }
  return first;
}

export function wallIntersection(origin, end, [x, y, x2, y2]) {
  const dx = end.x - origin.x, dy = end.y - origin.y, wx = x2 - x, wy = y2 - y;
  const denominator = dx * wy - dy * wx;
  if (!denominator) return Infinity;
  const ox = x - origin.x, oy = y - origin.y;
  const t = (ox * wy - oy * wx) / denominator, edge = (ox * dy - oy * dx) / denominator;
  return t > 0 && t <= 1 && edge >= 0 && edge <= 1 ? t : Infinity;
}

function laserEnd(source, origin, end) {
  const dx = end.x - origin.x, dy = end.y - origin.y;
  const bounds = new PIXI.Rectangle(Math.min(origin.x, end.x), Math.min(origin.y, end.y), Math.max(1, Math.abs(dx)), Math.max(1, Math.abs(dy)));
  const tokens = canvas.tokens.quadtree?.getObjects(bounds) ?? canvas.tokens.placeables;
  let first = Infinity;
  for (const token of tokens) {
    if (token === source || token.destroyed || !token.visible || !token.renderable || !token.actor
      || token.document.hidden && !game.user.isGM || !token.shape) continue;
    const {x, y} = token;
    first = Math.min(first, laserIntersection({x: origin.x - x, y: origin.y - y}, {x: end.x - x, y: end.y - y}, token.shape));
  }
  const walls = canvas.walls?.quadtree?.getObjects(bounds) ?? canvas.walls?.placeables ?? [];
  const length = Math.hypot(dx, dy);
  for (const wall of walls) {
    if (wall.destroyed || wall.isOpen || !wall.edge?.sight) continue;
    const t = wallIntersection(origin, end, wall.coords);
    if (t >= first) continue;
    const visible = !canvas.visibility.tokenVision || [-1, 1].some(side => {
      const sample = t + side / length;
      return canvas.visibility.testVisibility({x: origin.x + dx * sample, y: origin.y + dy * sample, elevation: source.document.elevation}, {tolerance: 0});
    });
    if (visible) first = t;
  }
  return {point: first < Infinity ? {x: origin.x + dx * first, y: origin.y + dy * first} : end, hit: first < Infinity};
}

export function createLaserCollision(source) {
  let previous;
  return (origin, cursor) => {
    if (previous?.version !== geometryVersion || previous.x !== origin.x || previous.y !== origin.y
      || previous.endX !== cursor.x || previous.endY !== cursor.y) {
      previous = {version: geometryVersion, x: origin.x, y: origin.y, endX: cursor.x, endY: cursor.y,
        result: laserEnd(source, origin, cursor)};
    }
    return previous.result;
  };
}

function paintBeam(ctx, length, color, enhanced, hit, time) {
  const center = height / 2;
  const ripple = (x, seed = 0) => 0.5 + 0.25 * Math.sin(x * 0.075 - time * 1.4 + seed)
    + 0.25 * Math.sin(x * 0.032 + time * 1.1 - seed);
  const haze = ctx.createLinearGradient(0, 0, Math.max(1, length), 0);
  for (let i = 0; i <= 12; i++) {
    const fade = i === 0 ? 0.3 : 1;
    const alpha = fade * (0.11 + 0.08 * ripple(length * i / 12));
    haze.addColorStop(i / 12, color + Math.round(alpha * 255).toString(16).padStart(2, "0"));
  }
  ctx.fillStyle = haze;
  ctx.shadowColor = color;
  ctx.shadowBlur = enhanced ? 8 : 4;
  ctx.fillRect(0, center - (enhanced ? 1.7 : 1), length, enhanced ? 3.4 : 2);
  ctx.shadowBlur = 0;
  ctx.fillStyle = color;
  ctx.globalAlpha = enhanced ? 0.78 : 0.46;
  ctx.fillRect(0, center - 0.53, length, 1.06);
  ctx.fillStyle = "#fff";
  ctx.globalAlpha = enhanced ? 0.6 : 0.32;
  ctx.fillRect(0, center - 0.24, length, 0.48);
  ctx.fillStyle = color;
  for (let x = 10; x < length - 2; x += 19 + 14 * ripple(x, 2)) {
    ctx.globalAlpha = 0.07 + 0.25 * ripple(x, 4);
    ctx.beginPath();
    ctx.arc(x, center + 1.4 * Math.sin(x + time * 0.9), 0.35 + 0.35 * ripple(x, 7), 0, Math.PI * 2);
    ctx.fill();
  }
  if (hit) {
    ctx.globalAlpha = enhanced ? 0.95 : 0.76;
    ctx.shadowBlur = enhanced ? 8 : 4;
    ctx.beginPath();
    ctx.arc(length - 0.6, center, enhanced ? 2 : 1.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#fff";
    ctx.fillRect(length - 1.15, center - 0.35, 0.7, 0.7);
  }
  ctx.globalAlpha = 1;
}

function laserDisplay(source, board, getState, remoteUser) {
  const overlay = document.createElement("canvas");
  overlay.className = "better-combat-targeting-laser";
  if (remoteUser) overlay.dataset.remoteLaser = remoteUser;
  overlay.setAttribute("aria-hidden", "true");
  overlay.hidden = true;
  const ctx = overlay.getContext("2d");
  if (!ctx) return null;
  board.after(overlay);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const collision = createLaserCollision(source);
  let frame, lastFrame = -Infinity;
  let staticBeam;

  function animate(now) {
    frame = requestAnimationFrame(animate);
    if (now - lastFrame < 1000 / 30) return;
    lastFrame = now;
    const state = getState(now);
    if (!state || source.destroyed || remoteUser && (!source.visible || source.document.hidden || !source.renderable)) {
      overlay.hidden = true;
      return;
    }
    const {point: cursor, color} = state;
    const origin = source.center;
    const {point, hit} = collision(origin, cursor);
    const start = canvas.clientCoordinatesFromCanvas(origin), end = canvas.clientCoordinatesFromCanvas(point);
    const dx = end.x - start.x, dy = end.y - start.y;
    const bounds = board.getBoundingClientRect();
    const viewport = new PIXI.Rectangle(bounds.x, bounds.y, bounds.width, bounds.height);
    const entry = laserIntersection(start, end, viewport), exit = 1 - laserIntersection(end, start, viewport);
    const length = Math.hypot(dx, dy) * (exit - entry);
    if (!(length >= 1)) { overlay.hidden = true; return; }
    const width = Math.ceil(length) + 1;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const pixels = Math.ceil(width * ratio);
    const tint = game.modules.get("swade-better-effects")?.api?.activeVisorTint?.();
    const enhanced = Object.hasOwn(visorColors, tint);
    const beamColor = enhanced ? visorColors[tint] : color;
    const impact = hit && exit === 1;
    const resize = overlay.width !== pixels || overlay.height !== Math.ceil(height * ratio);
    if (resize) {
      overlay.width = pixels;
      overlay.height = Math.ceil(height * ratio);
      overlay.style.width = width + "px";
    }
    overlay.style.transform = `translate(${start.x + dx * entry}px, ${start.y + dy * entry - height / 2}px) rotate(${Math.atan2(dy, dx)}rad)`;
    overlay.hidden = false;
    const signature = reducedMotion.matches ? `${length}:${beamColor}:${enhanced}:${impact}:${ratio}` : undefined;
    if (signature && signature === staticBeam && !resize) return;
    staticBeam = signature;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    paintBeam(ctx, length, beamColor, enhanced, impact, signature ? 0 : now / 1000);
  }

  return {
    show() { if (frame === undefined) frame = requestAnimationFrame(animate); },
    hide() {
      cancelAnimationFrame(frame);
      frame = undefined;
      overlay.hidden = true;
    },
    destroy() { cancelAnimationFrame(frame); overlay.remove(); }
  };
}

export function createTargetingLaser(source, item, board) {
  const address = {kind: "targetingLaser", sceneId: source.document.parent.id, tokenId: source.id, userId: game.user.id};
  let active = activeLaser(source.actor, item);
  let pointer, lastSent, sentAt = -Infinity;
  function stopSharing() {
    if (!lastSent) return;
    game.socket?.emit(channel, address);
    lastSent = null;
    sentAt = -Infinity;
  }
  const display = laserDisplay(source, board, now => {
    const point = canvas.canvasCoordinatesFromClient(pointer);
    const state = {point, color: laserColor(active.color)};
    if (source.document.hidden || source.destroyed) stopSharing();
    else if (now - sentAt >= 1500 || now - sentAt >= 70 && (state.color !== lastSent?.color
      || point.x !== lastSent?.point.x || point.y !== lastSent?.point.y)) {
      game.socket?.emit(channel, {...address, ...state});
      lastSent = state;
      sentAt = now;
    }
    return state;
  });
  if (!display) return null;

  function sync() {
    if (active && pointer) display.show();
    else { stopSharing(); display.hide(); }
  }
  return {
    point(event) { pointer = event && {x: event.clientX, y: event.clientY}; sync(); },
    refresh() { active = source.actor && activeLaser(source.actor, item); sync(); },
    destroy() { stopSharing(); display.destroy(); }
  };
}

export function installTargetingLaserSync() {
  const invalidate = () => { geometryVersion++; };
  for (const hook of ["sightRefresh", "drawToken", "deleteToken", "drawWall", "refreshWall", "deleteWall", "canvasReady"]) Hooks.on(hook, invalidate);
  Hooks.on("refreshToken", (_token, flags) => {
    if (flags.refreshPosition || flags.refreshShape || flags.refreshVisibility || flags.refreshElevation) invalidate();
  });
  const remote = new Map();
  function clear(userId) {
    const current = remote.get(userId);
    if (!current) return;
    clearTimeout(current.timeout);
    current.display.destroy();
    remote.delete(userId);
  }

  Hooks.once("ready", () => game.socket?.on(channel, message => {
    if (message?.kind !== "targetingLaser" || message.userId === game.user.id || !canvas.ready || message.sceneId !== canvas.scene.id) return;
    const {userId, tokenId, point} = message;
    const previous = remote.get(userId);
    if (!point) {
      if (previous?.tokenId === tokenId) clear(userId);
      return;
    }
    const source = canvas.tokens.get(tokenId);
    const user = game.users.get(userId);
    if (!user?.active || source?.document.hidden || !source?.actor?.testUserPermission(user, "OWNER")
      || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    let current = previous;
    if (current?.tokenId !== tokenId) {
      clear(userId);
      current = {tokenId};
      current.display = laserDisplay(source, canvas.app.view, () => current.state, userId);
      if (!current.display) return;
      remote.set(userId, current);
    }
    current.state = {point, color: laserColor(message.color)};
    current.display.show();
    clearTimeout(current.timeout);
    current.timeout = setTimeout(() => clear(userId), 4500);
  }));
  Hooks.on("canvasTearDown", () => { for (const userId of remote.keys()) clear(userId); });
  Hooks.on("deleteToken", token => {
    if (token.parent !== canvas.scene) return;
    for (const [userId, sight] of remote) if (sight.tokenId === token.id) clear(userId);
  });
}

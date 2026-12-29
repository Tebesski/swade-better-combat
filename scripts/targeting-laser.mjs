import {ATTACHMENT_TYPE, attachedItems, attachmentEnabled, attachmentFlag} from "./attachments.mjs";
import {gearIsOn, gearNeedsCharge, gearToggleConfig} from "./gear-toggle.mjs";
import {MODULE_ID} from "./shared.mjs";

const height = 18;
const visorColors = {green: "#70ff9a", blue: "#68baff"};
const channel = `module.${MODULE_ID}`;
const boardViewports = new WeakMap();
const visibleBeams = new Set();
const frameInterval = 1000 / 30;
let geometryVersion = 0;

function redrawBeams() {
  for (const request of visibleBeams) request();
}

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
  if (item?.type === "weapon" && gearIsOn(item) && !gearNeedsCharge(item)) {
    const {enabled, laser} = gearToggleConfig(item);
    if (enabled && laser?.enabled) return laser;
  }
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
  const intersections = [];
  for (const wall of walls) {
    if (wall.destroyed || wall.isOpen || !wall.edge?.sight) continue;
    const t = wallIntersection(origin, end, wall.coords);
    if (t >= first) continue;
    if (canvas.visibility.tokenVision) intersections.push(t);
    else first = t;
  }
  intersections.sort((a, b) => a - b);
  for (const t of intersections) {
    const visible = [-1, 1].some(side => {
      const sample = t + side / length;
      return canvas.visibility.testVisibility({x: origin.x + dx * sample, y: origin.y + dy * sample, elevation: source.document.elevation}, {tolerance: 0});
    });
    if (visible) { first = t; break; }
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

function beamGlow(ctx, color, enhanced) {
  const center = height / 2;
  const radius = enhanced ? 8 : 5;
  const glow = ctx.createLinearGradient(0, center - radius, 0, center + radius);
  glow.addColorStop(0, color + "00");
  glow.addColorStop(0.35, color + (enhanced ? "23" : "16"));
  glow.addColorStop(0.5, color + (enhanced ? "55" : "30"));
  glow.addColorStop(0.65, color + (enhanced ? "23" : "16"));
  glow.addColorStop(1, color + "00");
  return glow;
}

function paintBeam(ctx, length, color, enhanced, hit, glow) {
  const center = height / 2;
  const halfWidth = enhanced ? 3.1 : 2.4;
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, length, height);
  ctx.fillStyle = color;
  ctx.globalAlpha = enhanced ? 0.3 : 0.22;
  ctx.fillRect(0, center - halfWidth, length, halfWidth * 2);
  ctx.globalAlpha = enhanced ? 0.8 : 0.68;
  ctx.fillRect(0, center - 1, length, 2);
  ctx.fillStyle = "#fff";
  ctx.globalAlpha = enhanced ? 0.6 : 0.45;
  ctx.fillRect(0, center - 0.45, length, 0.9);

  if (hit) {
    ctx.globalAlpha = enhanced ? 0.95 : 0.76;
    const x = length - 0.6, radius = enhanced ? 7 : 4;
    const impact = ctx.createRadialGradient(x, center, 0, x, center, radius);
    impact.addColorStop(0, color);
    impact.addColorStop(0.25, color + "a0");
    impact.addColorStop(1, color + "00");
    ctx.fillStyle = impact;
    ctx.fillRect(x - radius, center - radius, radius * 2, radius * 2);
    ctx.fillStyle = "#fff";
    ctx.fillRect(length - 1.15, center - 0.35, 0.7, 0.7);
  }
  ctx.globalAlpha = 1;
}

function laserViewport(board, now) {
  const previous = boardViewports.get(board);
  if (previous?.time === now) return previous;
  // All beams share a single layout read. Keep the viewport identity until its projection changes.
  const {x, y, width, height} = board.getBoundingClientRect();
  const {a, b, c, d, tx, ty} = canvas.stage.worldTransform;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const rect = previous?.rect;
  if (rect?.x === x && rect.y === y && rect.width === width && rect.height === height
    && previous.a === a && previous.b === b && previous.c === c && previous.d === d
    && previous.tx === tx && previous.ty === ty && previous.ratio === ratio) {
    previous.time = now;
    return previous;
  }
  const viewport = {time: now, rect: new PIXI.Rectangle(x, y, width, height), a, b, c, d, tx, ty, ratio};
  boardViewports.set(board, viewport);
  return viewport;
}

function beamLayout(origin, collision, viewport) {
  const start = canvas.clientCoordinatesFromCanvas(origin), end = canvas.clientCoordinatesFromCanvas(collision.point);
  const dx = end.x - start.x, dy = end.y - start.y;
  const entry = laserIntersection(start, end, viewport.rect), exit = 1 - laserIntersection(end, start, viewport.rect);
  const length = Math.hypot(dx, dy) * (exit - entry);
  if (!(length >= 1)) return null;
  const transform = `translate(${start.x + dx * entry}px, ${start.y + dy * entry - height / 2}px) rotate(${Math.atan2(dy, dx)}rad)`;
  return {length, width: Math.ceil(length) + 1, impact: collision.hit && exit === 1, transform};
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
  const collision = createLaserCollision(source);
  let frame, deferred, lastFrame = -Infinity;
  let previousViewport, previousCollision, layout, paintedBeam, glow;

  function request() {
    if (frame === undefined && deferred === undefined) frame = requestAnimationFrame(update);
  }

  function update(now) {
    frame = undefined;
    const remaining = frameInterval - (now - lastFrame);
    if (remaining > 0) {
      deferred = setTimeout(() => { deferred = undefined; request(); }, remaining);
      return;
    }
    lastFrame = now;
    if (remoteUser && (source.destroyed || !source.visible || source.document.hidden || !source.renderable)) {
      if (!overlay.hidden) overlay.hidden = true;
      return;
    }
    const viewport = laserViewport(board, now);
    const state = getState(now, viewport);
    if (!state) { if (!overlay.hidden) overlay.hidden = true; return; }
    const origin = source.center;
    const intersection = collision(origin, state.point);
    let resized = false;
    if (viewport !== previousViewport || intersection !== previousCollision) {
      const next = beamLayout(origin, intersection, viewport);
      if (next) {
        const pixels = Math.ceil(next.width * viewport.ratio), rows = Math.ceil(height * viewport.ratio);
        resized = overlay.width !== pixels || overlay.height !== rows;
        if (resized) { overlay.width = pixels; overlay.height = rows; }
        if (next.width !== layout?.width) overlay.style.width = next.width + "px";
        if (next.transform !== layout?.transform) overlay.style.transform = next.transform;
      }
      layout = next;
      previousViewport = viewport;
      previousCollision = intersection;
    }
    if (!layout) { if (!overlay.hidden) overlay.hidden = true; return; }
    if (overlay.hidden) overlay.hidden = false;
    const {length, width, impact} = layout;
    const {ratio} = viewport;
    const tint = game.modules.get("swade-better-effects")?.api?.activeVisorTint?.();
    const enhanced = Object.hasOwn(visorColors, tint);
    const beamColor = enhanced ? visorColors[tint] : state.color;
    if (!resized && paintedBeam?.length === length && paintedBeam.color === beamColor
      && paintedBeam.enhanced === enhanced && paintedBeam.impact === impact && paintedBeam.ratio === ratio) return;
    paintedBeam = {length, color: beamColor, enhanced, impact, ratio};
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (glow?.color !== beamColor || glow.enhanced !== enhanced || glow.ratio !== ratio)
      glow = {color: beamColor, enhanced, ratio, gradient: beamGlow(ctx, beamColor, enhanced)};
    ctx.clearRect(0, 0, width, height);
    paintBeam(ctx, length, beamColor, enhanced, impact, glow.gradient);
  }

  function hide() {
    visibleBeams.delete(request);
    cancelAnimationFrame(frame);
    clearTimeout(deferred);
    frame = deferred = undefined;
    lastFrame = -Infinity;
    overlay.hidden = true;
  }
  return {
    show() { visibleBeams.add(request); request(); },
    hide,
    destroy() { hide(); overlay.remove(); }
  };
}

export function createTargetingLaser(source, item, board) {
  const address = {kind: "targetingLaser", sceneId: source.document.parent.id, tokenId: source.id, userId: game.user.id};
  let active = activeLaser(source.actor, item);
  let pointer, lastSent, sentAt = -Infinity, sendTimer, sendDue = Infinity;
  let previousPointer, previousViewport, previousColor, state;
  let display;
  function stopSharing() {
    clearTimeout(sendTimer);
    sendTimer = undefined;
    sendDue = Infinity;
    if (!lastSent) return;
    game.socket?.emit(channel, address);
    lastSent = null;
    sentAt = -Infinity;
  }
  function share(now) {
    if (!game.socket || !state || source.destroyed || source.document.hidden) return stopSharing();
    const changed = state.color !== lastSent?.color || state.point.x !== lastSent?.point.x || state.point.y !== lastSent?.point.y;
    let due = sentAt + (changed ? 70 : 1500);
    if (due <= now) {
      game.socket.emit(channel, {...address, ...state});
      lastSent = state;
      sentAt = now;
      due = now + 1500;
    }
    if (sendTimer !== undefined && sendDue === due) return;
    clearTimeout(sendTimer);
    sendDue = due;
    sendTimer = setTimeout(() => {
      sendTimer = undefined;
      share(performance.now());
    }, due - now);
  }
  function getState(now, viewport) {
    if (source.destroyed) { stopSharing(); return null; }
    if (pointer !== previousPointer || viewport !== previousViewport || active.color !== previousColor) {
      const point = pointer === previousPointer && viewport === previousViewport
        ? state.point : canvas.canvasCoordinatesFromClient(pointer);
      state = {point, color: laserColor(active.color)};
      previousPointer = pointer;
      previousViewport = viewport;
      previousColor = active.color;
    }
    share(now);
    return state;
  }

  function sync() {
    if (active && pointer) {
      if (display === undefined) display = laserDisplay(source, board, getState);
      display?.show();
    } else {
      stopSharing();
      display?.hide();
    }
  }
  return {
    point(event) {
      if (!event && !pointer || event && event.clientX === pointer?.x && event.clientY === pointer?.y) return;
      pointer = event ? {x: event.clientX, y: event.clientY} : null;
      sync();
    },
    refresh() { active = source.actor && activeLaser(source.actor, item); sync(); },
    destroy() { stopSharing(); display?.destroy(); }
  };
}

export function installTargetingLaserSync() {
  const invalidate = () => { geometryVersion++; redrawBeams(); };
  for (const hook of ["sightRefresh", "drawToken", "deleteToken", "drawWall", "refreshWall", "deleteWall", "canvasReady"]) Hooks.on(hook, invalidate);
  Hooks.on("refreshToken", (_token, flags) => {
    if (flags.refreshPosition || flags.refreshShape || flags.refreshVisibility || flags.refreshElevation) invalidate();
  });
  for (const hook of ["canvasPan", "initializeVisionMode", "swadeBetterEffectsSensePreview"]) Hooks.on(hook, redrawBeams);
  Hooks.on("updateToken", (_token, changes) => { if (changes.flags) redrawBeams(); });
  globalThis.window?.addEventListener?.("resize", redrawBeams);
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
    const color = laserColor(message.color);
    if (current.state?.point.x !== point.x || current.state.point.y !== point.y || current.state.color !== color) {
      current.state = {point, color};
      current.display.show();
    }
    clearTimeout(current.timeout);
    current.timeout = setTimeout(() => clear(userId), 4500);
  }));
  Hooks.on("canvasTearDown", () => { for (const userId of remote.keys()) clear(userId); });
  Hooks.on("deleteToken", token => {
    if (token.parent !== canvas.scene) return;
    for (const [userId, sight] of remote) if (sight.tokenId === token.id) clear(userId);
  });
}

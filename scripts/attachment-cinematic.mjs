import {AmbientLight, Box3, DirectionalLight, GLTFLoader, Group, LoadingManager, OrbitControls, PerspectiveCamera,
  Raycaster, Scene, Vector2, Vector3, WebGLRenderer} from "./vendor/three-cinematic.mjs";
import {loadModelBytes} from "./cinematic-model-assets.mjs";

const fieldOfView = 36;
const keepBetween = (value, lower, upper) => Math.max(lower, Math.min(upper, value));

function disposeModel(model) {
  const resources = new Set();
  model.traverse(object => {
    if (!object.isMesh) return;
    resources.add(object.geometry);
    for (const material of [object.material].flat()) {
      resources.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) {
    if (resource.isTexture && resource.image instanceof ImageBitmap) resource.image.close();
    resource.dispose();
  }
}

export class CinematicAttachments {
  constructor(stage, {url, preset, anchors, autoPins, alignWeapon, cameraView, save}) {
    this.stage = stage;
    this.url = url;
    this.preset = preset;
    this.autoPins = autoPins;
    this.alignWeapon = alignWeapon;
    this.anchors = structuredClone(anchors);
    this.cameraView = cameraView;
    this.save = save;
    this.canvas = stage.querySelector("[data-cinematic-canvas]");
    this.overlay = stage.querySelector("[data-cinematic-overlay]");
    this.status = stage.querySelector("[role=status]");
    this.abort = new AbortController();
    this.ray = new Raycaster();
    this.cursor = new Vector2();
    this.pinPoint = new Vector3();
    this.pinDirection = new Vector3();
    this.pinScreen = new Vector3();
    this.modelDirty = true;
  }

  get disposed() { return this.abort.signal.aborted; }

  get view() {
    if (this.model) return {position: this.camera.position.toArray(), target: this.controls.target.toArray()};
  }

  async load() {
    this.renderer = new WebGLRenderer({alpha: true, antialias: true});
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    const surface = this.renderer.domElement;
    this.canvas.append(surface);
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(fieldOfView, 1, 0.025, 12);
    this.camera.position.fromArray(this.cameraView?.position ?? [0.08, 0.24, 1.53]);
    this.controls = new OrbitControls(this.camera, surface);
    this.controls.target.fromArray(this.cameraView?.target ?? [0, 0, 0]);
    this.controls.minDistance = 0.48;
    this.controls.maxDistance = 3.2;
    this.controls.enablePan = false;
    this.controls.update();

    const key = new DirectionalLight(0xffeed8, 2.6);
    key.position.set(-0.5, 1.5, 2.5);
    const rim = new DirectionalLight(0x9dbfff, 1.9);
    rim.position.set(1.1, 0.4, -1.5);
    this.scene.add(new AmbientLight(0xd8e6ff, 1.25), key, rim);

    const manager = new LoadingManager();
    manager.setURLModifier(path => {
      const url = new URL(path, this.url);
      if (url.origin !== location.origin && !["blob:", "data:"].includes(url.protocol))
        throw new Error("The model references assets outside this Foundry server.");
      return url.href;
    });
    const data = await loadModelBytes(this.url, {signal: this.abort.signal});
    if (this.disposed) return;
    const {scene: model} = await new GLTFLoader(manager).parseAsync(data, new URL(".", this.url).href);
    if (this.disposed) return disposeModel(model);

    const rotation = new Group();
    rotation.add(model);
    if (this.preset || this.alignWeapon) {
      const size = new Box3().setFromObject(model).getSize(new Vector3());
      if (size.z > size.x) rotation.rotation.y = Math.PI / 2;
    }
    const box = new Box3().setFromObject(rotation);
    const {x, y, z} = box.getSize(new Vector3());
    const longest = Math.max(x, y, z);
    if (!Number.isFinite(longest) || longest <= 0) {
      disposeModel(model);
      throw new Error("The model has no visible geometry.");
    }
    const group = new Group();
    rotation.position.copy(box.getCenter(new Vector3())).negate();
    group.add(rotation);
    group.scale.setScalar(1 / longest);
    this.scene.add(group);
    this.model = group;

    this.markers = new Map();
    this.setSlots();
    this.observe = new ResizeObserver(() => this.resize());
    this.observe.observe(this.canvas);
    this.controls.addEventListener("change", () => this.draw(true));
    if (this.save) this.bindSurface(surface);
    this.resize();
    this.status.textContent = "";
    this.stage.classList.add("is-model-ready");
  }

  clearSlots() {
    this.select(null);
    this.overlay.replaceChildren();
    this.markers.clear();
  }

  setSlots() {
    this.rows = [...this.stage.closest("section").querySelectorAll("[data-slot-type]")];
    if (this.autoPins && !this.anchors.length) this.seedPins();
    const focus = this.stage.ownerDocument.activeElement;
    this.rows.forEach(row => this.setupSlot(row));
    if (this.overlay.contains(focus)) focus.focus({preventScroll: true});
    this.draw();
  }

  seedPins() {
    this.model.updateMatrixWorld(true);
    const start = new Vector3(), forward = new Vector3(0, 0, -1);
    const layout = {scope: [0, .12, .22, .15], muzzle: [.4, .1, .8, .8], stock: [-.35, .07, .18, .75],
      magazine: [0, -.15, .53, .82], plating: [.12, .05, .8, .28], lining: [-.1, .07, .22, .28],
      accessory: [.15, .18, .8, .15], "power-armour-mod": [.13, .14, .78, .24], rim: [.16, 0, .8, .8]};
    const types = new Set();
    for (const row of this.rows) {
      const {slotType: type, slotIndex: index} = row.dataset;
      const position = layout[type];
      if (!position || types.has(type) || this.anchors.length === 2) continue;
      const [x, y, lx, ly] = position;
      let point;
      for (const [dx, dy] of [[0, 0], [0, -.08], [-.08, 0], [0, .08], [-x / 2, -y / 2], [-x, -y]]) {
        this.ray.set(start.set(x + dx, y + dy, 2), forward);
        const [hit] = this.ray.intersectObject(this.model, true);
        if (!hit) continue;
        point = hit.point.toArray();
        break;
      }
      point ??= this.nearestModelPoint(x, y);
      if (!point) continue;
      this.anchors.push({type, index: Number(index), point, label: [lx, ly]});
      types.add(type);
    }
  }

  nearestModelPoint(x, y) {
    const point = new Vector3();
    let score = Infinity, best;
    this.model.traverse(mesh => {
      const vertices = mesh.isMesh && mesh.geometry.getAttribute("position");
      if (!vertices) return;
      for (let i = 0; i < vertices.count; i++) {
        point.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld);
        const distance = (point.x - x) ** 2 + (point.y - y) ** 2 - point.z * .001;
        if (distance >= score) continue;
        score = distance;
        best = point.toArray();
      }
    });
    return best;
  }

  setEditing(editing) {
    this.stage.closest("section").classList.toggle("is-pinning", !!editing);
    this.editing = !!editing;
    this.select(null);
  }

  select(row) {
    this.selected?.querySelector(".better-combat-cinematic-pin")?.setAttribute("aria-pressed", "false");
    this.selected = row;
    row?.querySelector(".better-combat-cinematic-pin")?.setAttribute("aria-pressed", "true");
    this.stage.classList.toggle("is-placing-pin", !!row);
  }

  setupSlot(row) {
    const anchor = this.anchorFor(row);
    if (anchor) this.addMarker(row, anchor);
    if (!this.save) return;

    const header = row.querySelector(".better-combat-attachment-label");
    const pin = row.ownerDocument.createElement("a");
    pin.className = "better-combat-cinematic-pin";
    pin.tabIndex = 0;
    pin.setAttribute("role", "button");
    pin.innerHTML = '<i class="fa-solid fa-thumbtack" aria-hidden="true"></i>';
    pin.setAttribute("aria-label", `Place pin for ${header.textContent}`);
    pin.setAttribute("aria-pressed", "false");
    pin.addEventListener("click", event => {
      event.preventDefault();
      this.select(this.selected === row ? null : row);
    });
    header.append(pin);
    this.bindLabelDrag(row, header);
  }

  matches(row, anchor) {
    return row.dataset.slotType === anchor.type && Number(row.dataset.slotIndex) === anchor.index;
  }

  anchorFor(row) {
    return this.anchors.find(anchor => anchor?.point?.length === 3 && anchor?.label?.length === 2
      && [...anchor.point, ...anchor.label].every(Number.isFinite) && this.matches(row, anchor));
  }

  syncAnchors(anchors) {
    this.anchors = structuredClone(anchors);
    if (!this.markers) return;
    for (const row of this.rows) {
      const anchor = this.anchorFor(row);
      const marker = this.markers.get(row);
      if (anchor && marker) marker.anchor = anchor;
      else if (anchor) this.addMarker(row, anchor);
      else if (marker) {
        marker.home.replaceWith(row);
        marker.dot.remove();
        marker.line.remove();
        row.style.removeProperty("transform");
        this.markers.delete(row);
      }
    }
    this.draw();
  }

  addMarker(row, anchor) {
    const dot = document.createElement("i");
    const line = document.createElement("i");
    const home = document.createComment("attachment slot");
    row.before(home);
    dot.className = "better-combat-cinematic-dot";
    line.className = "better-combat-cinematic-line";
    this.overlay.append(line, dot, row);
    this.markers.set(row, {line, dot, anchor, home});
  }

  bindSurface(surface) {
    const options = {signal: this.abort.signal};
    this.stage.closest("section").addEventListener("contextmenu", event => {
      if (!this.selected) return;
      event.preventDefault();
      event.stopPropagation();
      this.press = null;
      this.select(null);
    }, {...options, capture: true});
    surface.addEventListener("pointerdown", event => {
      if (event.button === 0) this.press = [event.clientX, event.clientY];
    }, options);
    surface.addEventListener("pointerup", event => {
      const press = this.press;
      this.press = null;
      if (!this.selected || !press || Math.hypot(press[0] - event.clientX, press[1] - event.clientY) > 5) return;
      const rect = surface.getBoundingClientRect();
      this.cursor.set(2 * (event.clientX - rect.left) / rect.width - 1, 1 - 2 * (event.clientY - rect.top) / rect.height);
      this.ray.setFromCamera(this.cursor, this.camera);
      const [hit] = this.ray.intersectObject(this.model, true);
      if (!hit) return;
      const {selected: row} = this;
      const point = hit.point.toArray();
      const marker = this.markers.get(row);
      if (marker) marker.anchor.point = point;
      else {
        const label = [this.cursor.x < 0 ? 0.22 : 0.78, this.cursor.y > 0 ? 0.18 : 0.78];
        const anchor = {type: row.dataset.slotType, index: Number(row.dataset.slotIndex), point, label};
        this.anchors.push(anchor);
        this.addMarker(row, anchor);
      }
      this.select(null);
      this.draw();
      void this.savePins();
    }, options);
  }

  bindLabelDrag(row, header) {
    let drag;
    header.addEventListener("pointerdown", event => {
      const marker = this.markers.get(row);
      if (!this.editing || !marker || event.button !== 0 || event.target.closest("a, button")) return;
      drag = {pointer: event.pointerId, start: [...marker.anchor.label], x: event.clientX, y: event.clientY};
      header.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    header.addEventListener("pointermove", event => {
      if (drag?.pointer !== event.pointerId) return;
      const marker = this.markers.get(row);
      if (!marker) { drag = null; return; }
      const {clientWidth: w, clientHeight: h} = this.overlay;
      const insetX = (row.offsetWidth / 2 + 8) / w, insetY = (row.offsetHeight / 2 + 8) / h;
      marker.anchor.label = [keepBetween(drag.start[0] + (event.clientX - drag.x) / w, insetX, 1 - insetX),
        keepBetween(drag.start[1] + (event.clientY - drag.y) / h, insetY, 1 - insetY)];
      this.draw();
    });
    header.addEventListener("lostpointercapture", event => {
      if (drag?.pointer !== event.pointerId) return;
      const label = this.markers.get(row)?.anchor.label;
      const moved = label?.some((value, index) => value !== drag.start[index]);
      drag = null;
      if (moved) void this.savePins();
    });
  }

  async savePins() {
    const snapshot = structuredClone(this.anchors);
    const pending = (this.pinWrite ?? Promise.resolve()).then(() => this.save(snapshot));
    this.pinWrite = pending.catch(() => {});
    try {
      if (!await pending) throw new Error("Could not save the attachment pins.");
    } catch (error) {
      ui.notifications.error(error.message);
    }
  }

  resize() {
    if (this.disposed) return;
    const {clientWidth: w, clientHeight: h} = this.canvas;
    if (!w || !h || this.viewportWidth === w && this.viewportHeight === h) return;
    this.viewportWidth = w;
    this.viewportHeight = h;
    this.camera.aspect = w / h;
    const aspect = Math.min(1, this.camera.aspect / 1.12);
    this.camera.fov = Math.atan(Math.tan(fieldOfView * Math.PI / 360) / aspect) * 360 / Math.PI;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.draw(true);
  }

  draw(modelChanged = false) {
    if (modelChanged) this.modelDirty = true;
    if (this.disposed || this.drawFrame !== undefined) return;
    this.drawFrame = requestAnimationFrame(() => {
      this.drawFrame = undefined;
      if (!this.disposed) this.renderFrame();
    });
  }

  renderFrame() {
    if (this.modelDirty) {
      this.renderer.render(this.scene, this.camera);
      this.modelDirty = false;
    }
    const w = this.overlay.clientWidth, h = this.overlay.clientHeight;
    const bounds = Array.from(this.markers.keys(), row => [row, row.offsetWidth / 2 + 8, row.offsetHeight / 2 + 8]);
    for (const [row, halfWidth, halfHeight] of bounds) {
      const marker = this.markers.get(row);
      const {dot, line, anchor} = marker;
      const [labelX, labelY] = anchor.label;
      const lx = keepBetween(labelX * w, halfWidth, w - halfWidth);
      const ly = keepBetween(labelY * h, halfHeight, h - halfHeight);
      row.style.transform = `translate(${lx}px, ${ly}px) translate(-50%, -50%)`;
      const point = this.pinPoint.fromArray(anchor.point);
      const screen = this.pinScreen.copy(point).project(this.camera);
      const x = (screen.x + 1) * w / 2, y = (1 - screen.y) * h / 2;
      const offscreen = screen.z < -1 || screen.z > 1 || Math.abs(screen.x) > 1 || Math.abs(screen.y) > 1;
      dot.hidden = line.hidden = offscreen;
      if (offscreen) continue;
      const eye = this.camera.position;
      if (!marker.eye?.equals(eye) || !marker.point?.equals(point)) {
        (marker.eye ??= new Vector3()).copy(eye);
        (marker.point ??= new Vector3()).copy(point);
        const direction = this.pinDirection.copy(point).sub(eye);
        const length = direction.length();
        this.ray.set(eye, direction.normalize());
        this.ray.far = Math.max(0, length - 0.018);
        marker.occluded = this.ray.intersectObject(this.model, true).length > 0;
        this.ray.far = Infinity;
      }
      const occluded = marker.occluded;
      dot.classList.toggle("is-occluded", occluded);
      line.classList.toggle("is-occluded", occluded);
      dot.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
      line.style.transform = `translate(${x}px, ${y}px) rotate(${Math.atan2(ly - y, lx - x)}rad)`;
      line.style.width = `${Math.hypot(lx - x, ly - y)}px`;
    }
  }

  dispose() {
    this.abort.abort();
    if (this.drawFrame !== undefined) cancelAnimationFrame(this.drawFrame);
    this.observe?.disconnect();
    this.controls?.dispose();
    if (this.model) disposeModel(this.model);
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
  }
}

'use strict';

// Simulation autoritaire du football en ligne, exécutée sans navigateur.
// Le moteur 3D (game/game.js) est chargé dans un contexte VM isolé avec des
// mocks DOM / THREE minimalistes : la physique, l'IA des coéquipiers, les
// règles et le score restent ceux du client, sans duplication de code.
// Aucun portefeuille n'est touché : le match est un amical gratuit.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GAME_PATH = path.join(__dirname, '..', 'game', 'football', 'game.js');
const SOURCE = fs.readFileSync(GAME_PATH, 'utf8');
const SCRIPT = new vm.Script(SOURCE, { filename: GAME_PATH });
const STEP_MS = 1000 / 60;

function makeElement(id, queryCache) {
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    textContent: '',
    innerHTML: '',
    value: '',
    style: {},
    classList: {
      add(...names) {
        names.forEach((name) => classes.add(name));
      },
      remove(...names) {
        names.forEach((name) => classes.delete(name));
      },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains(name) {
        return classes.has(name);
      },
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener() {},
    setPointerCapture() {},
    releasePointerCapture() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute() {
      return null;
    },
    focus() {},
    blur() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 120, height: 120 };
    },
    querySelector(selector) {
      return makeElement(id + ' ' + selector, queryCache);
    },
    querySelectorAll() {
      return [];
    },
  };
}

function makeDocument() {
  const elements = new Map();
  const queryCache = new Map();
  return {
    hidden: false,
    visibilityState: 'visible',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id, queryCache));
      return elements.get(id);
    },
    querySelector(selector) {
      if (!queryCache.has(selector)) {
        queryCache.set(selector, makeElement(selector, queryCache));
      }
      return queryCache.get(selector);
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

// Mocks Three.js suffisants pour exécuter tout le moteur (stade, joueurs,
// ballon, caméra) sans WebGL. Aucune méthode de rendu n'est requise.
function makeThree() {
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
    set(x, y, z) {
      this.x = x;
      this.y = y;
      this.z = z;
      return this;
    }
  }
  class Object3D {
    constructor() {
      this.position = new Vector3();
      this.rotation = new Vector3();
      this.scale = new Vector3(1, 1, 1);
      this.children = [];
      this.visible = true;
    }
    add(...objects) {
      objects.forEach((object) => this.children.push(object));
    }
    remove(object) {
      const index = this.children.indexOf(object);
      if (index >= 0) this.children.splice(index, 1);
    }
    lookAt() {}
  }
  class Group extends Object3D {}
  class Mesh extends Object3D {
    constructor(geometry, material) {
      super();
      this.geometry = geometry;
      this.material = material;
    }
  }
  class Scene extends Object3D {
    constructor() {
      super();
      this.background = null;
      this.fog = null;
    }
  }
  class PerspectiveCamera extends Object3D {
    constructor() {
      super();
      this.aspect = 1;
    }
    updateProjectionMatrix() {}
  }
  class WebGLRenderer {
    setPixelRatio() {}
    setSize() {}
    setClearColor() {}
    render() {}
  }
  class Color {
    constructor(value) {
      this.value = value;
    }
  }
  class FogExp2 {
    constructor(color, density) {
      this.color = color;
      this.density = density;
    }
  }
  class Light extends Object3D {}
  function geometry() {}
  function material(options) {
    return { options };
  }
  return {
    WebGLRenderer,
    Scene,
    Color,
    FogExp2,
    PerspectiveCamera,
    Vector3,
    HemisphereLight: Light,
    DirectionalLight: Light,
    Group,
    Mesh,
    PlaneGeometry: geometry,
    RingGeometry: geometry,
    CircleGeometry: geometry,
    CylinderGeometry: geometry,
    SphereGeometry: geometry,
    BoxGeometry: geometry,
    ConeGeometry: geometry,
    MeshLambertMaterial: material,
    MeshBasicMaterial: material,
    MeshStandardMaterial: material,
    DoubleSide: 2,
  };
}

function seededRandom(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

class FootballSim {
  constructor(options = {}) {
    const seed = Number(options.seed);
    const safeSeed = Number.isFinite(seed) ? seed : 0x51f15e;
    const stepMs = Number(options.stepMs) > 0 ? Number(options.stepMs) : STEP_MS;
    const rng = seededRandom(safeSeed);
    const self = this;

    this.seed = safeSeed;
    this.stepMs = stepMs;
    this.clockMs = 0;
    this.raf = null;
    this.errors = [];
    this.disposed = false;

    const document = makeDocument();
    const three = makeThree();
    const requestAnimationFrame = (callback) => {
      self.raf = callback;
      return 1;
    };
    const window = {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 2,
      THREE: three,
      location: { href: '', pathname: '/', search: '', hash: '' },
      history: { length: 1, back() {}, replaceState() {} },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      navigator: {},
      WLHost: { postMessage() {} },
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame,
    };

    const sandbox = {
      window,
      document,
      THREE: three,
      URLSearchParams,
      performance: { now: () => self.clockMs },
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame,
      console: {
        log() {},
        warn: (...args) => self.errors.push(args.map(String).join(' ')),
        error: (...args) => self.errors.push(args.map(String).join(' ')),
      },
      __seedRandom: rng,
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(
      'Math.random = __seedRandom; delete globalThis.__seedRandom;',
      context,
    );
    SCRIPT.runInContext(context);

    this.sandbox = sandbox;
    this.context = context;
    this.window = window;
    this.document = document;
    if (!window.WLFootball) {
      throw new Error(
        'Moteur football indisponible dans la VM : ' + this.errors.join(' | '),
      );
    }
  }

  api() {
    return this.window.WLFootball;
  }

  /** Démarre (ou redémarre) un match amical 5v5, équipes 0 et 1 humaines. */
  start() {
    return this.api().onlineServerStart();
  }

  restart() {
    return this.api().onlineServerStart();
  }

  /** Met à jour le contrôle (x, z, sprint) et exécute l'action éventuelle. */
  input(team, payload) {
    return this.api().onlineServerInput(team === 1 ? 1 : 0, payload || {});
  }

  setInput(team, control) {
    return this.input(team, control);
  }

  /** Exécute une action (shoot, pass, tackle, switch, pause, sub). */
  action(team, action, payload) {
    return this.api().onlineServerAction(
      team === 1 ? 1 : 0,
      action,
      payload || {},
    );
  }

  /** Avance la simulation de `count` pas fixes (60 Hz par défaut). */
  step(count = 1) {
    if (this.disposed) throw new Error('Simulation football libérée');
    const total = Math.max(1, Math.floor(Number(count) || 1));
    for (let i = 0; i < total; i += 1) {
      this.clockMs += this.stepMs;
      const callback = this.raf;
      if (!callback) throw new Error('Boucle du moteur football interrompue');
      this.raf = null;
      callback(this.clockMs);
    }
    return this;
  }

  snapshot() {
    return this.api().onlineSnapshot();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.raf = null;
    this.sandbox = null;
    this.context = null;
    this.window = null;
    this.document = null;
  }
}

function createFootballSim(options) {
  return new FootballSim(options);
}

module.exports = { FootballSim, createFootballSim, STEP_MS };

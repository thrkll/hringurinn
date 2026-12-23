/**
 * Start and pause menu: a DOM overlay over the running scene (plain DOM, no framework).
 * The title screen's markup is in index.html so it shows before the script has loaded; this
 * module renders every screen (main, settings, controls, credits) into #menu-screen.
 *
 * `mode` is 'title' (start menu), 'pause' or null (closed). The app reads it every frame.
 */
import { cars, type CarId } from '../config.ts';
import { carRatings, type Ratings } from '../cars/ratings.ts';
import type { TerrainManifest } from '../terrain/manifest.ts';
import { gamepadControls, keyboardControls, type ControlEntry } from './controls.ts';
import { assetCredits, radioCredits, softwareCredits, type Credit } from './credits.ts';
import type { Settings, SettingsStore } from './settings.ts';

export type MenuMode = 'title' | 'pause';
type Screen = 'main' | 'cars' | 'settings' | 'controls' | 'places' | 'credits';

const DRIVE = { fwd: 'front-wheel drive', rwd: 'rear-wheel drive', awd: 'all-wheel drive', '4x4': '4x4 with low range' };
const RATING_NAMES: [keyof Ratings, string][] = [['speed', 'Speed'], ['acceleration', 'Acceleration'], ['handling', 'Handling'], ['offroad', 'Off-road']];

interface Option {
  key: keyof Settings;
  label: string;
  section: string;
  type: 'select' | 'range' | 'toggle';
  choices?: [string, string][];
  min?: number;
  max?: number;
  step?: number;
  format?: (v: number) => string;
}

/** Time of day and weather choices (T and Y cycle through them while driving). */
export const TIME_CHOICES: [string, string][] = [
  ['auto', 'Real time'], ['5', 'Early morning'], ['9', 'Morning'], ['13', 'Midday'], ['17', 'Afternoon'],
  ['21', 'Evening'], ['23.5', 'Midnight sun'],
];
export const WEATHER_CHOICES: [string, string][] = [
  ['clear', 'Clear'], ['cloudy', 'Cloudy'], ['fog', 'Fog'], ['rain', 'Rain'], ['snow', 'Snow'],
];

const OPTIONS: Option[] = [
  {
    key: 'quality',
    label: 'Quality',
    section: 'Graphics',
    type: 'select',
    choices: [
      ['auto', 'Auto'],
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
      ['custom', 'Custom'],
    ],
  },
  { key: 'view', label: 'View distance', section: 'Graphics', type: 'range', min: 4000, max: 30000, step: 1000, format: (v) => `${v / 1000} km` },
  { key: 'lod', label: 'Terrain detail', section: 'Graphics', type: 'range', min: 0.6, max: 2, step: 0.1, format: (v) => v.toFixed(1) },
  { key: 'dpr', label: 'Max pixel ratio', section: 'Graphics', type: 'range', min: 0.5, max: 2, step: 0.25, format: (v) => `${v.toFixed(2)}×` },
  { key: 'detail', label: 'Ground texture', section: 'Graphics', type: 'toggle' },
  {
    key: 'roadlod',
    label: 'Roads drawn',
    section: 'Graphics',
    type: 'select',
    choices: [
      ['-1', 'None'],
      ['0', 'Near'],
      ['1', 'Medium'],
      ['2', 'Far'],
      ['3', 'Very far'],
    ],
  },
  { key: 'rocks', label: 'Rocks drawn to', section: 'Graphics', type: 'range', min: 60, max: 800, step: 20, format: (v) => `${v} m` },
  { key: 'trees', label: 'Trees drawn to', section: 'Graphics', type: 'range', min: 0, max: 1200, step: 50, format: (v) => (v ? `${v} m` : 'Off') },
  { key: 'buildings', label: 'Buildings drawn to', section: 'Graphics', type: 'range', min: 500, max: 6000, step: 250, format: (v) => `${(v / 1000).toFixed(v % 1000 ? 2 : 0)} km` },
  {
    key: 'timeOfDay',
    label: 'Time of day (T)',
    section: 'World',
    type: 'select',
    choices: TIME_CHOICES,
  },
  {
    key: 'weather',
    label: 'Weather (Y)',
    section: 'World',
    type: 'select',
    choices: WEATHER_CHOICES,
  },
  {
    key: 'units',
    label: 'Speed',
    section: 'Interface',
    type: 'select',
    choices: [
      ['kmh', 'km/h'],
      ['mph', 'mph'],
    ],
  },
  { key: 'showHud', label: 'Show HUD', section: 'Interface', type: 'toggle' },
  { key: 'showMap', label: 'Show map (M)', section: 'Interface', type: 'toggle' },
  { key: 'mouseSensitivity', label: 'Mouse sensitivity', section: 'Interface', type: 'range', min: 0.3, max: 3, step: 0.1, format: (v) => `${v.toFixed(1)}×` },
  { key: 'invertY', label: 'Invert mouse look', section: 'Interface', type: 'toggle' },
  { key: 'volume', label: 'Master volume', section: 'Sound', type: 'range', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
  { key: 'effectsVolume', label: 'Effects', section: 'Sound', type: 'range', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
  { key: 'radioVolume', label: 'Radio', section: 'Sound', type: 'range', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function link(text: string, href: string): HTMLAnchorElement {
  const a = el('a', undefined, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

export class Menu {
  /** 'title', 'pause', or null when closed. */
  mode: MenuMode | null = 'title';
  /** performance.now() when the menu last opened. */
  openedAt = 0;
  /** Called when the player starts or resumes driving. */
  onDrive: () => void = () => {};
  /** Called after a setting has changed (already saved). */
  onSettings: () => void = () => {};

  onCar?: (id: CarId) => Promise<void>;
  /** Pause menu: put the car back on the nearest road. */
  onRoadReset?: () => void;
  private loadingCar: CarId | null = null;
  private screen: Screen = 'main';
  private readonly root = document.getElementById('menu')!;
  private readonly subtitle = document.getElementById('menu-sub')!;
  private readonly body = document.getElementById('menu-screen')!;
  private readonly note = document.getElementById('menu-note')!;
  private readonly titleText = this.subtitle.textContent ?? '';
  private credits: HTMLElement[] = [];
  /** The discoverable places and their state (see setPlaces). */
  private places: (() => { name: string; kind: string; found: boolean }[]) | null = null;

  /** Adds the Places screen (the app calls this once it has the place list). */
  setPlaces(list: () => { name: string; kind: string; found: boolean }[]): void {
    this.places = list;
    if (this.screen !== 'main') return;
    const focused = this.root.contains(document.activeElement);
    this.render();
    if (focused) this.focusFirst(); // the re-render replaced the focused button
  }
  /** Settings controls by key, for refresh(). */
  private readonly inputs = new Map<keyof Settings, HTMLInputElement | HTMLSelectElement>();
  private readonly outputs = new Map<keyof Settings, HTMLElement>();

  private readonly settings: SettingsStore;

  constructor(settings: SettingsStore) {
    this.settings = settings;
    this.render();
    document.body.classList.add('menu-open');
    this.focusFirst(); // Enter or Space starts driving
  }

  get isOpen(): boolean {
    return this.mode !== null;
  }

  /** True on the start menu's main screen (where W or ↑ also starts driving). */
  get atTitle(): boolean {
    return this.mode === 'title' && this.screen === 'main';
  }

  open(mode: MenuMode): void {
    if (this.mode === null) this.openedAt = performance.now();
    this.mode = mode;
    this.screen = 'main';
    this.root.classList.remove('hidden');
    document.body.classList.add('menu-open');
    this.render();
    this.focusFirst();
  }

  close(): void {
    this.mode = null;
    this.root.classList.add('hidden');
    document.body.classList.remove('menu-open');
    // A focused button would otherwise react to Space or Enter while driving.
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  /** Esc or gamepad B/Start: leave a sub-screen, resume from the pause menu. */
  back(): void {
    if (this.screen !== 'main') this.show('main');
    else if (this.mode === 'pause') this.drive();
  }

  /** Gamepad Start: drive (or resume) from the main screen, else back to it. */
  startPressed(): void {
    if (this.screen !== 'main') this.show('main');
    else this.drive();
  }

  /** Status line under the menu (loading progress). */
  setNote(text: string): void {
    if (this.note.textContent !== text) this.note.textContent = text;
  }

  /** Data-source credits from the manifest (required by the CC BY licences). */
  setCredits(m: TerrainManifest): void {
    const rows: HTMLElement[] = [];
    const s = m.source;
    rows.push(this.creditRow('Elevation', s.attribution, s.url, s.license, s.licenseUrl));
    if (m.landcover) {
      const lc = m.landcover;
      rows.push(this.creditRow('Land cover', lc.attribution, lc.url, lc.license, lc.licenseUrl));
    }
    if (m.roads) {
      const rd = m.roads;
      rows.push(this.creditRow('Roads', `${rd.attribution} (${rd.downloaded})`, rd.url, rd.license, rd.licenseUrl));
    }
    if (m.buildings) {
      const bd = m.buildings;
      rows.push(this.creditRow('Buildings', `${bd.attribution} (${bd.downloaded})`, bd.url, bd.license, bd.licenseUrl));
    }
    if (m.places) {
      const pl = m.places;
      rows.push(this.creditRow('Place names', `${pl.attribution} (${pl.downloaded})`, pl.url, pl.license, pl.licenseUrl));
    }
    rows.push(this.creditRow('Vehicle', '2012 Polo GTI by giuffrida.rosario (adapted)',
      'https://sketchfab.com/3d-models/volkswagen-polo-gti-mk5-typ-6r-2012-021de920b682415c9de3737154cddedb',
      'CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'));
    this.credits = rows;
    if (this.screen === 'credits') this.render();
  }

  /** Re-reads the settings into the controls (after a preset or Auto changed them). */
  refresh(): void {
    const v = this.settings.values;
    for (const [key, input] of this.inputs) {
      const value = v[key];
      if (input instanceof HTMLInputElement && input.type === 'checkbox') input.checked = Boolean(value);
      else input.value = String(value);
      const out = this.outputs.get(key);
      const opt = OPTIONS.find((o) => o.key === key);
      if (out && opt?.format) out.textContent = opt.format(Number(value));
    }
    const quality = this.inputs.get('quality') as HTMLSelectElement | undefined;
    if (quality) {
      const auto = quality.options[0];
      auto.textContent = v.quality === 'auto' ? `Auto (${v.autoLevel[0].toUpperCase()}${v.autoLevel.slice(1)})` : 'Auto';
      quality.options[4].disabled = v.quality !== 'custom';
    }
    const detailNote = this.outputs.get('detail');
    if (detailNote) detailNote.textContent = v.detail && !this.settings.detailAvailable ? 'after reload' : '';
  }

  // ---- gamepad navigation -------------------------------------------------------------------

  /** Moves the focus to the previous (-1) or next (+1) control. */
  move(delta: number): void {
    const items = this.focusables();
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = i < 0 ? 0 : (i + delta + items.length) % items.length;
    items[next].focus();
  }

  /** Changes the focused slider or list by one step. */
  adjust(delta: number): void {
    const e = document.activeElement;
    if (e instanceof HTMLInputElement && e.type === 'range') {
      if (delta > 0) e.stepUp();
      else e.stepDown();
      e.dispatchEvent(new Event('input'));
      e.dispatchEvent(new Event('change'));
    } else if (e instanceof HTMLSelectElement) {
      let i = e.selectedIndex;
      do i += delta;
      while (i >= 0 && i < e.options.length && e.options[i].disabled);
      if (i >= 0 && i < e.options.length) {
        e.selectedIndex = i;
        e.dispatchEvent(new Event('change'));
      }
    }
  }

  /** Activates the focused control (gamepad A). */
  activate(): void {
    const e = document.activeElement;
    if (e instanceof HTMLElement && this.root.contains(e) && !(e instanceof HTMLSelectElement)) e.click();
    else if (!this.root.contains(e)) this.focusFirst();
  }

  // ---- screens -----------------------------------------------------------------------------

  private drive(): void {
    this.close();
    this.onDrive();
  }

  private show(screen: Screen): void {
    this.screen = screen;
    this.render();
    this.focusFirst();
  }

  private focusables(): HTMLElement[] {
    return Array.from(this.body.querySelectorAll<HTMLElement>('button, input, select, a'));
  }

  private focusFirst(): void {
    this.focusables()[0]?.focus({ preventScroll: true });
  }

  private render(): void {
    this.inputs.clear();
    this.outputs.clear();
    this.root.classList.toggle('wide', this.screen !== 'main');
    this.subtitle.textContent = this.mode === 'pause' && this.screen === 'main' ? 'Paused' : this.titleText;
    const items: HTMLElement[] = [];
    if (this.screen === 'main') {
      const pause = this.mode === 'pause';
      items.push(
        this.button(pause ? 'Resume' : 'Drive', () => this.drive(), 'primary'),
        ...(pause ? [this.button('Back to the road', () => { this.onRoadReset?.(); this.drive(); })] : []),
        this.button('Cars', () => this.show('cars')),
        this.button('Settings', () => this.show('settings')),
        this.button('Controls', () => this.show('controls')),
        ...(this.places ? [this.button('Places', () => this.show('places'))] : []),
        pause ? this.button('Back to menu', () => this.open('title')) : this.button('Credits', () => this.show('credits')),
      );
    } else {
      items.push(el('h2', 'menu-heading', this.screen[0].toUpperCase() + this.screen.slice(1)));
      const content = el('div', 'menu-scroll');
      if (this.screen === 'cars') this.renderCars(content);
      else if (this.screen === 'settings') this.renderSettings(content);
      else if (this.screen === 'controls') this.renderControls(content);
      else if (this.screen === 'places') this.renderPlaces(content);
      else this.renderCredits(content);
      items.push(content, this.button('Back', () => this.show('main')));
    }
    this.body.replaceChildren(...items);
    if (this.screen === 'settings') this.refresh();
  }

  private button(text: string, action: () => void, cls = ''): HTMLButtonElement {
    const b = el('button', `menu-btn ${cls}`.trim(), text);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }

  private renderCars(parent: HTMLElement): void {
    const message = el('div', 'car-status');
    message.setAttribute('role', 'status');
    for (const id of Object.keys(cars) as CarId[]) {
      const car = cars[id];
      const selected = this.settings.values.car === id;
      const button = this.button('', async () => {
        if (this.loadingCar || !this.onCar) return;
        this.loadingCar = id;
        message.textContent = `Loading ${car.name}...`;
        try {
          await this.onCar(id);
          if (this.isOpen && this.screen === 'cars') this.show('main');
        } catch (error) {
          console.error(error);
          message.textContent = 'Could not load the car. Please try again.';
        } finally {
          this.loadingCar = null;
        }
      }, 'car-choice');
      button.setAttribute('aria-pressed', String(selected));
      const image = el('img');
      image.src = `${import.meta.env.BASE_URL}models/${id}.webp`;
      image.alt = '';
      const label = el('span', 'car-label', car.name);
      label.append(el('small', '', `${car.year} \u00b7 ${Math.round(car.powerKw * 1.341)} hp \u00b7 ${DRIVE[car.drivetrain]}`));
      const ratings = carRatings(car);
      const bars = el('span', 'car-ratings');
      for (const [key, text] of RATING_NAMES) {
        const row = el('span', 'car-rating', text);
        const bar = el('i');
        bar.style.setProperty('--v', String(ratings[key] / 10));
        row.append(bar);
        bars.append(row);
      }
      bars.setAttribute('aria-label', RATING_NAMES.map(([k, t]) => `${t} ${ratings[k]} of 10`).join(', '));
      label.append(bars);
      button.append(image, label);
      if (selected) button.append(el('span', 'car-selected', 'Selected'));
      parent.append(button);
    }
    if (this.loadingCar) message.textContent = `Loading ${cars[this.loadingCar].name}...`;
    parent.append(message);
  }

  private renderSettings(parent: HTMLElement): void {
    let section = '';
    for (const opt of OPTIONS) {
      if (opt.section !== section) {
        section = opt.section;
        parent.append(el('h3', 'menu-section', section));
      }
      const row = el('label', 'menu-row');
      row.append(el('span', 'menu-label', opt.label));
      let input: HTMLInputElement | HTMLSelectElement;
      if (opt.type === 'select') {
        const select = el('select');
        for (const [value, text] of opt.choices!) {
          const o = el('option', undefined, text);
          o.value = value;
          select.append(o);
        }
        input = select;
      } else {
        const i = el('input');
        i.type = opt.type === 'range' ? 'range' : 'checkbox';
        if (opt.type === 'range') {
          i.min = String(opt.min);
          i.max = String(opt.max);
          i.step = String(opt.step);
          i.addEventListener('input', () => (this.outputs.get(opt.key)!.textContent = opt.format!(Number(i.value))));
        }
        input = i;
      }
      input.addEventListener('change', () => this.change(opt, input));
      this.inputs.set(opt.key, input);
      const control = el('span', 'menu-control');
      control.append(input);
      if (opt.type !== 'select') {
        const out = el('output', 'menu-value');
        this.outputs.set(opt.key, out);
        control.append(out);
      }
      row.append(control);
      parent.append(row);
    }
    parent.append(el('p', 'menu-hint', 'Settings are saved in this browser. Auto adjusts the quality to keep driving smooth.'));
  }

  private change(opt: Option, input: HTMLInputElement | HTMLSelectElement): void {
    const s = this.settings;
    if (input instanceof HTMLInputElement && input.type === 'checkbox') s.set(opt.key, input.checked as never);
    else if (opt.type === 'range' || opt.key === 'roadlod') s.set(opt.key, Number(input.value) as never);
    else s.set(opt.key, input.value as never);
    this.refresh();
    this.onSettings();
  }

  private renderControls(parent: HTMLElement): void {
    const table = (rows: ControlEntry[]) => {
      const t = el('table', 'menu-table');
      let group = '';
      for (const c of rows) {
        if (c.group !== group) {
          group = c.group;
          const tr = el('tr');
          tr.append(el('th', undefined, group));
          tr.lastElementChild!.setAttribute('colspan', '2');
          t.append(tr);
        }
        const tr = el('tr');
        tr.append(el('td', 'menu-keys', c.keys), el('td', undefined, c.action));
        t.append(tr);
      }
      return t;
    };
    parent.append(table(keyboardControls), table(gamepadControls));
  }

  private creditRow(what: string, name: string, url: string, license: string, licenseUrl: string): HTMLElement {
    const p = el('p', 'menu-credit');
    p.append(el('span', 'menu-label', what), ' ', link(name, url), ' · ', link(license, licenseUrl));
    return p;
  }

  /** Discovered places by kind; the rest are counted, not named (finding them is the game). */
  private renderPlaces(parent: HTMLElement): void {
    const list = this.places?.() ?? [];
    const found = list.filter((p) => p.found).length;
    parent.append(el('p', 'menu-places', list.length
      ? `${found} of ${list.length} places discovered in this region. Drive close to a town, peak, waterfall, hot spring or lake to discover it.`
      : 'No place names for this region.'));
    const kinds = [...new Set(list.map((p) => p.kind))];
    for (const kind of kinds) {
      const of = list.filter((p) => p.kind === kind);
      const got = of.filter((p) => p.found);
      parent.append(el('h3', 'menu-section', `${kind[0].toUpperCase()}${kind.slice(1)}s · ${got.length} of ${of.length}`));
      if (got.length) parent.append(el('p', 'menu-places', got.map((p) => p.name).sort((a, b) => a.localeCompare(b, 'is')).join(' · ')));
    }
  }

  private renderCredits(parent: HTMLElement): void {
    parent.append(el('h3', 'menu-section', 'Data'), ...this.credits.map((c) => c.cloneNode(true)));
    const list = (title: string, items: Credit[]) => {
      if (!items.length) return;
      parent.append(el('h3', 'menu-section', title));
      for (const c of items) {
        const p = el('p', 'menu-credit');
        p.append(link(c.name, c.url), ` · ${c.detail}`);
        parent.append(p);
      }
    };
    list('Software', softwareCredits);
    list('Models and sounds', assetCredits);
    list('Radio', radioCredits);
  }
}

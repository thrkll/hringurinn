/**
 * Start and pause menu: a DOM overlay over the running scene (plain DOM, no framework).
 * The title screen's markup is in index.html so it shows before the script has loaded; this
 * module renders every screen (main, settings, controls, credits) into #menu-screen.
 * All text is in Icelandic and English (src/ui/i18n.ts); a language change re-renders.
 *
 * `mode` is 'title' (start menu), 'pause' or null (closed). The app reads it every frame.
 */
import { cars, config, type CarId } from '../config.ts';
import { carRatings, type Ratings } from '../cars/ratings.ts';
import type { TerrainManifest } from '../terrain/manifest.ts';
import { gamepadControls, keyboardControls, type ControlEntry } from './controls.ts';
import { assetCredits, radioCredits, softwareCredits, type Credit } from './credits.ts';
import { LANGUAGES, drivetrainName, kmh, language, onLanguage, placeKind, setLanguage, tr, type Language } from './i18n.ts';
import type { Settings, SettingsStore } from './settings.ts';

export type MenuMode = 'title' | 'pause';
type Screen = 'main' | 'cars' | 'settings' | 'controls' | 'places' | 'credits';

/** A choice: the stored value, then its English and Icelandic names. */
export type Choice = [string, string, string];

const SCREEN_TITLES: Record<Exclude<Screen, 'main'>, [string, string]> = {
  cars: ['Cars', 'Bílar'],
  settings: ['Settings', 'Stillingar'],
  controls: ['Controls', 'Stjórntæki'],
  places: ['Places', 'Staðir'],
  credits: ['Credits', 'Heimildir'],
};
const RATING_NAMES: [keyof Ratings, string, string][] = [
  ['speed', 'Speed', 'Hraði'], ['acceleration', 'Acceleration', 'Hröðun'], ['handling', 'Handling', 'Aksturseiginleikar'], ['offroad', 'Off-road', 'Torfærur'],
];

interface Option {
  key: keyof Settings;
  label: [string, string];
  section: [string, string];
  type: 'select' | 'range' | 'toggle';
  choices?: Choice[];
  min?: number;
  max?: number;
  step?: number;
  format?: (v: number) => string;
}

/** Time of day and weather choices (T and Y cycle through them while driving). */
export const TIME_CHOICES: Choice[] = [
  ['auto', 'Real time', 'Rauntími'], ['5', 'Early morning', 'Snemma morguns'], ['9', 'Morning', 'Morgunn'], ['13', 'Midday', 'Hádegi'],
  ['17', 'Afternoon', 'Síðdegi'], ['21', 'Evening', 'Kvöld'], ['23.5', 'Midnight sun', 'Miðnætursól'],
];
export const WEATHER_CHOICES: Choice[] = [
  ['clear', 'Clear', 'Heiðskírt'], ['cloudy', 'Cloudy', 'Skýjað'], ['fog', 'Fog', 'Þoka'], ['rain', 'Rain', 'Rigning'], ['snow', 'Snow', 'Snjókoma'],
];

export const SEASON_CHOICES: Choice[] = [['summer', 'Summer', 'Sumar'], ['winter', 'Winter', 'Vetur']];

/** The name of a choice in the current language. */
export const choiceName = (c: Choice): string => tr(c[1], c[2]);

const GRAPHICS: [string, string] = ['Graphics', 'Grafík'];
const WORLD: [string, string] = ['World', 'Heimur'];
const INTERFACE: [string, string] = ['Interface', 'Viðmót'];
const SOUND: [string, string] = ['Sound', 'Hljóð'];
const percent = (v: number) => `${Math.round(v * 100)}%`;

const OPTIONS: Option[] = [
  {
    key: 'quality',
    label: ['Quality', 'Gæði'],
    section: GRAPHICS,
    type: 'select',
    choices: [
      ['auto', 'Auto', 'Sjálfvirkt'],
      ['low', 'Low', 'Lítil'],
      ['medium', 'Medium', 'Miðlungs'],
      ['high', 'High', 'Mikil'],
      ['custom', 'Custom', 'Sérsniðið'],
    ],
  },
  { key: 'view', label: ['View distance', 'Sjónlengd'], section: GRAPHICS, type: 'range', min: 4000, max: 30000, step: 1000, format: (v) => `${v / 1000} km` },
  { key: 'lod', label: ['Terrain detail', 'Nákvæmni landslags'], section: GRAPHICS, type: 'range', min: 0.6, max: 2, step: 0.1, format: (v) => v.toFixed(1) },
  { key: 'dpr', label: ['Max pixel ratio', 'Hámark pixlahlutfalls'], section: GRAPHICS, type: 'range', min: 0.5, max: 2, step: 0.25, format: (v) => `${v.toFixed(2)}×` },
  { key: 'detail', label: ['Ground texture', 'Áferð jarðar'], section: GRAPHICS, type: 'toggle' },
  {
    key: 'roadlod',
    label: ['Roads drawn', 'Vegir sýndir'],
    section: GRAPHICS,
    type: 'select',
    choices: [
      ['-1', 'None', 'Engir'],
      ['0', 'Near', 'Nálægt'],
      ['1', 'Medium', 'Miðlungs'],
      ['2', 'Far', 'Langt'],
      ['3', 'Very far', 'Mjög langt'],
    ],
  },
  { key: 'rocks', label: ['Rocks drawn to', 'Grjót sýnt að'], section: GRAPHICS, type: 'range', min: 60, max: 800, step: 20, format: (v) => `${v} m` },
  { key: 'trees', label: ['Trees drawn to', 'Tré sýnd að'], section: GRAPHICS, type: 'range', min: 0, max: 1200, step: 50, format: (v) => (v ? `${v} m` : tr('Off', 'Engin')) },
  { key: 'buildings', label: ['Buildings drawn to', 'Hús sýnd að'], section: GRAPHICS, type: 'range', min: 500, max: 6000, step: 250, format: (v) => `${(v / 1000).toFixed(v % 1000 ? 2 : 0)} km` },
  { key: 'timeOfDay', label: ['Time of day (T)', 'Tími dags (T)'], section: WORLD, type: 'select', choices: TIME_CHOICES },
  { key: 'weather', label: ['Weather (Y)', 'Veður (Y)'], section: WORLD, type: 'select', choices: WEATHER_CHOICES },
  { key: 'season', label: ['Season (U)', 'Árstíð (U)'], section: WORLD, type: 'select', choices: SEASON_CHOICES },
  { key: 'christmas', label: ['Christmas mode: a tree on the roof, and winter', 'Jólahamur: jólatré á þakinu, og vetur'], section: WORLD, type: 'toggle' },
  {
    key: 'language',
    label: ['Language', 'Tungumál'],
    section: INTERFACE,
    type: 'select',
    choices: LANGUAGES.map(([id, name]) => [id, name, name] as Choice),
  },
  {
    key: 'units',
    label: ['Speed', 'Hraði'],
    section: INTERFACE,
    type: 'select',
    choices: [
      ['kmh', 'km/h', 'km/klst'],
      ['mph', 'mph', 'mílur/klst'],
    ],
  },
  { key: 'showHud', label: ['Show HUD', 'Sýna mælaborð'], section: INTERFACE, type: 'toggle' },
  { key: 'showMap', label: ['Show map (M)', 'Sýna kort (M)'], section: INTERFACE, type: 'toggle' },
  { key: 'mouseSensitivity', label: ['Mouse sensitivity', 'Næmni músar'], section: INTERFACE, type: 'range', min: 0.3, max: 3, step: 0.1, format: (v) => `${v.toFixed(1)}×` },
  { key: 'invertY', label: ['Invert mouse look', 'Öfug mús upp og niður'], section: INTERFACE, type: 'toggle' },
  { key: 'cheats', label: ['Cheats: Alt jumps; click the large map (M M) to go there', 'Svindl: Alt stekkur; smelltu á stóra kortið (M M) til að fara þangað'], section: INTERFACE, type: 'toggle' },
  { key: 'volume', label: ['Master volume', 'Heildarhljóðstyrkur'], section: SOUND, type: 'range', min: 0, max: 1, step: 0.05, format: percent },
  { key: 'effectsVolume', label: ['Effects', 'Hljóðbrellur'], section: SOUND, type: 'range', min: 0, max: 1, step: 0.05, format: percent },
  { key: 'radioVolume', label: ['Radio', 'Útvarp'], section: SOUND, type: 'range', min: 0, max: 1, step: 0.05, format: percent },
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

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;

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
  /** A colour was chosen for a car (already saved): an id of config.carPaints. */
  onPaint?: (id: CarId) => void;
  /** Pause menu: put the car back on the nearest road. */
  onRoadReset?: () => void;
  private loadingCar: CarId | null = null;
  private screen: Screen = 'main';
  private readonly root = document.getElementById('menu')!;
  private readonly subtitle = document.getElementById('menu-sub')!;
  private readonly body = document.getElementById('menu-screen')!;
  private readonly note = document.getElementById('menu-note')!;
  private manifest: TerrainManifest | null = null;
  /** The discoverable places and their state (see setPlaces). */
  private places: (() => { name: string; kind: string; found: boolean }[]) | null = null;

  /** Adds the Places screen (the app calls this once it has the place list). */
  setPlaces(list: () => { name: string; kind: string; found: boolean }[]): void {
    this.places = list;
    if (this.screen !== 'main') return;
    this.rerender();
  }
  /** Settings controls by key, for refresh(). */
  private readonly inputs = new Map<keyof Settings, HTMLInputElement | HTMLSelectElement>();
  private readonly outputs = new Map<keyof Settings, HTMLElement>();

  private readonly settings: SettingsStore;

  constructor(settings: SettingsStore) {
    this.settings = settings;
    onLanguage(() => this.rerender());
    // Keyboard only: W/S or ↑/↓ move, A/D or ←/→ change a value (or move along a row), Enter or
    // Space selects. Handled here, before the browser's own handling (which would press a
    // focused button a second time, or change a focused slider on ↑/↓).
    document.addEventListener('keydown', (e) => this.onKey(e), true);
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
    this.manifest = m;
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
      const level = { low: tr('Low', 'Lítil'), medium: tr('Medium', 'Miðlungs'), high: tr('High', 'Mikil') }[v.autoLevel];
      auto.textContent = v.quality === 'auto' ? `${tr('Auto', 'Sjálfvirkt')} (${level})` : tr('Auto', 'Sjálfvirkt');
      quality.options[4].disabled = v.quality !== 'custom';
    }
    const detailNote = this.outputs.get('detail');
    if (detailNote) detailNote.textContent = v.detail && !this.settings.detailAvailable ? tr('after reload', 'eftir endurræsingu') : '';
  }

  // ---- keyboard and gamepad navigation ------------------------------------------------------

  private onKey(e: KeyboardEvent): void {
    if (!this.isOpen || e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.code) {
      case 'KeyW': case 'ArrowUp': this.move(-1); break;
      case 'KeyS': case 'ArrowDown': this.move(1); break;
      case 'KeyA': case 'ArrowLeft': this.adjust(-1); break;
      case 'KeyD': case 'ArrowRight': this.adjust(1); break;
      case 'Enter': case 'NumpadEnter': case 'Space': if (!e.repeat) this.activate(); break;
      default: return;
    }
    e.preventDefault();
  }

  /**
   * Moves the focus to the previous (-1) or next (+1) control. A row of buttons (colours,
   * languages) counts as one item: it is entered at its selected button.
   */
  move(delta: number): void {
    const items = this.focusables();
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (i < 0) {
      items[0].focus();
      return;
    }
    const from = Menu.row(items[i]);
    let next = i;
    do next = (next + delta + items.length) % items.length;
    while (from && Menu.row(items[next]) === from && next !== i);
    const to = Menu.row(items[next]);
    const pressed = to?.querySelector<HTMLElement>('[aria-pressed="true"]');
    (pressed ?? items[next]).focus();
  }

  /** The row of buttons that `e` belongs to, if any (moved along with A/D or ←/→). */
  private static row(e: HTMLElement): HTMLElement | null {
    const p = e.parentElement;
    return p && p.matches('.paint-swatches, .menu-lang') ? p : null;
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
    } else if (e instanceof HTMLElement && Menu.row(e)) {
      ((delta > 0 ? e.nextElementSibling : e.previousElementSibling) as HTMLElement | null)?.focus();
    }
  }

  /** Activates the focused control (Enter, gamepad A); on a list, the next choice. */
  activate(): void {
    const e = document.activeElement;
    if (e instanceof HTMLSelectElement && this.root.contains(e)) {
      if (e.selectedIndex === e.options.length - 1) {
        e.selectedIndex = 0;
        e.dispatchEvent(new Event('change'));
      } else this.adjust(1);
    } else if (e instanceof HTMLElement && this.root.contains(e)) e.click();
    else this.focusFirst();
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

  /** Renders again, keeping the focus in the menu if it was there (by position). */
  private rerender(): void {
    const items = this.focusables();
    const at = items.indexOf(document.activeElement as HTMLElement);
    this.render();
    if (at >= 0) (this.focusables()[at] ?? this.focusables()[0])?.focus({ preventScroll: true });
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
    this.subtitle.textContent = this.mode === 'pause' && this.screen === 'main'
      ? tr('Paused', 'Hlé')
      : tr('Drive around Iceland at true scale, on real elevation data', 'Aktu um Ísland í réttum hlutföllum, á raunverulegum hæðargögnum');
    const items: HTMLElement[] = [];
    if (this.screen === 'main') {
      const pause = this.mode === 'pause';
      items.push(
        this.button(pause ? tr('Resume', 'Halda áfram') : tr('Drive', 'Aka'), () => this.drive(), 'primary'),
        ...(pause ? [this.button(tr('Back to the road', 'Aftur á veginn'), () => { this.onRoadReset?.(); this.drive(); })] : []),
        this.button(tr('Cars', 'Bílar'), () => this.show('cars')),
        this.button(tr('Settings', 'Stillingar'), () => this.show('settings')),
        this.button(tr('Controls', 'Stjórntæki'), () => this.show('controls')),
        ...(this.places ? [this.button(tr('Places', 'Staðir'), () => this.show('places'))] : []),
        pause ? this.button(tr('Back to menu', 'Aðalvalmynd'), () => this.open('title')) : this.button(tr('Credits', 'Heimildir'), () => this.show('credits')),
        this.languageSwitch(),
      );
    } else {
      const [en, is] = SCREEN_TITLES[this.screen];
      items.push(el('h2', 'menu-heading', tr(en, is)));
      const content = el('div', 'menu-scroll');
      if (this.screen === 'cars') this.renderCars(content);
      else if (this.screen === 'settings') this.renderSettings(content);
      else if (this.screen === 'controls') this.renderControls(content);
      else if (this.screen === 'places') this.renderPlaces(content);
      else this.renderCredits(content);
      items.push(content, this.button(tr('Back', 'Til baka'), () => this.show('main')));
    }
    this.body.replaceChildren(...items);
    if (this.screen === 'settings') this.refresh();
  }

  /** Íslenska · English: each language named in itself. */
  private languageSwitch(): HTMLElement {
    const row = el('div', 'menu-lang');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', tr('Language', 'Tungumál'));
    for (const [id, name] of LANGUAGES) {
      const b = this.button(name, () => this.setLanguage(id), 'menu-lang-btn');
      b.lang = id;
      b.setAttribute('aria-pressed', String(language() === id));
      row.append(b);
    }
    return row;
  }

  private setLanguage(id: Language): void {
    if (language() === id) return;
    this.settings.set('language', id);
    setLanguage(id);
    this.onSettings();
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
    const loading = (id: CarId) => tr(`Loading the ${cars[id].name}…`, `Sæki ${cars[id].name}…`);
    parent.append(this.paintPicker());
    for (const id of Object.keys(cars) as CarId[]) {
      const car = cars[id];
      const selected = this.settings.values.car === id;
      const button = this.button('', async () => {
        if (this.loadingCar || !this.onCar) return;
        this.loadingCar = id;
        message.textContent = loading(id);
        try {
          await this.onCar(id);
          if (this.isOpen && this.screen === 'cars') this.show('main');
        } catch (error) {
          console.error(error);
          message.textContent = tr('Could not load the car. Please try again.', 'Ekki tókst að sækja bílinn. Reyndu aftur.');
        } finally {
          this.loadingCar = null;
        }
      }, 'car-choice');
      button.setAttribute('aria-pressed', String(selected));
      const image = el('img');
      image.src = `${import.meta.env.BASE_URL}models/${id}.webp`;
      image.alt = '';
      const label = el('span', 'car-label', car.name);
      label.append(el('small', '', `${car.year} \u00b7 ${Math.round(car.powerKw * 1.341)} ${tr('hp', 'hö')} \u00b7 ${drivetrainName(car.drivetrain)}`));
      const ratings = carRatings(car);
      const bars = el('span', 'car-ratings');
      for (const [key, en, is] of RATING_NAMES) {
        const row = el('span', 'car-rating', tr(en, is));
        const bar = el('i');
        bar.style.setProperty('--v', String(ratings[key] / 10));
        row.append(bar);
        bars.append(row);
      }
      bars.setAttribute('aria-label', RATING_NAMES.map(([k, en, is]) => `${tr(en, is)} ${ratings[k]} ${tr('of', 'af')} 10`).join(', '));
      label.append(bars);
      button.append(image, label);
      if (selected) button.append(el('span', 'car-selected', tr('Selected', 'Valinn')));
      parent.append(button);
    }
    if (this.loadingCar) message.textContent = loading(this.loadingCar);
    parent.append(message);
  }

  /** Colour swatches for the selected car (saved per car). */
  private paintPicker(): HTMLElement {
    const id = this.settings.values.car;
    const chosen = this.settings.values.paints[id] ?? 'original';
    const box = el('div', 'paint-picker');
    const name = el('span', 'paint-name');
    const list = el('div', 'paint-swatches');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', tr(`Colour of the ${cars[id].name}`, `Litur á ${cars[id].name}`));
    for (const p of config.carPaints) {
      const colour = p.colour < 0 ? cars[id].paint : p.colour;
      const b = el('button', 'paint-swatch');
      b.type = 'button';
      b.style.setProperty('--c', hex(colour));
      b.title = tr(p.en, p.is);
      b.setAttribute('aria-label', b.title);
      b.setAttribute('aria-pressed', String(p.id === chosen));
      if (p.id === 'original') b.classList.add('original');
      b.addEventListener('click', () => {
        this.settings.set('paints', { ...this.settings.values.paints, [id]: p.id });
        this.onPaint?.(id);
        for (const s of list.children) s.setAttribute('aria-pressed', String(s === b));
        name.textContent = tr(p.en, p.is);
      });
      list.append(b);
    }
    const current = config.carPaints.find((p) => p.id === chosen)!;
    name.textContent = tr(current.en, current.is);
    const head = el('div', 'paint-head');
    head.append(el('span', 'menu-label', tr('Colour', 'Litur')), name);
    box.append(head, list);
    return box;
  }

  private renderSettings(parent: HTMLElement): void {
    let section = '';
    for (const opt of OPTIONS) {
      const sectionName = tr(...opt.section);
      if (sectionName !== section) {
        section = sectionName;
        parent.append(el('h3', 'menu-section', section));
      }
      const row = el('label', 'menu-row');
      row.append(el('span', 'menu-label', tr(...opt.label)));
      let input: HTMLInputElement | HTMLSelectElement;
      if (opt.type === 'select') {
        const select = el('select');
        for (const c of opt.choices!) {
          const o = el('option', undefined, choiceName(c));
          o.value = c[0];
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
    parent.append(el('p', 'menu-hint', tr('Settings are saved in this browser. Auto adjusts the quality to keep driving smooth.',
      'Stillingarnar vistast í þessum vafra. Sjálfvirkt stillir gæðin svo aksturinn verði mjúkur.')));
  }

  private change(opt: Option, input: HTMLInputElement | HTMLSelectElement): void {
    const s = this.settings;
    if (opt.key === 'language') {
      this.setLanguage(input.value as Language);
      return;
    }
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
        const name = tr(...c.group);
        if (name !== group) {
          group = name;
          const tr_ = el('tr');
          tr_.append(el('th', undefined, group));
          tr_.lastElementChild!.setAttribute('colspan', '2');
          t.append(tr_);
        }
        const row = el('tr');
        row.append(el('td', 'menu-keys', tr(...c.keys)), el('td', undefined, tr(...c.action)));
        t.append(row);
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
      ? tr(`${found} of ${list.length} places discovered in this region. Drive close to a town, peak, waterfall, hot spring or lake to discover it.`,
        `${found} af ${list.length} stöðum fundnir á svæðinu. Aktu nálægt bæ, tindi, fossi, hver eða vatni til að finna hann.`)
      : tr('No place names for this region.', 'Engin örnefni fyrir þetta svæði.')));
    const kinds = [...new Set(list.map((p) => p.kind))];
    for (const kind of kinds) {
      const of = list.filter((p) => p.kind === kind);
      const got = of.filter((p) => p.found);
      const plural = placeKind(kind, true);
      parent.append(el('h3', 'menu-section', `${plural[0].toUpperCase()}${plural.slice(1)} · ${got.length} ${tr('of', 'af')} ${of.length}`));
      if (got.length) parent.append(el('p', 'menu-places', got.map((p) => p.name).sort((a, b) => a.localeCompare(b, 'is')).join(' · ')));
    }
  }

  private renderCredits(parent: HTMLElement): void {
    const m = this.manifest;
    parent.append(el('h3', 'menu-section', tr('Data', 'Gögn')));
    if (m) {
      const s = m.source;
      parent.append(this.creditRow(tr('Elevation', 'Hæðargögn'), s.attribution, s.url, s.license, s.licenseUrl));
      const lc = m.landcover;
      if (lc) parent.append(this.creditRow(tr('Land cover', 'Vistgerðir'), lc.attribution, lc.url, lc.license, lc.licenseUrl));
      const rd = m.roads;
      if (rd) parent.append(this.creditRow(tr('Roads', 'Vegir'), `${rd.attribution} (${rd.downloaded})`, rd.url, rd.license, rd.licenseUrl));
      const rl = m.rails;
      if (rl) parent.append(this.creditRow(tr('Guard rails', 'Vegrið'), `${rl.attribution} (${rl.downloaded})`, rl.url, rl.license, rl.licenseUrl));
      const mk = m.markings;
      if (mk) parent.append(this.creditRow(tr('Road markings', 'Yfirborðsmerkingar'), `${mk.attribution} (${mk.downloaded})`, mk.url, mk.license, mk.licenseUrl));
      for (const src of m.surfaces?.sources ?? []) parent.append(this.creditRow(tr('Road surfaces', 'Yfirborð gatna'), src.attribution, src.url, src.license, src.url));
      const brs = rd?.bridges?.sources ?? [];
      for (const [i, src] of brs.entries()) {
        parent.append(this.creditRow(i === 0 ? tr('Bridges', 'Brýr') : tr('Bridge spans', 'Brúarhaf'), `${src.attribution} (${src.downloaded})`, src.url, src.license, src.licenseUrl));
      }
      for (const src of rd?.sources?.slice(1) ?? []) parent.append(this.creditRow(tr('Streets', 'Götur'), `${src.attribution} (${src.downloaded})`, src.url, src.license, src.licenseUrl));
      const bd = m.buildings;
      if (bd) parent.append(this.creditRow(tr('Buildings', 'Byggingar'), `${bd.attribution} (${bd.downloaded})`, bd.url, bd.license, bd.licenseUrl));
      const photos = [...(bd?.imagery ?? []), ...(m.trees?.imagery ?? [])].filter((im, i, all) => all.findIndex((o) => o.attribution === im.attribution) === i);
      for (const im of photos) parent.append(this.creditRow(tr('Roof colours and trees', 'Þakalitir og tré'), im.attribution, im.url, im.license, im.licenseUrl));
      const tw = m.trees;
      if (tw) parent.append(this.creditRow(tr('Mapped trees', 'Skráð tré'), `${tw.attribution} (${tw.downloaded})`, tw.url, tw.license, tw.licenseUrl));
      const gr = m.ground;
      if (gr) parent.append(this.creditRow(tr('Land use', 'Landnotkun'), `${gr.attribution} (${gr.downloaded})`, gr.url, gr.license, gr.licenseUrl));
      const pl = m.places;
      if (pl) parent.append(this.creditRow(tr('Place names', 'Örnefni'), `${pl.attribution} (${pl.downloaded})`, pl.url, pl.license, pl.licenseUrl));
      const ft = m.features;
      if (ft) parent.append(this.creditRow(tr('Street lamps', 'Ljósastaurar'), `${ft.attribution} (${ft.downloaded})`, ft.url, ft.license, ft.licenseUrl));
      for (const src of m.water?.sources ?? []) parent.append(this.creditRow(tr('Rivers and waterfalls', 'Ár og fossar'), `${src.attribution} (${src.downloaded})`, src.url, src.license, src.licenseUrl));
      const bg = m.bareGround;
      if (bg) parent.append(this.creditRow(tr('Ground under buildings and woods', 'Land undir byggingum og skógi'), `${bg.attribution} (${bg.downloaded})`, bg.url, bg.license, bg.licenseUrl));
      const ld = bg?.lidar;
      if (ld) parent.append(this.creditRow(tr('Ground survey', 'Landmæling'), ld.attribution, ld.url, ld.license, ld.licenseUrl));
    }
    const list = (title: string, items: Credit[]) => {
      if (!items.length) return;
      parent.append(el('h3', 'menu-section', title));
      for (const c of items) {
        const p = el('p', 'menu-credit');
        p.append(link(c.name, c.url), ` · ${tr(...c.detail)}`);
        parent.append(p);
      }
    };
    list(tr('Software', 'Hugbúnaður'), softwareCredits);
    list(tr('Models and sounds', 'Líkön og hljóð'), assetCredits);
    list(tr('Radio', 'Útvarp'), radioCredits);
  }
}

/** Speed unit for the current language and setting (used by the HUD). */
export const speedUnit = (units: 'kmh' | 'mph'): string => (units === 'mph' ? 'mph' : kmh());

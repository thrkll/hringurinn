import { App } from './app/App.ts';
import { config } from './config.ts';
import { controlHint } from './ui/controls.ts';
import { onLanguage, setLanguage, tr } from './ui/i18n.ts';
import { Menu } from './ui/Menu.ts';
import { SettingsStore } from './ui/settings.ts';

// Settings first: they decide the view distance, LOD and shader features the app is built with.
const settings = new SettingsStore();
settings.applyToConfig();
setLanguage(settings.values.language); // before the menu and HUD are built
const menu = new Menu(settings);
if (!config.ui.menu) menu.close();
const hint = () => (document.getElementById('controls')!.textContent = controlHint());
hint();
onLanguage(hint);

const canvas = document.getElementById('view') as HTMLCanvasElement;
App.start(canvas, menu, settings).catch((err) => {
  console.error(err);
  const text = `${tr('Could not start', 'Ekki tókst að ræsa')}: ${err instanceof Error ? err.message : String(err)}`;
  menu.setNote(text);
  const status = document.getElementById('status');
  if (status) status.textContent = text;
});

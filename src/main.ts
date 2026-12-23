import { App } from './app/App.ts';
import { config } from './config.ts';
import { controlHint } from './ui/controls.ts';
import { Menu } from './ui/Menu.ts';
import { SettingsStore } from './ui/settings.ts';

// Settings first: they decide the view distance, LOD and shader features the app is built with.
const settings = new SettingsStore();
settings.applyToConfig();
const menu = new Menu(settings);
if (!config.ui.menu) menu.close();
document.getElementById('controls')!.textContent = controlHint();

const canvas = document.getElementById('view') as HTMLCanvasElement;
App.start(canvas, menu, settings).catch((err) => {
  console.error(err);
  const text = `Could not start: ${err instanceof Error ? err.message : String(err)}`;
  menu.setNote(text);
  const status = document.getElementById('status');
  if (status) status.textContent = text;
});

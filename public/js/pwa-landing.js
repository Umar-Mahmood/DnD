// Landing page part of F-053: service worker, update banner and an "Install app"
// link in the header when the browser offers installation.
import { registerServiceWorker, showUpdateBanner, onInstallable, isStandalone } from './pwa-register.js';

registerServiceWorker({ onUpdate: (apply) => showUpdateBanner(apply) });

onInstallable((prompt) => {
  if (isStandalone() || document.querySelector('.pwa-install')) return;
  const nav = document.querySelector('.landing-nav');
  if (!nav) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pwa-install';
  btn.textContent = 'Install app';
  btn.title = 'Install Rollhaven as an app on this device';
  btn.addEventListener('click', async () => {
    const outcome = await prompt();
    if (outcome === 'accepted') btn.remove();
  });
  nav.prepend(btn);
});
window.addEventListener('appinstalled', () => document.querySelector('.pwa-install')?.remove());

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import './ui/styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Élément #root introuvable.');
createRoot(root).render(<StrictMode><App /></StrictMode>);

import { Capacitor } from '@capacitor/core';

if ('serviceWorker' in navigator && import.meta.env.PROD && !Capacitor.isNativePlatform()) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => { /* PWA optionnelle */ });
  });
}

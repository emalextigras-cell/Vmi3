import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import './ui/styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Élément #root introuvable.');
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <main className="app">
        <h1>VMI3</h1>
        <p className="error">Erreur inattendue : {this.state.error.message}</p>
        <p>Si elle revient à chaque ouverture, les données locales sont
          peut-être corrompues. Effacer les données du site/de l'application
          repartira proprement (historique à retélécharger).</p>
        <button type="button" onClick={() => window.location.reload()}>Recharger</button>
      </main>
    );
  }
}

createRoot(root).render(<StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>);

import { Capacitor } from '@capacitor/core';

if ('serviceWorker' in navigator && import.meta.env.PROD && !Capacitor.isNativePlatform()) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => { /* PWA optionnelle */ });
  });
}

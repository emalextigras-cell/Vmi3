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
        <p>Ne pas effacer les données tout de suite : l’historique local
          peut être la seule copie complète. Recharge d’abord. Si elle
          revient à chaque ouverture, garde l’application telle quelle et
          signale le message exact avant toute suppression, pour vérifier
          qu’une sauvegarde hors téléphone existe.</p>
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

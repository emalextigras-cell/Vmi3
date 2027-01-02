import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string): string => readFileSync(
  new URL(path, import.meta.url), 'utf8');

describe('branchement App des seuils', () => {
  it('App est la source canonique, Analyses, Graphiques, rapport et sauvegarde la lisent', () => {
    const app = source('./App.tsx');
    const analyses = source('./tabs/AnalysesTab.tsx');
    const regulation = source('./tabs/RegulationSection.tsx');
    const graphiques = source('./tabs/GraphiquesTab.tsx');
    const donnees = source('./tabs/DonneesTab.tsx');

    expect(app).toMatch(
      /<AnalysesTab[\s\S]*?thresholds=\{thresholds\}[\s\S]*?onThresholdsChange=\{applyThresholds\}/);
    expect(app).toMatch(/<GraphiquesTab[\s\S]*?thresholds=\{thresholds\}/);
    expect(app).toMatch(/<DonneesTab[\s\S]*?thresholds=\{thresholds\}/);
    expect(analyses).toMatch(
      /<RegulationSection[\s\S]*?thresholds=\{thresholds\}[\s\S]*?onThresholdsChange=\{onThresholdsChange\}/);
    // Aucune relecture du stockage local hors chargement initial d'App :
    // un échec d'écriture ne doit pas faire diverger les écrans.
    expect(graphiques).not.toContain('loadThresholds');
    expect(donnees).not.toContain('loadThresholds');
    expect(regulation).not.toContain('loadThresholds');
    expect(app).not.toContain('thresholds: loadThresholds()');
    expect(app).toContain('thresholds,');
    // Échec de persistance dit, en session comme en restauration.
    expect(regulation).toContain('NON enregistrés durablement');
    expect(regulation).toContain('NON enregistré durablement');
    expect(app).toContain('NON enregistré(s) durablement');
  });
});

describe('corrections lot 3 à publier', () => {
  it('Accueil affiche les relevés écartés par le plancher', () => {
    const app = source('./App.tsx');
    const accueil = source('./tabs/AccueilTab.tsx');
    expect(app).toMatch(/<AccueilTab[\s\S]*?floorExcluded=\{floored\.excludedCount\}/);
    expect(accueil).toContain('antérieur(s) au plancher d’analyse exclu(s)');
  });

  it('CSV brut désactivé pendant transfert, opération et chargement', () => {
    const historique = source('./tabs/HistoriqueTab.tsx');
    expect(historique).toContain("history.status === 'downloading'");
    expect(historique).toMatch(/disabled=\{storedRows\.length === 0 \|\| history\.status === 'downloading'\s*\|\| dataBusy \|\| history\.storageState === 'loading'\}[\s\S]*?Exporter CSV brut/);
  });

  it('onglets rattachés à l’unique panneau monté, clavier conservé', () => {
    const app = source('./App.tsx');
    expect(app).toContain('aria-controls="panel-main"');
    expect(app).toContain('id="panel-main"');
    expect(app).not.toContain('aria-controls={`panel-$' + '{t.id}`}');
    expect(app).toContain("event.key === 'ArrowRight'");
    expect(app).toContain("event.key === 'ArrowLeft'");
    expect(app).toContain("event.key === 'Home'");
    expect(app).toContain("event.key === 'End'");
  });

  it('aucun faux vide pendant le chargement local initial', () => {
    const app = source('./App.tsx');
    expect(app).toContain('const dataLoading = !dataLoaded');
    for (const path of [
      './tabs/AccueilTab.tsx', './tabs/GraphiquesTab.tsx',
      './tabs/AnalysesTab.tsx', './tabs/DonneesTab.tsx',
    ]) {
      expect(source(path)).toContain('dataLoading');
    }
    expect(source('./tabs/AccueilTab.tsx'))
      .toContain('hasData === false && !dataLoading');
    expect(source('./tabs/AccueilTab.tsx'))
      .toContain('Chargement des données locales…');
    expect(source('./tabs/DonneesTab.tsx')).toContain('!dataLoading && !overview');
  });

  it('diagnostic hebdomadaire nommé par ses deux fenêtres', () => {
    const analyses = source('./tabs/AnalysesTab.tsx');
    expect(analyses).toContain('deux fenêtres de sept jours ancrées au dernier relevé');
    expect(analyses).not.toContain('tout l’historique après plancher');
  });

  it('rapport régénéré au moment de l’export, âge non figé', () => {
    const donnees = source('./tabs/DonneesTab.tsx');
    expect(donnees).toContain('content: makeHumanReport(Date.now())');
    expect(donnees).not.toContain('content: humanReport,');
  });
});

describe('lot usage : identité, compteurs et chargement', () => {
  it('nuage : sélection exacte, jamais le point affiché le plus proche', () => {
    const charts = source('./Charts.tsx');
    expect(charts).toContain(
      'model.shown.find((candidate) => candidate.index === selectedIndex)');
    expect(charts).not.toMatch(
      /const selection = model !== null && selectedIndex !== null\s*\? selectScatterPoint/);
    expect(charts).toContain('SCATTER_TOUCH_RADIUS');
    expect(charts).toContain('point(s) éligible(s)');
    expect(charts).not.toContain('relevé(s), valeurs suspectes exclues');
  });

  it('temporel : curseur exact, dernier point cerclé, compteur d’échantillon', () => {
    const charts = source('./Charts.tsx');
    expect(charts).toContain('model.times.includes(cursorT)');
    expect(charts).toContain('lastDot');
    expect(charts).toContain('points dessinés sur');
    expect(charts).toContain(
      'deterministicShownTimePoints(s.points, TIME_CHART_MAX_SHOWN, breakMs)');
  });

  it('Accueil : ni compteurs de période ni constats pendant le chargement', () => {
    const accueil = source('./tabs/AccueilTab.tsx');
    expect(accueil).toContain('{periodText && !dataLoading && (');
    expect(accueil).toContain('{!dataLoading && hourly?.some');
    expect(accueil).toContain('{!dataLoading && daily && daily.length > 0 && (');
    expect(accueil).toMatch(/\{!dataLoading && \(\s*<details className="fold">/);
  });

  it('Données : compteurs masqués et actions bloquées pendant le chargement', () => {
    const donnees = source('./tabs/DonneesTab.tsx');
    expect(donnees).toContain(
      'const dataDisabled = dataBusy || !dataReady || dataLoading === true;');
    expect(donnees).toContain('|| dataLoading === true;');
    expect(donnees).toContain('plutôt que des zéros provisoires');
    expect(donnees).toContain(
      "{!dataLoading && historyRetentionLevel(storedRows.length) !== 'ok' && (");
    expect(donnees).toContain('disabled={dataBusy || dataLoading}');
  });
});

describe('suites audit 02/01/2027 : météo premier plan', () => {
  it('rechargement borné branché, échec sans écrasement', () => {
    const app = source('./App.tsx');
    expect(app).toContain('shouldRefreshForecast(');
    expect(app).toContain("document.addEventListener('visibilitychange', refresh)");
    expect(app).toContain('if (result !== null) { forecastRef.current = result; setForecast(result); }');
    expect(source('./tabs/RegulationSection.tsx'))
      .toContain('rechargée au retour au premier plan si elle a plus de 3 h');
  });
});

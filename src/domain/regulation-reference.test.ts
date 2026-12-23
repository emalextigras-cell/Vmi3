import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { evaluateMode2, simulateMode2, type Mode2Config, type Mode2State } from './mode2-rule';
import { writeFileSync } from 'node:fs';

// Rejeu de référence avant découpage de regulation.ts (23/12/2026).
// Grille déterministe couvrant bornes entrée/sortie, nuit, durées.
// Après découpage, l'empreinte des verdicts doit être identique.
const config: Mode2Config = {
  salonExitTempC: 19, outdoorExitTempC: 5, salonRhAlertPct: 65,
  incomingSaturationRhPct: 95, mode3DeltaHa: 2.5,
};

describe('rejeu de référence verdicts mode 2', () => {
  it('empreinte stable sur grille de bornes', () => {
    const verdicts: string[] = [];
    const base = new Date(2026, 11, 14, 0, 0).getTime();
    for (const hour of [0, 5, 6, 10, 15, 19, 21, 22, 23]) {
      for (const salonTempC of [18, 19, 19.5, 20.5, 22]) {
        for (const salonRhPct of [40, 45, 49.99, 50, 55, 66]) {
          for (const incomingTempC of [4.99, 5, 5.99, 6, 9]) {
            for (const deltaHa of [0.2, 0.5, 1, 1.35, 2.3]) {
              for (const phase of ['mode1', 'mode2', 'pause'] as const) {
              for (const ageMin of [30, 59, 60, 61, 239, 240, 241]) {
                const state: Mode2State = { phase, since: base + hour * 3_600_000 - ageMin * 60_000 };
                const d = evaluateMode2(state, {
                  t: base + hour * 3_600_000, salonTempC, salonRhPct,
                  incomingTempC, incomingRhPct: 80, deltaHa, seasonCode: 1,
                }, config);
                verdicts.push(`${hour}|${salonTempC}|${salonRhPct}|${incomingTempC}|${deltaHa}|${phase}|${ageMin}|${d.action}|${d.mode}`);
              }
              }
            }
          }
        }
      }
    }
    expect(verdicts.length).toBe(9 * 5 * 6 * 5 * 5 * 3 * 7);
    if (process.env.VMI3_EXPORT_VERDICTS) writeFileSync(process.env.VMI3_EXPORT_VERDICTS, `${verdicts.join('\n')}\n`);
    const hash = createHash('sha256').update(verdicts.join('\n')).digest('hex');
    // Empreinte figée le 23/12/2026 avant tout découpage.
    expect(hash).toBe(REFERENCE_HASH);
  });
});
const REFERENCE_HASH = 'c1f41d681ba0319f25b1abb557680c27755d2d6854ba398e8e5e06f3ac970b25';

describe('rejeu en séquence, état porté', () => {
  it('une semaine horaire, chaque verdict dépend du précédent', () => {
    const base = new Date(2026, 11, 7, 0, 0).getTime();
    const samples = Array.from({ length: 168 }, (_, i) => {
      const hour = i % 24;
      const wave = Math.sin(i / 9);
      return {
        t: base + i * 3_600_000,
        salonTempC: 20 + wave,
        salonRhPct: 52 + 8 * Math.sin(i / 5),
        incomingTempC: 7 + 3 * Math.cos(i / 11),
        incomingRhPct: 80,
        deltaHa: 1.4 + wave,
        seasonCode: 1,
      };
    });
    const decisions = simulateMode2(samples, config);
    const lines = decisions.map((d, i) => `${i}|${d.action}|${d.mode}|${d.nextState.phase}`);
    if (process.env.VMI3_EXPORT_VERDICTS) {
      writeFileSync(`${process.env.VMI3_EXPORT_VERDICTS}.sequence`, `${lines.join('\n')}\n`);
    }
    const hash = createHash('sha256').update(lines.join('\n')).digest('hex');
    expect(hash).toBe(SEQUENCE_HASH);
  });
});
const SEQUENCE_HASH = 'efe650e556aa1314cf707814f100fdb28b1914463619b0c59871ac2e1bff1f6d';

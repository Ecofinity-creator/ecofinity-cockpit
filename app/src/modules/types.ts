import type { ReactNode } from 'react';
import type { Role } from '../core/auth';

/**
 * Een module = één functie van de app (Herstellingen, Uitleningen, later Interventies, Kanban, …).
 * Nieuwe functie toevoegen: map onder src/modules/ met een index.ts die een AppModule exporteert,
 * en die toevoegen aan de lijst in src/modules/index.ts. De rest (menu, tegels, routes) volgt vanzelf.
 */
export interface AppRoute { path: string; render: (params: Record<string, string>) => ReactNode }
export interface AppModule {
  id: string;
  label: string;
  /** Korte naam voor de menubalk onderaan (anders label). */
  short?: string;
  icon: string;
  description: string;
  /** Wie ziet deze module? Leeg = iedereen die aangemeld is. */
  roles?: Role[];
  /** Startpagina van de module (tegel en menu). */
  home: string;
  routes: AppRoute[];
  /** Optioneel: getal op de tegel (bv. aantal te laat). */
  badge?: () => Promise<{ count: number; tone: 'orange' | 'red' } | null>;
}

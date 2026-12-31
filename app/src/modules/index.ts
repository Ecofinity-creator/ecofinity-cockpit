import type { Role } from '../core/auth';
import type { AppModule } from './types';
import herstellingen from './herstellingen';
import retours from './retours';
import uitleningen from './uitleningen';
import bestellen from './bestellen';
import werf from './werf';
import punten from './punten';
import werkjes from './werkjes';
import handleidingen from './handleidingen';
import interventies from './interventies';
import werkbonnen from './werkbonnen';
import agenda from './agenda';

/** Alle modules, in de volgorde van het menu. */
export const MODULES: AppModule[] = [agenda, werf, werkbonnen, interventies, punten, werkjes, herstellingen, retours, uitleningen, bestellen, handleidingen];

export const visibleModules = (role: Role | undefined): AppModule[] =>
  MODULES.filter((m) => !m.roles || !m.roles.length || (role && m.roles.includes(role)));

import { createElement } from 'react';
import type { AppModule } from '../types';
import { PointsHome } from './PointsHome';
import { PointNew } from './PointNew';
import { CustomerPoints } from './CustomerPoints';
import { getOverview } from './api';

const punten: AppModule = {
  id: 'punten',
  label: 'Open punten',
  short: 'Punten',
  icon: '📌',
  description: 'Losse eindjes bij klanten: noteren en afvinken bij het volgende bezoek',
  home: '/punten',
  routes: [
    { path: '/punten', render: () => createElement(PointsHome) },
    { path: '/punten/nieuw', render: () => createElement(PointNew) },
    { path: '/punten/klant/:key', render: (p) => createElement(CustomerPoints, { customerKey: p.key }) },
  ],
  // aantal klanten met punten die vandaag of morgen bezocht worden
  badge: async () => {
    const o = await getOverview();
    return o.soon.length ? { count: o.soon.length, tone: 'orange' } : null;
  },
};
export default punten;

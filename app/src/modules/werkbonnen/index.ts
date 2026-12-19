import { createElement } from 'react';
import type { AppModule } from '../types';
import { WbList } from './WbList';
import { WbEvent } from './WbEvent';
import { VrEvent } from './VrEvent';
import { myAppointments } from './api';
import { todayIso } from '../../core/format';

const werkbonnen: AppModule = {
  id: 'werkbonnen',
  label: 'Werkbonnen & verslagen',
  short: 'Werkbon',
  icon: '📝',
  description: 'Bezoek = bezoeksverslag, werk = werkbon (uren, materiaal, foto\'s, handtekening) + LMRA',
  home: '/werkbonnen',
  routes: [
    { path: '/werkbonnen', render: () => createElement(WbList) },
    { path: '/werkbonnen/afspraak/:eventId', render: (p) => createElement(WbEvent, { eventId: p.eventId }) },
    { path: '/verslagen/afspraak/:eventId', render: (p) => createElement(VrEvent, { eventId: p.eventId }) },
  ],
  // afgelopen afspraken (bezoek/werk) zonder verplicht verslag
  badge: async () => {
    const t = todayIso();
    const n = (await myAppointments()).filter((a) => a.date <= t && !a.interventionId && (a.visitType ? a.reportMissing : !a.workOrderId)).length;
    return n ? { count: n, tone: 'orange' } : null;
  },
};
export default werkbonnen;

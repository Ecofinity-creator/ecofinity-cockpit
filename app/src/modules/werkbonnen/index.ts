import { createElement } from 'react';
import type { AppModule } from '../types';
import { WbList } from './WbList';
import { WbEvent } from './WbEvent';
import { myAppointments } from './api';
import { todayIso } from '../../core/format';

const werkbonnen: AppModule = {
  id: 'werkbonnen',
  label: 'Werkbonnen',
  short: 'Werkbon',
  icon: '📝',
  description: 'Werkbon bij een afspraak uit de Planning: uren, materiaal, foto\'s en handtekening',
  home: '/werkbonnen',
  routes: [
    { path: '/werkbonnen', render: () => createElement(WbList) },
    { path: '/werkbonnen/afspraak/:eventId', render: (p) => createElement(WbEvent, { eventId: p.eventId }) },
  ],
  // afspraken van vandaag en eerder zonder werkbon
  badge: async () => {
    const t = todayIso();
    const n = (await myAppointments()).filter((a) => a.date <= t && !a.workOrderId && !a.interventionId).length;
    return n ? { count: n, tone: 'orange' } : null;
  },
};
export default werkbonnen;

import { createElement } from 'react';
import type { AppModule } from '../types';
import { listReturns, returnConfig } from './api';
import { ReturnList } from './ReturnList';
import { ReturnNew } from './ReturnNew';
import { ReturnDetail } from './ReturnDetail';

const retours: AppModule = {
  id: 'retours',
  label: 'Retours',
  icon: '📦',
  description: 'Retour naar leverancier: ingeven, ophaling en vervangtoestel registreren',
  home: '/retours',
  routes: [
    { path: '/retours', render: () => createElement(ReturnList) },
    { path: '/retours/nieuw', render: () => createElement(ReturnNew) },
    { path: '/retours/:id', render: (p) => createElement(ReturnDetail, { id: Number(p.id) }) },
  ],
  badge: async () => {
    const [items, cfg] = await Promise.all([listReturns(), returnConfig().catch(() => ({ config: { reminderAfterDays: 21, pickupWarnDays: 7 } }))]);
    const days = (d: string | null) => (d ? (Date.now() - new Date(d).getTime()) / 864e5 : 0);
    const late = items.filter((r) => (r.status === 'opgehaald' && days(r.picked_up_at) >= cfg.config.reminderAfterDays)).length;
    const toPickUp = items.filter((r) => r.status === 'aangemeld').length;
    return late ? { count: late, tone: 'red' } : toPickUp ? { count: toPickUp, tone: 'orange' } : null;
  },
};
export default retours;

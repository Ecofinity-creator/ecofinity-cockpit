import { createElement } from 'react';
import type { AppModule } from '../types';
import { listRepairs, repairConfig } from './api';
import { RepairList } from './RepairList';
import { RepairNew } from './RepairNew';
import { RepairDetail } from './RepairDetail';

const herstellingen: AppModule = {
  id: 'herstellingen',
  label: 'Herstellingen',
  icon: '🔧',
  description: 'Defect toestel ingeven, foto\'s, opvolgen tot het terug is',
  home: '/herstellingen',
  routes: [
    { path: '/herstellingen', render: () => createElement(RepairList) },
    { path: '/herstellingen/nieuw', render: () => createElement(RepairNew) },
    { path: '/herstellingen/:id', render: (p) => createElement(RepairDetail, { id: Number(p.id) }) },
  ],
  badge: async () => {
    const [items, cfg] = await Promise.all([listRepairs(), repairConfig().catch(() => ({ config: { reminderAfterDays: 14 } }))]);
    const late = items.filter((r) => r.status === 'bij_hersteller' && r.sent_at && (Date.now() - new Date(r.sent_at).getTime()) / 864e5 >= cfg.config.reminderAfterDays).length;
    return late ? { count: late, tone: 'red' } : items.length ? { count: items.length, tone: 'orange' } : null;
  },
};
export default herstellingen;

import { createElement } from 'react';
import type { AppModule } from '../types';
import { IvList } from './IvList';
import { IvDetail } from './IvDetail';
import { myInterventions } from './api';

const interventies: AppModule = {
  id: 'interventies',
  label: 'Interventies',
  short: 'Interv.',
  icon: '🚨',
  description: 'Dringende tussenkomsten bij klanten: werkbon met foto\'s en handtekening',
  home: '/interventies',
  routes: [
    { path: '/interventies', render: () => createElement(IvList) },
    { path: '/interventies/:id', render: (p) => createElement(IvDetail, { id: Number(p.id) }) },
  ],
  badge: async () => {
    const open = (await myInterventions()).filter((i) => ['open', 'ingepland'].includes(i.status));
    const urgent = open.filter((i) => i.urgency === 'dringend' && !i.planned_date).length;
    return urgent ? { count: urgent, tone: 'red' } : open.length ? { count: open.length, tone: 'orange' } : null;
  },
};
export default interventies;

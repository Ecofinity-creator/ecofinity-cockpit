import { createElement } from 'react';
import type { AppModule } from '../types';
import { LmraList } from './LmraList';
import { LmraNew } from './LmraNew';
import { outboxItems } from '../../core/outbox';

const werf: AppModule = {
  id: 'werf',
  label: 'Werf',
  icon: '🦺',
  description: 'Risicoanalyse (LMRA) bij aankomst op de werf',
  home: '/werf',
  routes: [
    { path: '/werf', render: () => createElement(LmraList) },
    { path: '/werf/nieuw', render: () => createElement(LmraNew) },
  ],
  badge: async () => {
    const n = (await outboxItems()).filter((x) => x.path === '/api/werk/lmra').length;
    return n ? { count: n, tone: 'orange' } : null;
  },
};
export default werf;

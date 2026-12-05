import { createElement } from 'react';
import type { AppModule } from '../types';
import { counts } from './api';
import { ReorderList } from './ReorderList';
import { ReorderNew } from './ReorderNew';
import { ReorderDetail } from './ReorderDetail';

const bestellen: AppModule = {
  id: 'bestellen',
  label: 'Bestellen',
  icon: '🛒',
  description: 'Laatste uit het rek genomen? Meld het met een foto',
  home: '/bestellen',
  routes: [
    { path: '/bestellen', render: () => createElement(ReorderList) },
    { path: '/bestellen/nieuw', render: () => createElement(ReorderNew) },
    { path: '/bestellen/:id', render: (p) => createElement(ReorderDetail, { id: Number(p.id) }) },
  ],
  badge: async () => {
    const c = await counts();
    return c.te_bestellen ? { count: c.te_bestellen, tone: 'orange' } : null;
  },
};
export default bestellen;

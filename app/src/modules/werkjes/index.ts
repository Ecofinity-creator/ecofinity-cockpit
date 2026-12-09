import { createElement } from 'react';
import type { AppModule } from '../types';
import { ChoreList } from './ChoreList';
import { myChores } from './api';

const werkjes: AppModule = {
  id: 'werkjes',
  label: 'Losse werkjes',
  short: 'Werkjes',
  icon: '🧰',
  description: 'Kleine klussen bij klanten voor als er eens tijd is (supervisors zien ze allemaal)',
  home: '/werkjes',
  routes: [{ path: '/werkjes', render: () => createElement(ChoreList) }],
  badge: async () => {
    const n = (await myChores()).filter((c) => c.status === 'open').length;
    return n ? { count: n, tone: 'orange' } : null;
  },
};
export default werkjes;

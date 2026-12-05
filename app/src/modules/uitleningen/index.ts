import { createElement } from 'react';
import type { AppModule } from '../types';
import { listLoans, loanState } from './api';
import { LoanList } from './LoanList';
import { LoanNew } from './LoanNew';
import { LoanDetail } from './LoanDetail';

const uitleningen: AppModule = {
  id: 'uitleningen',
  label: 'Uitleningen',
  icon: '📦',
  description: 'Materiaal uitlenen aan klanten en terugnemen, met foto\'s',
  home: '/uitleningen',
  routes: [
    { path: '/uitleningen', render: () => createElement(LoanList) },
    { path: '/uitleningen/nieuw', render: () => createElement(LoanNew) },
    { path: '/uitleningen/:id', render: (p) => createElement(LoanDetail, { id: Number(p.id) }) },
  ],
  badge: async () => {
    const items = await listLoans();
    const late = items.filter((l) => loanState(l) === 'late').length;
    return late ? { count: late, tone: 'red' } : items.length ? { count: items.length, tone: 'orange' } : null;
  },
};
export default uitleningen;

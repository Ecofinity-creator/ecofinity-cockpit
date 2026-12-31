import { createElement } from 'react';
import type { AppModule } from '../types';
import { Agenda } from './Agenda';

const agenda: AppModule = {
  id: 'agenda',
  label: 'Agenda',
  icon: '📅',
  description: 'Je afspraken van de komende drie weken, met het materiaal om klaar te zetten',
  home: '/agenda',
  routes: [{ path: '/agenda', render: () => createElement(Agenda) }],
};
export default agenda;

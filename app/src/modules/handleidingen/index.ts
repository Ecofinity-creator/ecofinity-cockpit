import { createElement } from 'react';
import type { AppModule } from '../types';
import { ManualFolder, ManualsHome } from './Manuals';

const handleidingen: AppModule = {
  id: 'handleidingen',
  label: 'Handleidingen',
  short: 'Docs',
  icon: '📘',
  description: 'Handleidingen en veiligheidssteekkaarten van toestellen en materiaal',
  home: '/handleidingen',
  routes: [
    { path: '/handleidingen', render: () => createElement(ManualsHome) },
    { path: '/handleiding/:id', render: (p) => createElement(ManualFolder, { id: p.id }) },
  ],
};
export default handleidingen;

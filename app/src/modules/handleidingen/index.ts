import { createElement } from 'react';
import type { AppModule } from '../types';
import { ManualFolder, ManualsHome } from './Manuals';
import { MachinesHome, MachineType, MachineUnit } from './Machines';

const handleidingen: AppModule = {
  id: 'handleidingen',
  label: 'Handleidingen',
  short: 'Docs',
  icon: '📘',
  description: 'Handleidingen, veiligheidskaarten en de vaste plaats van onze machines',
  home: '/handleidingen',
  routes: [
    { path: '/handleidingen', render: () => createElement(ManualsHome) },
    { path: '/handleiding/:id', render: (p) => createElement(ManualFolder, { id: p.id }) },
    { path: '/machines', render: () => createElement(MachinesHome) },
    { path: '/machine/:id', render: (p) => createElement(MachineUnit, { id: p.id }) },
    { path: '/machinetype/:id', render: (p) => createElement(MachineType, { id: p.id }) },
  ],
};
export default handleidingen;

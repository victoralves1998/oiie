import { hydrateIcons, icon } from './icons.js';

const target = document.getElementById('notFoundIcon');
if (target) target.innerHTML = icon('link-off', 26);
hydrateIcons();

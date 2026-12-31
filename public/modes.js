// Time controls by name, in the order of the queue buttons: a row each for slow games, blitz and bullet.
export const MODES = {
  '10+0': 'Classic 10', '20+0': 'Rapid 20', '30+0': 'Rapid 30',
  '3+0': 'Blitz 3', '3+2': 'Blitz 3+2', '5+0': 'Blitz 5',
  '1+0': 'Bullet 1', '1+1': 'Bullet 1+1', '2+1': 'Bullet 2+1',
};
export const modeName = (label) => MODES[label] || label;

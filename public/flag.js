// Country flags, used next to players and in the rankings. The pictures in /flags are from
// flag-icons (MIT). The country's name is the label, shown on hover.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let names = null;
try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { /* the code is the label */ }

export function countryName(code) {
  if (!/^[A-Za-z]{2}$/.test(code || '')) return '';
  try { return names?.of(code.toUpperCase()) || code.toUpperCase(); } catch { return code.toUpperCase(); }
}

// Without a label when the country's name already stands next to the flag.
export function flagHtml(code, { label = true } = {}) {
  const name = countryName(code);
  return name ? `<img class="flag" src="/flags/${code.toLowerCase()}.svg" ${label ? `alt="${esc(name)}" title="${esc(name)}"` : 'alt=""'}>` : '';
}

// A code without a picture shows nothing. Image errors do not bubble, so listen on the way down.
document.addEventListener('error', (e) => {
  if (e.target instanceof HTMLImageElement && e.target.classList.contains('flag')) e.target.hidden = true;
}, true);

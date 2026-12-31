// Tooltips, for everything with a title or a data-tip. An element with data-own-tip places its own.
let tip = document.getElementById('tip');
if (!tip) {
  tip = document.createElement('div');
  tip.id = 'tip';
  tip.className = 'tip';
  tip.setAttribute('role', 'tooltip');
  document.body.append(tip);
}

// A page can put the labels in its own words. An empty text shows nothing.
let tipText = (text) => text;
export function setTipText(fn) { tipText = fn; }

export function tipAt(raw, x, y) {
  const text = tipText(raw);
  if (!text) { hideTip(); return; }
  tip.textContent = text;
  // Wrapped text leaves the box as wide as it may get, so it is set to the longest line.
  tip.style.width = '';
  const lines = document.createRange();
  lines.selectNodeContents(tip);
  const pad = getComputedStyle(tip);
  tip.style.width = `${Math.ceil(lines.getBoundingClientRect().width + parseFloat(pad.paddingLeft) + parseFloat(pad.paddingRight)) + 1}px`;
  tip.classList.toggle('rows', text.includes('\n'));
  tip.classList.add('on');
  const half = tip.offsetWidth / 2 + 8;
  const above = y - tip.offsetHeight - 8 > 0;
  tip.style.left = `${Math.max(half, Math.min(innerWidth - half, x))}px`;
  tip.style.top = `${above ? y - tip.offsetHeight - 6 : y + 34}px`;
}
export function hideTip() { tip.classList.remove('on'); }
function tipFor(e) {
  const el = e.target.closest?.('[title], [data-tip]');
  if (!el) { if (!e.target.closest?.('[data-own-tip]')) hideTip(); return; }
  // Browser tooltips are swapped for this one.
  if (el.title) { el.dataset.tip = el.title; el.removeAttribute('title'); }
  if (!el.dataset.tip || (e.type === 'focusin' && !el.matches(':focus-visible'))) return;
  // A label that only repeats the text says nothing new, unless the text is cut off.
  if (tipText(el.dataset.tip) === el.textContent.trim() && el.scrollWidth <= el.clientWidth) { hideTip(); return; }
  const r = el.getBoundingClientRect();
  tipAt(el.dataset.tip, r.left + r.width / 2, r.top);
}
document.addEventListener('pointerover', tipFor);
document.addEventListener('focusin', tipFor);
document.addEventListener('focusout', hideTip);
document.addEventListener('pointerdown', hideTip);

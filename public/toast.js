// The short message at the bottom of the page.
let timer = null;

function box() {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.append(el);
  }
  return el;
}
box();

export function toast(text, isError = false) {
  const el = box();
  el.textContent = text;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(timer);
  timer = setTimeout(() => el.classList.remove('show'), isError ? 3200 : 2400);
}

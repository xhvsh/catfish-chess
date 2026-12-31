// Small shared helper for account profile pictures. Avatar URLs come from Firestore
// (users.avatarUrl): uploaded Storage images for guests and Google/Facebook photos for
// signed-in accounts. When there is no URL, or the image fails to load, a letter badge is
// shown instead so a row never looks broken.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function initialOf(name) {
  const s = String(name ?? '').trim();
  return (Array.from(s)[0] || '?').toUpperCase();
}

export function avatarHtml(url, name, cls = 'account-avatar') {
  const initial = initialOf(name);
  const src = String(url || '').trim();
  if (!/^https?:\/\//i.test(src)) {
    return `<span class="${cls} avatar-fallback" aria-hidden="true">${esc(initial)}</span>`;
  }
  return `<img class="${cls} avatar-img" src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-initial="${esc(initial)}">`;
}

let installed = false;

export function installAvatarFallback() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  // Image error events do not bubble, so listen in the capture phase.
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('avatar-img')) return;
    const span = document.createElement('span');
    span.className = img.className.replace(/\bavatar-img\b/, 'avatar-fallback');
    span.setAttribute('aria-hidden', 'true');
    span.textContent = img.dataset.initial || '?';
    img.replaceWith(span);
  }, true);
}

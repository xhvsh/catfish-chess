// Whether a click closes the pop-up: on a close button, or beside the pop-up. A drag that starts
// inside, such as selecting text, also ends in a click on the dialog, so the press must start beside it too.
const beside = (e, dialog) => {
  if (e.target !== dialog) return false;
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};

let pressed = null; // the pop-up the last press was beside
document.addEventListener('pointerdown', (e) => {
  pressed = e.target instanceof HTMLDialogElement && beside(e, e.target) ? e.target : null;
}, true);

export function closesDialog(e, dialog) {
  return !!e.target.closest('[data-close]') || (pressed === dialog && beside(e, dialog));
}

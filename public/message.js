// The messages of a chat, used next to the board and on the Chats page. Own messages can be edited
// and deleted while the chat is open.

const PEN = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M5 19l1-4L16 5l3 3L9 18z"/></svg>';
const BIN = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M5 7h14M10 7V4.500h4V7M7 7l1 12.500h8L17 7"/></svg>';

const CHECK = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M5 12.500l4.500 4.500L19 7.500"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

// The first press asks, the second one acts. A double click must not do both.
export function askFirst(button, question, act) {
  const idle = button.innerHTML;
  let since = 0;
  let timer = null;
  const calm = () => { clearTimeout(timer); since = 0; button.classList.remove('sure'); button.innerHTML = idle; };
  button.addEventListener('click', () => {
    if (!since) {
      since = Date.now();
      button.classList.add('sure');
      button.textContent = question;
      timer = setTimeout(calm, 4000);
    } else if (Date.now() - since > 500) { calm(); act(); }
  });
  button.addEventListener('blur', calm);
}

const drawn = new WeakMap(); // list -> [{ mine, text, node }]
const same = (a, b) => a.mine === b.mine && a.text === b.text;

// change(index, old, text) asks the server, text null deletes. Only what differs is drawn again.
export function drawMessages(list, messages, change) {
  const old = drawn.get(list) || [];
  let a = 0;
  while (a < old.length && a < messages.length && same(old[a], messages[a])) a++;
  let z = 0;
  while (z < old.length - a && z < messages.length - a && same(old[old.length - 1 - z], messages[messages.length - 1 - z])) z++;
  if (a + z === old.length && a + z === messages.length) return false;
  for (const o of old.slice(a, old.length - z)) o.node.remove();
  const after = z ? old[old.length - z].node : null;
  const fresh = messages.slice(a, messages.length - z).map((m) => {
    const item = { mine: m.mine, text: m.text };
    item.node = m.mine ? own(item, m, (text) => change(drawn.get(list).indexOf(item), item.text, text)) : bubble(m);
    list.insertBefore(item.node, after);
    return item;
  });
  drawn.set(list, [...old.slice(0, a), ...fresh, ...old.slice(old.length - z)]);
  return true;
}

function bubble(m) {
  const p = document.createElement('p');
  p.className = m.mine ? 'msg mine' : 'msg';
  p.textContent = m.text;
  if (m.at) p.title = new Date(m.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return p;
}

function own(item, m, change) {
  const row = document.createElement('div');
  row.className = 'msg-row';
  const p = bubble(m);
  const tools = document.createElement('span');
  tools.className = 'msg-tools';
  tools.innerHTML = `<button type="button" aria-label="Edit message" data-tip="Edit">${PEN}</button><button type="button" aria-label="Delete message" data-tip="Delete">${BIN}</button>`;
  row.append(tools, p);
  const [pen, bin] = tools.children;
  let busy = false;
  const ask = async (text) => {
    if (busy) return false;
    busy = true;
    row.classList.add('busy');
    const ok = await change(text);
    busy = false;
    row.classList.remove('busy');
    return ok;
  };

  // On a touch screen a tap on the message shows its buttons.
  p.addEventListener('click', () => {
    if (row.classList.contains('editing') || !matchMedia('(hover: none)').matches) return;
    const on = !row.classList.contains('on');
    row.parentElement?.querySelectorAll('.msg-row.on').forEach((r) => r.classList.remove('on'));
    row.classList.toggle('on', on);
  });

  askFirst(bin, 'Delete?', () => ask(null));

  // The message is edited in its own bubble, with a check and a cross in place of the two buttons.
  const editTools = document.createElement('span');
  editTools.className = 'msg-tools edit';
  editTools.innerHTML = `<button type="button" aria-label="Save" data-tip="Save">${CHECK}</button><button type="button" aria-label="Cancel" data-tip="Cancel">${CROSS}</button>`;
  editTools.addEventListener('mousedown', (e) => e.preventDefault()); // the text keeps the focus
  const done = () => {
    if (!row.classList.contains('editing')) return;
    row.classList.remove('editing', 'on');
    p.contentEditable = 'false';
    p.removeAttribute('role');
    p.removeAttribute('aria-label');
    p.textContent = item.text;
    editTools.replaceWith(tools);
  };
  const save = async () => {
    const text = p.textContent.replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (text === item.text || await ask(text)) done();
    else p.focus();
  };
  p.addEventListener('keydown', (e) => {
    if (!row.classList.contains('editing')) return;
    if (e.key === 'Escape') { e.stopPropagation(); done(); }
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(); }
  });
  p.addEventListener('blur', () => { if (!busy) done(); });
  editTools.children[0].addEventListener('click', save);
  editTools.children[1].addEventListener('click', done);
  pen.addEventListener('click', () => {
    row.classList.add('editing');
    tools.replaceWith(editTools);
    p.contentEditable = 'plaintext-only';
    p.setAttribute('role', 'textbox');
    p.setAttribute('aria-label', 'Edit message');
    p.focus();
    getSelection().selectAllChildren(p);
    getSelection().collapseToEnd();
  });
  return row;
}

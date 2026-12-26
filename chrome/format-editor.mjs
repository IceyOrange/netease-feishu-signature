// SPDX-License-Identifier: GPL-3.0-only

// The storage format stays compatible with existing preferences. The editor
// only displays ordinary text and atomic, named fields.
const labels = { title: '歌名', artist: '歌手' };

function field(key) {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.field = key;
  chip.textContent = labels[key];
  return chip;
}

export function showFormat(editor, value) {
  editor.replaceChildren();
  for (const part of value.split(/(\{title\}|\{artist\})/)) {
    if (!part) continue;
    const tag = part === '{title}' || part === '{artist}';
    editor.append(tag ? field(part.slice(1, -1)) : document.createTextNode(part));
  }
}

export function readFormat(editor) {
  return Array.from(editor.childNodes, node => {
    const key = node.dataset?.field;
    return Object.hasOwn(labels, key) ? '{' + key + '}' : node.textContent;
  }).join('');
}

export function setupEditor(editor, buttons) {
  let selection;
  const within = range => editor.contains(range.commonAncestorContainer);
  function remember() {
    const current = document.getSelection();
    if (current.rangeCount && within(current.getRangeAt(0))) selection = current.getRangeAt(0).cloneRange();
  }
  function insert(node) {
    const range = selection && within(selection) ? selection : document.createRange();
    if (!within(range)) {
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    editor.focus();
    range.deleteContents();
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    const current = document.getSelection();
    current.removeAllRanges();
    current.addRange(range);
    selection = range.cloneRange();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
  for (const event of ['keyup', 'pointerup', 'input', 'blur']) editor.addEventListener(event, remember);
  for (const [key, button] of Object.entries(buttons)) {
    button.addEventListener('click', () => insert(field(key)));
  }
  editor.addEventListener('beforeinput', event => {
    if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak' ||
        event.inputType.startsWith('format')) event.preventDefault();
  });
  // Never import rich HTML, pasted images or external links into extension UI.
  editor.addEventListener('paste', event => {
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain').replace(/[\r\n\t\u2028\u2029]+/g, ' ');
    if (text) {
      remember();
      insert(document.createTextNode(text));
    }
  });
  editor.addEventListener('drop', event => event.preventDefault());
  return value => {
    selection = null;
    showFormat(editor, value);
  };
}

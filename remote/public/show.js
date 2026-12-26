// Puts a freshly built view on the page by changing only what differs. What stays keeps its focus, scroll position, open
// state and selected text, and a click that began before an update still counts.

// Lives on the element itself, not in an attribute.
const OWN = ['onclick', 'onchange', 'oninput', 'onkeydown', 'ontoggle', 'key', 'line', 'replySource'];

// Nodes without a key take over from each other when they are of one kind: the first class names it, the others are its state.
const kind = (node) => node.nodeType === 1 ? node.nodeName + '.' + (node.getAttribute('class') ?? '').split(' ', 1)[0] : node.nodeName;

function update(old, next) {
  if (old.nodeType !== 1) {
    // Text that only grew is added to, so that a selection in it stays.
    if (next.data.startsWith(old.data)) {
      if (next.data.length > old.data.length) old.appendData(next.data.slice(old.data.length));
    } else old.data = next.data;
    return;
  }
  for (const { name, value } of [...next.attributes]) {
    if (old.getAttribute(name) === value) continue;
    // The security policy of the page refuses a style attribute, but not a style.
    if (name === 'style') old.style.cssText = value;
    // What the user opened or closed stays so.
    else if (name !== 'open' || old.nodeName !== 'DETAILS') old.setAttribute(name, value);
  }
  for (const { name } of [...old.attributes]) {
    if (!next.hasAttribute(name) && (name !== 'open' || old.nodeName !== 'DETAILS')) old.removeAttribute(name);
  }
  for (const name of OWN) if (old[name] !== next[name]) old[name] = next[name];
  // Its options move over in a moment, and the choice goes with them.
  const chosen = next.value;
  show(old, [...next.childNodes]);
  if (old.nodeName === 'SELECT' && old.value !== chosen) old.value = chosen;
}

/**
 * Makes `nodes` the children of `parent`. A node that is there already stays as it is. One with a `key` updates the child
 * with that key, one without a key updates the child in its place when both are of one kind.
 */
export function show(parent, nodes) {
  const stays = new Set(nodes.filter((node) => node.parentNode === parent));
  // A key names an element of one kind. Where a button takes the place of a text, it is another element.
  const wanted = new Map(nodes.filter((node) => node.key !== undefined).map((node) => [node.key, node.nodeName]));
  const named = new Map();
  for (const child of parent.childNodes) {
    if (child.key !== undefined && wanted.get(child.key) === child.nodeName && !stays.has(child)) named.set(child.key, child);
  }
  let at = parent.firstChild;
  const drop = () => {
    const gone = at;
    at = at.nextSibling;
    parent.removeChild(gone);
  };
  const needed = (child) => stays.has(child) || named.get(child.key) === child;
  for (const node of nodes) {
    let match = stays.has(node) ? node : node.key === undefined ? undefined : named.get(node.key);
    if (!match && node.key === undefined) {
      // The next child of this kind takes it. What stands before that one has no successor.
      let next = at;
      while (next && !needed(next) && (next.key !== undefined || kind(next) !== kind(node))) next = next.nextSibling;
      if (next && !needed(next)) match = next;
    }
    if (match) {
      while (at && at !== match && !needed(at)) drop();
      if (at === match) at = at.nextSibling;
      else parent.insertBefore(match, at);
      named.delete(match.key);
      if (match !== node) update(match, node);
    } else parent.insertBefore(node, at);
  }
  while (at) {
    // Something still needed never ends up here: every node above took its own.
    drop();
  }
}

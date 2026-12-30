// Tiny shared UI helpers. Keeps DOM plumbing out of the host/viewer logic.

export const $ = (id) => document.getElementById(id);

export function setIcon(button, iconId) {
  const use = button?.querySelector?.('use');
  if (!use) return;
  const href = `#${iconId}`;
  if (use.getAttribute('href') !== href) {
    use.setAttribute('href', href);
  }
}

export function inviteLink(code) {
  return `${location.origin}${location.pathname}${location.search}#${code}`;
}

export function sendMsg(conn, msg) {
  if (!conn || conn.open === false) return false;
  try {
    conn.send(msg);
    return true;
  } catch {
    return false;
  }
}

let toastTimer = null;
export function toast(message, duration = 2800) {
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  node.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-visible'), duration);
}

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

let labelTimers = new WeakMap();
export function flashLabel(node, text, ms = 1900) {
  if (!node) return;
  const original = node.dataset.originalLabel ?? node.textContent;
  node.dataset.originalLabel = original;
  node.textContent = text;
  clearTimeout(labelTimers.get(node));
  labelTimers.set(
    node,
    setTimeout(() => {
      node.textContent = node.dataset.originalLabel ?? original;
    }, ms),
  );
}

export function setPill(tone, text) {
  const pill = $('statusPill');
  const label = $('statusText');
  if (pill && pill.dataset.tone !== tone) pill.dataset.tone = tone;
  if (label && label.textContent !== text) label.textContent = text;
}

export function updateQualityText(node, text) {
  if (node && text && node.textContent !== text) node.textContent = text;
}

export function exitFullscreenIfAny() {
  if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
    document.exitFullscreen().catch(() => {});
  }
}

export function isFullscreen() {
  return Boolean(document.fullscreenElement);
}

export function peerErrorText(type) {
  switch (type) {
    case 'browser-incompatible':
      return 'This browser cannot share media. Use desktop Chrome or Edge.';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return 'Room service is unreachable. Check your connection.';
    default:
      return 'Something went wrong with the connection.';
  }
}

export function destroyPeer(peer) {
  if (!peer) return;
  try {
    peer.removeAllListeners?.();
  } catch {
    /* ignore */
  }
  try {
    peer.destroy();
  } catch {
    /* ignore */
  }
}

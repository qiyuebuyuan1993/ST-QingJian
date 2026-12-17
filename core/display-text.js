// Compare mirrored text without changing the original formatting.
export function sameDisplay(a, b) {
  return typeof a === 'string' && typeof b === 'string' &&
    (a === b || a.trim().replace(/\r\n?/g, '\n') === b.trim().replace(/\r\n?/g, '\n'));
}

// Only rollback and undo can restore a previous display copy.
export function writeDisplay(message, state) {
  if (state.hasDisplay) {
    const extra = message.extra ??= {};
    if (!Object.hasOwn(extra, 'display_text') || extra.display_text !== state.display) extra.display_text = state.display;
  } else if (message.extra) {
    delete message.extra.display_text;
    if (!state.hasExtra && !Object.keys(message.extra).length) delete message.extra;
  }
}

// A host may have mirrored either side of the repair, including the last
// unfiltered frame. Only a confirmed repair may displace a separate translation.
export function withoutDisplay(before, { otherSource, incoming = false } = {}) {
  const after = { ...before };
  const sources = [before.mes, otherSource];
  if (!incoming || !before.display || sources.some(text => sameDisplay(before.display, text))) {
    after.hasDisplay = false;
    after.display = undefined;
    sources.push(before.display);
  }
  sources.push(before.swipe);
  if (sources.some(text => sameDisplay(before.swipeDisplay, text))) after.swipeDisplay = undefined;
  return after;
}

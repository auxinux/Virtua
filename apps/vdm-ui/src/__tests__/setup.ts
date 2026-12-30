// Not in jsdom: it has no layout, so nothing to scroll.
Element.prototype.scrollIntoView ??= () => {};

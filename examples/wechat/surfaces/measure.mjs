// Call from the page's render completion callback, with the current page offset.
// This list is local to the sample, ordered like policy.json. No selector or
// arbitrary computed style is copied to the recorder.
const ids = ['title', 'products', 'badge', 'more'];
const palette = new Map([
  ['rgb(8, 120, 108)', 'teal'],
  ['rgb(22, 53, 72)', 'ink'],
  ['rgb(228, 237, 239)', 'mist'],
]);
export function queryLayout(stop, wx, pageTop) {
  if (!Number.isFinite(pageTop) || pageTop < 0) return false;
  const accept = stop.measure();
  if (!accept) return false;
  try {
    const query = wx.createSelectorQuery();
    for (const id of ids)
      query
        .select('#' + id)
        .fields({ id: true, rect: true, size: true, computedStyle: ['borderRadius', 'backgroundColor'] });
    query.exec((rows) =>
      accept(() =>
        ids.map((id, i) => {
          const row = rows[i];
          if (row.id !== id) throw Error('Unexpected surface');
          const { left, top, width, height, backgroundColor, borderRadius } = row;
          if (!Number.isFinite(top)) throw Error('Invalid offset');
          const radius =
            typeof borderRadius === 'string' && /^\d{1,3}(\.\d+)?px$/.test(borderRadius)
              ? parseFloat(borderRadius)
              : 0;
          return {
            left,
            top: top + pageTop,
            width,
            height,
            radius,
            tone: palette.get(backgroundColor) ?? 'paper',
          };
        }),
      ),
    );
    return true;
  } catch {
    return false;
  }
}

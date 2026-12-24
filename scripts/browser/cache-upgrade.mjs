// Shared by the installed Node consumer and the isolated native browser job.
export async function migrateCache(from, to, readLegacyChunks, sessionId) {
  const expect = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(label);
  };
  const source = new from.CacheManager();
  const startTime = Date.now() - 500;
  const base = { startTime, sessionId, tags: [], url: window.location.href, userAgent: 'test',
    screenResolution: '800x600', viewport: { width: 800, height: 600 }, updatedAt: startTime };
  const first = [
    { type: 4, timestamp: startTime, data: { href: base.url } },
    { type: 2, timestamp: startTime, data: { node: { id: 1, type: 0, childNodes: [] } } },
  ];
  // Different events can share the same millisecond and type.
  const tail = [1, 2].map(n => ({ type: 5, timestamp: startTime + 10, data: { tag: 'step', payload: n } }));
  const otherId = sessionId + '-other';
  await source.saveChunk({ ...base, cacheChunkIndex: 0, events: first });
  await source.saveChunk({ ...base, cacheChunkIndex: 1, events: tail, lastChunkEventIndex: 2, chunkIndex: 1 });
  await source.saveChunk({ ...base, sessionId: otherId, cacheChunkIndex: 0, events: first,
    metadata: { user: { userId: 'other-owner' } } });

  const target = new to.CacheManager();
  const rows = await target.getSessionChunks(sessionId);
  const other = await target.getSessionChunks(otherId);
  expect(rows.length, 2, 'Missing Web cache rows');
  expect(other.length, 1, 'Missing owner control');
  const snapshot = structuredClone(rows);
  const imported = readLegacyChunks([...rows].reverse());
  expect(imported.source, 'web', 'Unable to import previous cache');
  expect(imported.recording.events, [...first, ...tail], 'Imported event order changed');
  for (const bad of [[rows[1]], [rows[0], rows[0]], [other[0], rows[1]]])
    expect(readLegacyChunks(bad).source, null, 'Accepted missing, repeated or mixed rows');
  expect(rows, snapshot, 'Import mutated its input');
  expect(await source.getSessionChunks(sessionId), snapshot, 'Import rewrote the cache');

  // Observe the automatic recovery, including ownership and the ACK boundary.
  const uploads = [];
  let beforeAck;
  const recorder = new to.SessionRecorder({
    cache: { enabled: true }, maxRetries: 0, uploadOnUnload: false,
    onUpload: async chunk => {
      uploads.push(chunk);
      beforeAck = await source.getSessionChunks(sessionId);
      return { success: true };
    },
  });
  try {
    const deadline = Date.now() + 5000;
    while ((await source.getSessionChunks(sessionId)).length) {
      if (Date.now() > deadline) throw Error('Recovery did not clear confirmed rows');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(uploads.length, 1, 'Unexpected recovery count');
    const [chunk] = uploads;
    expect([chunk.sessionId, chunk.isFinal, chunk.isRecovery, chunk.chunkIndex],
      [sessionId, true, true, 1], 'Incorrect recovery position');
    expect(chunk.events, [...first, ...tail], 'Wrong recovery snapshot or pending events');
    expect(beforeAck, snapshot, 'Unconfirmed events were removed');
    expect(await source.getSessionChunks(otherId), other, 'Unrelated recording changed');
  } finally { recorder.destroy(); }
}

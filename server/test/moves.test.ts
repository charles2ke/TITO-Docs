import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Y from 'yjs';
import { Client, connect, startTestServer, waitFor } from './helpers.ts';
import { MOVES_FIELD, carryOverMoves, moveBlock, readLateChanges, recordRestored } from '../../shared/moves.ts';
import { RICH_FIELD } from '../../shared/types.ts';

/** A server document that handles updates the way server/collab.ts does. */
class Server {
  doc = new Y.Doc();
  late: ReturnType<typeof readLateChanges> = null;

  constructor() {
    this.doc.on('afterTransaction', (transaction: Y.Transaction) => {
      if (transaction.origin === 'client') carryOverMoves(transaction, this.late);
    });
  }

  /** Reconnects a client: its changes go first, as in client/src/collab.ts. */
  sync(client: Y.Doc) {
    const update = Y.encodeStateAsUpdate(client);
    this.late = readLateChanges(this.doc, update);
    Y.applyUpdate(this.doc, update, 'client');
    Y.applyUpdate(client, Y.encodeStateAsUpdate(this.doc));
  }

  client() {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.doc));
    return doc;
  }
}

const body = (doc: Y.Doc) => doc.getXmlFragment(RICH_FIELD);
const textOf = (doc: Y.Doc, ...path: number[]) =>
  path.reduce<Y.XmlFragment | Y.XmlText>((node, index) => (node as Y.XmlFragment).get(index) as Y.XmlFragment, body(doc)) as unknown as Y.XmlText;
const paragraph = (text: string) => {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
};
const setup = (...texts: string[]) => {
  const server = new Server();
  body(server.doc).insert(0, texts.map(paragraph));
  return { server, mover: server.client(), writer: server.client() };
};
const converged = (server: Server, ...clients: Y.Doc[]) => {
  for (const client of [...clients, ...clients]) server.sync(client);
  const result = body(server.doc).toString();
  for (const client of clients) assert.equal(body(client).toString(), result);
  return result;
};
const p = (text: string) => `<paragraph>${text}</paragraph>`;

describe('moved blocks', () => {
  it('keep text that arrived before the move', () => {
    const { server, mover, writer } = setup('one', 'two', 'three');
    textOf(writer, 0, 0).insert(3, ' more');
    textOf(writer, 0, 0).insert(0, 'at ');
    server.sync(writer);
    moveBlock(body(mover), 0, body(mover), 3, null);
    assert.equal(converged(server, mover, writer), p('two') + p('three') + p('at one more'));
    assert.equal([...server.doc.getMap(MOVES_FIELD).values()].some((move) => (move as { seen?: unknown }).seen), false);
  });

  it('keep text that arrives after the move, and what is typed after that', () => {
    const { server, mover, writer } = setup('one', 'two', '');
    const other = server.client();
    moveBlock(body(mover), 0, body(mover), 2, null);
    moveBlock(body(mover), 1, body(mover), 0, null);
    server.sync(mover);
    textOf(writer, 0, 0).insert(3, '!');
    // The mover's own later changes come first; the writer is still offline.
    textOf(mover, 0, 0).insert(0, '[');
    server.sync(mover);
    textOf(writer, 0, 0).insert(4, ' 😀');
    textOf(writer, 0, 0).insert(0, 'x');
    textOf(writer, 0, 0).delete(0, 1);
    textOf(other, 2, 0).insert(0, 'new');
    assert.equal(converged(server, mover, writer, other), p('[one! 😀') + p('two') + p('new'));
  });

  it('follow messages that were on their way when the block moved', () => {
    const { server, mover, writer } = setup('one', 'two');
    const updates: Uint8Array[] = [];
    writer.on('update', (update: Uint8Array) => updates.push(update));
    textOf(writer, 0, 0).insert(3, 'a');
    textOf(writer, 0, 0).insert(4, 'b');
    textOf(writer, 0, 0).insert(5, 'c', { bold: {} });
    moveBlock(body(mover), 0, body(mover), 2, null);
    server.sync(mover);
    for (const update of updates) {
      server.late = readLateChanges(server.doc, update);
      Y.applyUpdate(server.doc, update, 'client');
    }
    assert.equal(converged(server, mover, writer), p('two') + p('oneab<bold>c</bold>'));
  });

  it('carry a late paste of 300 characters through the move', () => {
    const { server, mover, writer } = setup('one', 'two');
    const updates: Uint8Array[] = [];
    writer.on('update', (update: Uint8Array) => updates.push(update));
    textOf(writer, 0, 0).insert(3, '😀'.repeat(150));
    moveBlock(body(mover), 0, body(mover), 2, null);
    server.sync(mover);
    for (const update of updates) {
      server.late = readLateChanges(server.doc, update);
      Y.applyUpdate(server.doc, update, 'client');
    }
    assert.equal(converged(server, mover, writer), p('two') + p(`one${'😀'.repeat(150)}`));
  });

  it('carry only surviving late paste spans, including split surrogate pairs', () => {
    for (const [index, length, expected] of [
      [6, 4, 'oneA😀DEF'],
      [4, 1, 'oneA�BC🚀DEF'],
      [5, 1, 'oneA�BC🚀DEF'],
    ] as const) {
      const { server, mover, writer } = setup('one', 'two');
      const updates: Uint8Array[] = [];
      writer.on('update', (update: Uint8Array) => updates.push(update));
      textOf(writer, 0, 0).insert(3, 'A😀BC🚀DEF');
      textOf(writer, 0, 0).delete(index, length);
      assert.equal(textOf(writer, 0, 0).toString(), expected);
      moveBlock(body(mover), 0, body(mover), 2, null);
      server.sync(mover);
      const update = Y.mergeUpdates(updates);
      server.late = readLateChanges(server.doc, update);
      Y.applyUpdate(server.doc, update, 'client');
      assert.equal(converged(server, mover, writer), p('two') + p(expected));
    }
  });

  it('do not bring back text that either person deleted', () => {
    const { server, mover, writer } = setup('one two three', 'x');
    textOf(writer, 0, 0).delete(3, 4);
    server.sync(writer);
    textOf(mover, 0, 0).delete(7, 6);
    moveBlock(body(mover), 0, body(mover), 2, null);
    assert.equal(converged(server, mover, writer), p('x') + p('one'));
  });

  it('keep blocks added inside them, before and after the move', () => {
    for (const writerFirst of [true, false]) {
      const server = new Server();
      const list = new Y.XmlElement('list');
      list.insert(0, [paragraph('a'), paragraph('b')]);
      body(server.doc).insert(0, [list, paragraph('end')]);
      const mover = server.client();
      const writer = server.client();
      const added = paragraph('new');
      added.setAttribute('level', '2');
      (body(writer).get(0) as Y.XmlElement).insert(1, [added]);
      textOf(writer, 0, 2, 0).insert(1, '!');
      if (writerFirst) server.sync(writer);
      moveBlock(body(mover), 0, body(mover), 2, null);
      const result = converged(server, mover, writer);
      assert.equal(result, `${p('end')}<list>${p('a')}<paragraph level="2">new</paragraph>${p('b!')}</list>`);
    }
  });

  it('leave blocks that are added next to them alone', () => {
    const { server, mover, writer } = setup('one', 'two', 'three');
    moveBlock(body(mover), 1, body(mover), 0, null);
    server.sync(mover);
    body(writer).insert(2, [paragraph('new')]);
    body(writer).insert(1, [paragraph('newer')]);
    assert.equal(converged(server, mover, writer), p('two') + p('one') + p('newer') + p('new') + p('three'));
  });

  it('keep the rest of what someone was typing when the block moved', () => {
    for (const ids of [[10, 20], [20, 10]]) {
      const { server, mover, writer } = setup('', 'two');
      [mover.clientID, writer.clientID] = ids as [number, number];
      textOf(writer, 0, 0).insert(0, 'seen');
      server.sync(writer);
      server.sync(mover);
      textOf(writer, 0, 0).insert(4, ' unseen');
      server.sync(writer);
      moveBlock(body(mover), 0, body(mover), 2, null);
      assert.equal(converged(server, mover, writer), p('two') + p('seen unseen'));
    }
  });

  it('stay single when two people move them, unless both copies have new text', () => {
    for (const typed of [false, true]) {
      const { server, mover, writer: second } = setup('one', 'two', 'three');
      moveBlock(body(mover), 0, body(mover), 2, null);
      textOf(mover, 1, 0).insert(3, '!');
      moveBlock(body(second), 0, body(second), 3, null);
      if (typed) textOf(second, 2, 0).insert(3, '?');
      const expected = p('two') + p('one!') + p('three') + (typed ? p('one?') : '');
      assert.equal(converged(server, mover, second), expected);
    }
  });

  it('keep text when the move is undone and redone', () => {
    const undoable = (doc: Y.Doc) => {
      const manager = new Y.UndoManager(body(doc));
      // As in client/src/editor/block-move.ts.
      let last: Y.Transaction | null = null;
      manager.deleteFilter = () => {
        if (doc._transaction !== last) recordRestored((last = doc._transaction!));
        return true;
      };
      return manager;
    };
    for (const online of [false, true]) {
      for (const steps of [1, 2, 3]) {
        for (const writerFirst of [true, false]) {
          const { server, mover, writer } = setup('one', 'two');
          const manager = undoable(mover);
          textOf(writer, 1, 0).insert(3, '!');
          if (writerFirst) server.sync(writer);
          moveBlock(body(mover), 1, body(mover), 0, null);
          for (let step = 0; step < steps; step++) {
            if (online && !writerFirst) server.sync(mover);
            if (step % 2) manager.redo();
            else manager.undo();
          }
          const expected = steps % 2 ? p('one') + p('two!') : p('two!') + p('one');
          assert.equal(converged(server, mover, writer), expected, JSON.stringify({ online, steps, writerFirst }));
        }
      }
    }
  });

  it('drop malformed and overlapping move records before carrying changes', () => {
    const { server, mover, writer } = setup('one', 'two');
    const first = (body(mover).get(0) as Y.XmlElement)._item!.id;
    const second = (body(mover).get(1) as Y.XmlElement)._item!.id;
    const moves = mover.getMap<unknown>(MOVES_FIELD);
    const missingClock = Y.getState(mover.store, second.client);
    moves.set('empty', { at: Date.now(), runs: [], seen: {} });
    moves.set(`${second.client}:${missingClock}`, {
      at: Date.now(),
      runs: [[first.client, first.clock, second.client, missingClock, 1]],
      seen: {},
    });
    moves.set(`${second.client}:${second.clock}`, {
      at: Date.now(),
      runs: [
        [first.client, first.clock, second.client, second.clock, 1],
        [first.client, first.clock, second.client, second.clock, 1],
      ],
      seen: Object.fromEntries(Y.decodeStateVector(Y.encodeStateVector(mover))),
    });
    server.sync(mover);
    assert.equal(server.doc.getMap(MOVES_FIELD).size, 0);

    textOf(writer, 0, 0).insert(3, '!');
    moveBlock(body(mover), 0, body(mover), 2, null);
    assert.equal(converged(server, mover, writer), p('two') + p('one!'));
  });

  it('retain move paths beyond the old count boundary for offline merges', () => {
    const { server, mover, writer } = setup('one');
    for (let index = 0; index < 105; index++) {
      moveBlock(body(mover), 0, body(mover), 1, null);
      server.sync(mover);
    }
    assert.ok(server.doc.getMap(MOVES_FIELD).size > 100);

    textOf(writer, 0, 0).insert(3, '!');
    assert.equal(converged(server, mover, writer), p('one!'));
  });

  it('keep text typed in them through the real server', async () => {
    const server = await startTestServer();
    try {
      const maria = await Client.register(server.url, 'maria');
      const { file } = (await maria.post('/api/files', { type: 'doc', title: 'Moves' })).data;
      const mover = connect(server, maria, file.id);
      const writer = connect(server, maria, file.id);
      await Promise.all([mover.synced, writer.synced]);
      body(mover.document).insert(0, ['one', 'two', 'three'].map(paragraph));
      await waitFor(() => body(writer.document).length === 3);
      // Neither has seen the other's change yet.
      moveBlock(body(mover.document), 2, body(mover.document), 0, null);
      textOf(writer.document, 2, 0).insert(5, ' four');
      const expected = p('three four') + p('one') + p('two');
      await waitFor(() => body(mover.document).toString() === expected && body(writer.document).toString() === expected);
      mover.destroy();
      writer.destroy();
    } finally {
      await server.stop();
    }
  });
});

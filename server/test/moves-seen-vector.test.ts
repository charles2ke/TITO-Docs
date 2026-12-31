import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Y from 'yjs';
import { MOVES_FIELD, carryOverMoves, moveBlock, readLateChanges } from '../../shared/moves.ts';
import { RICH_FIELD } from '../../shared/types.ts';

class Server {
  doc = new Y.Doc();
  late: ReturnType<typeof readLateChanges> = null;

  constructor() {
    this.doc.on('afterTransaction', (transaction: Y.Transaction) => {
      if (transaction.origin === 'client') carryOverMoves(transaction, this.late);
    });
  }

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
const paragraph = (text: string) => {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
};

describe('move seen vectors', () => {
  it('does not let a later move’s seen vector hide edits from an earlier move', () => {
    const server = new Server();
    body(server.doc).insert(0, [paragraph('one'), paragraph('two')]);
    const mover = server.client();
    const writer = server.client();

    // The first move is retained offline; the second is made after the mover learns the writer's edit.
    moveBlock(body(mover), 0, body(mover), 2, null);
    const firstMove = [...mover.getMap(MOVES_FIELD).values()][0] as { seen: Record<string, number> };

    ((body(writer).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(3, '!');
    server.sync(writer);
    Y.applyUpdate(mover, Y.encodeStateAsUpdate(server.doc));

    moveBlock(body(mover), 0, body(mover), 2, null);
    const moves = [...mover.getMap(MOVES_FIELD).values()] as { seen: Record<string, number> }[];
    assert.ok(moves.some((move) => !move.seen[`${writer.clientID}`]));
    assert.ok(moves.some((move) => move.seen[`${writer.clientID}`] > 0));
    assert.equal(firstMove.seen[`${writer.clientID}`], undefined);

    server.sync(mover);

    assert.equal(body(server.doc).toString(), '<paragraph>one!</paragraph><paragraph>two</paragraph>');
  });
});

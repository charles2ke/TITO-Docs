import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Y from 'yjs';
import { restoreComponent } from '../components.ts';
import { FIELDS_FIELD, ITEMS_FIELD, RICH_FIELD } from '../../shared/types.ts';

const fork = (doc: Y.Doc): Y.Doc => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
};

const entry = (text: string): Y.Map<unknown> => {
  const map = new Y.Map<unknown>();
  map.set('text', new Y.Text(text));
  return map;
};

const block = (text: string): Y.XmlElement => {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
};

describe('component restoration and offline edits', () => {
  for (const field of [FIELDS_FIELD, ITEMS_FIELD]) {
    it(`retains unchanged ${field} entries across unrelated restoration`, () => {
      const live = new Y.Doc();
      live.getArray<Y.Map<unknown>>(field).push([entry('keep'), entry('saved')]);
      const state = Y.encodeStateAsUpdate(live);
      const offline = fork(live);
      const kept = live.getArray<Y.Map<unknown>>(field).get(0);
      live.getArray<Y.Map<unknown>>(field).get(1).set('text', new Y.Text('changed'));
      (offline.getArray<Y.Map<unknown>>(field).get(0).get('text') as Y.Text).insert(4, ' offline');

      restoreComponent(live, state);
      assert.equal(live.getArray(field).get(0), kept);
      Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
      Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
      assert.deepEqual(live.getArray(field).toJSON(), offline.getArray(field).toJSON());
      assert.deepEqual(live.getArray(field).toJSON(), [{ text: 'keep offline' }, { text: 'saved' }]);
    });
  }

  it('retains unchanged rich blocks while restoring other blocks', () => {
    const live = new Y.Doc();
    live.getXmlFragment(RICH_FIELD).insert(0, [block('keep'), block('saved')]);
    const state = Y.encodeStateAsUpdate(live);
    const offline = fork(live);
    const rich = live.getXmlFragment(RICH_FIELD);
    const kept = rich.get(0);
    rich.delete(1, 1);
    rich.insert(1, [block('changed')]);
    const offlineBlock = offline.getXmlFragment(RICH_FIELD).get(0) as Y.XmlElement;
    (offlineBlock.get(0) as Y.XmlText).insert(4, ' offline');

    restoreComponent(live, state);
    assert.equal(rich.get(0), kept);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
    assert.equal(rich.toString(), '<paragraph>keep offline</paragraph><paragraph>saved</paragraph>');
    assert.equal(rich.toString(), offline.getXmlFragment(RICH_FIELD).toString());
  });

  for (const change of ['binary', 'format'] as const) {
    it(`does not retain an entry with changed ${change} when another entry changes`, () => {
      const live = new Y.Doc();
      const item = entry('text');
      item.set('bytes', new Uint8Array([1, 2]));
      live.getArray<Y.Map<unknown>>(ITEMS_FIELD).push([item, entry('saved')]);
      const state = Y.encodeStateAsUpdate(live);
      const old = live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0);
      if (change === 'binary') old.set('bytes', new Uint8Array([1, 3]));
      else (old.get('text') as Y.Text).format(0, 4, { bold: true });
      live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(1).set('extra', true);

      restoreComponent(live, state);
      const restored = live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0);
      assert.notEqual(restored, old);
      assert.deepEqual(restored.get('bytes'), new Uint8Array([1, 2]));
      assert.deepEqual((restored.get('text') as Y.Text).toDelta(), [{ insert: 'text' }]);
    });
  }

  it('restores inserted and deleted entries without replacing the surrounding shared entries', () => {
    const live = new Y.Doc();
    const items = live.getArray<Y.Map<unknown>>(ITEMS_FIELD);
    items.push([entry('first'), entry('saved middle'), entry('last')]);
    const state = Y.encodeStateAsUpdate(live);
    const offline = fork(live);
    const first = items.get(0);
    const last = items.get(2);
    items.delete(1, 1);
    items.insert(1, [entry('new middle'), entry('extra')]);
    (offline.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(2).get('text') as Y.Text).insert(4, ' offline');

    restoreComponent(live, state);
    assert.equal(items.get(0), first);
    assert.equal(items.get(2), last);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
    assert.deepEqual(items.toJSON(), [{ text: 'first' }, { text: 'saved middle' }, { text: 'last offline' }]);
    assert.deepEqual(items.toJSON(), offline.getArray(ITEMS_FIELD).toJSON());
  });

  it('preserves existing no-op behavior for equal JSON and XML string representations', () => {
    const live = new Y.Doc();
    live.getArray<Y.Map<unknown>>(ITEMS_FIELD).push([entry('same')]);
    live.getXmlFragment(RICH_FIELD).insert(0, [block('same')]);
    const state = Y.encodeStateAsUpdate(live);
    const item = live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0);
    (item.get('text') as Y.Text).format(0, 4, { bold: true });
    const xml = live.getXmlFragment(RICH_FIELD).get(0);
    let updates = 0;
    live.on('update', () => updates++);

    restoreComponent(live, state);
    assert.equal(updates, 0);
    assert.equal(live.getArray(ITEMS_FIELD).get(0), item);
    assert.equal(live.getXmlFragment(RICH_FIELD).get(0), xml);
  });

  it('distinguishes special values when restoring array content', () => {
    const live = new Y.Doc();
    const items = live.getArray<unknown>(ITEMS_FIELD);
    items.insert(0, [NaN, { value: 1n }]);
    const state = Y.encodeStateAsUpdate(live);
    items.delete(0, 1);
    items.insert(0, [null]);

    restoreComponent(live, state);
    assert.ok(Number.isNaN(items.get(0)));
    assert.deepEqual(items.get(1), { value: 1n });
    live.destroy();
  });
});

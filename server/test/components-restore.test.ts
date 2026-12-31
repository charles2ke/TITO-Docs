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

    it(`retains nested shared values when a field in the same ${field} row changes`, () => {
      const live = new Y.Doc();
      const row = entry('keep');
      const votes = new Y.Map<unknown>();
      votes.set('saved', true);
      const answers = new Y.Array<Y.Map<unknown>>();
      const labels = new Y.Array<string>();
      row.set('votes', votes);
      row.set('answers', answers);
      row.set('labels', labels);
      row.set('status', 'saved');
      row.set('nullable', undefined);
      live.getArray<Y.Map<unknown>>(field).push([row]);
      answers.push([entry('answer'), entry('saved')]);
      labels.push(['saved label']);
      const state = Y.encodeStateAsUpdate(live);
      const offline = fork(live);
      const text = row.get('text');
      const answer = answers.get(0);
      row.set('status', 'changed');
      row.set('extra', true);
      row.delete('nullable');
      answers.get(1).set('text', new Y.Text('changed'));
      const offlineRow = offline.getArray<Y.Map<unknown>>(field).get(0);
      (offlineRow.get('text') as Y.Text).insert(4, ' offline');
      (offlineRow.get('votes') as Y.Map<unknown>).set('offline', true);
      const offlineAnswers = offlineRow.get('answers') as Y.Array<Y.Map<unknown>>;
      const offlineLabels = offlineRow.get('labels') as Y.Array<string>;
      offlineLabels.delete(0, 1);
      offlineLabels.push(['offline label']);
      (offlineAnswers.get(0).get('text') as Y.Text).insert(6, ' offline');
      (offlineAnswers.get(1).get('text') as Y.Text).insert(5, ' discarded');

      restoreComponent(live, state);
      assert.equal(live.getArray(field).get(0), row);
      assert.equal(row.get('text'), text);
      assert.equal(row.get('votes'), votes);
      assert.equal(row.get('answers'), answers);
      assert.equal(row.get('labels'), labels);
      assert.equal(answers.get(0), answer);
      assert.equal(row.get('status'), 'saved');
      assert.equal(row.has('extra'), false);
      assert.equal(row.has('nullable'), true);
      Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
      Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
      assert.deepEqual(live.getArray(field).toJSON(), [{
        text: 'keep offline',
        votes: { saved: true, offline: true },
        answers: [{ text: 'answer offline' }, { text: 'saved' }],
        labels: ['offline label'],
        status: 'saved',
        nullable: undefined,
      }]);
      assert.deepEqual(live.getArray(field).toJSON(), offline.getArray(field).toJSON());
      live.destroy();
      offline.destroy();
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

  it('retains nested rich text when attributes and another child in the same block change', () => {
    const live = new Y.Doc();
    const rich = live.getXmlFragment(RICH_FIELD);
    const section = new Y.XmlElement('section');
    const paragraph = block('keep');
    section.setAttribute('class', 'saved');
    section.insert(0, [paragraph, block('saved')]);
    rich.insert(0, [section]);
    const state = Y.encodeStateAsUpdate(live);
    const offline = fork(live);
    const text = paragraph.get(0);
    section.setAttribute('class', 'changed');
    section.setAttribute('extra', 'remove');
    paragraph.setAttribute('align', 'right');
    (section.get(1) as Y.XmlElement).delete(0, 1);
    (section.get(1) as Y.XmlElement).insert(0, [new Y.XmlText('changed')]);
    const offlineSection = offline.getXmlFragment(RICH_FIELD).get(0) as Y.XmlElement;
    ((offlineSection.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(4, ' offline');

    restoreComponent(live, state);
    assert.equal(rich.get(0), section);
    assert.equal(section.get(0), paragraph);
    assert.equal(paragraph.get(0), text);
    assert.deepEqual(section.getAttributes(), { class: 'saved' });
    assert.deepEqual(paragraph.getAttributes(), {});
    Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
    assert.equal(rich.toString(),
      '<section class="saved"><paragraph>keep offline</paragraph><paragraph>saved</paragraph></section>');
    assert.equal(rich.toString(), offline.getXmlFragment(RICH_FIELD).toString());
    live.destroy();
    offline.destroy();
  });

  it('restores native XML attribute values without converting them to strings', () => {
    const live = new Y.Doc();
    const rich = live.getXmlFragment(RICH_FIELD);
    const element = new Y.XmlElement<Record<string, any>>('paragraph');
    element.setAttribute('number', 42);
    element.setAttribute('flag', false);
    element.setAttribute('object', { value: 1 });
    element.setAttribute('empty', null);
    element.setAttribute('undefined', undefined);
    rich.insert(0, [element]);
    const state = Y.encodeStateAsUpdate(live);
    element.setAttribute('number', 'changed');
    element.setAttribute('flag', true);
    element.setAttribute('object', { value: 2 });
    element.setAttribute('empty', 'changed');
    element.setAttribute('undefined', 'changed');

    restoreComponent(live, state);
    assert.equal(rich.get(0), element);
    assert.deepEqual(element.getAttributes(), {
      number: 42, flag: false, object: { value: 1 }, empty: null, undefined: undefined,
    });
    live.destroy();
  });

  it('restores an XML object attribute even when its string representation is unchanged', () => {
    const live = new Y.Doc();
    const rich = live.getXmlFragment(RICH_FIELD);
    const element = new Y.XmlElement<Record<string, any>>('paragraph');
    element.setAttribute('object', { value: 1 });
    rich.insert(0, [element]);
    const state = Y.encodeStateAsUpdate(live);
    element.setAttribute('object', { value: 2 });

    restoreComponent(live, state);
    assert.equal(rich.get(0), element);
    assert.deepEqual(element.getAttribute('object'), { value: 1 });
    live.destroy();
  });

  for (const change of ['binary', 'format'] as const) {
    it(`restores changed ${change} content without replacing its containing entry`, () => {
      const live = new Y.Doc();
      const item = entry('text');
      item.set('bytes', new Uint8Array([1, 2]));
      live.getArray<Y.Map<unknown>>(ITEMS_FIELD).push([item, entry('saved')]);
      const state = Y.encodeStateAsUpdate(live);
      const old = live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0);
      const oldText = old.get('text');
      if (change === 'binary') old.set('bytes', new Uint8Array([1, 3]));
      else (old.get('text') as Y.Text).format(0, 4, { bold: true });
      live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(1).set('extra', true);

      restoreComponent(live, state);
      const restored = live.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0);
      assert.equal(restored, old);
      if (change === 'format') assert.notEqual(restored.get('text'), oldText);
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

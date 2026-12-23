import type pg from 'pg';
import {
  MaterializeAdapter,
  pairChanges,
  ProgressBatcher,
} from './materialize.js';
import type { DiffRow } from './materialize.js';
import { KeyViolationError } from './postgres.js';
import type { RawRow } from './postgres.js';
import { Statement } from './statement.js';
import type { UnpackedRow } from './statement.js';
import { RowUpdateType, StreamMode, PostgresType } from '../common/types.js';
import type { Selection } from '../common/types.js';
import type { Row, RowUpdateBatch } from '../common/types.js';
import { OperationType } from '../config/source.types.js';
import type { SourceDefinition } from '../config/source.types.js';

const source = (fields: SourceDefinition['fields']): SourceDefinition => ({
  name: 'test',
  view: 'test',
  serve: [OperationType.Query, OperationType.Subscription],
  primaryKeyField: fields[0].name,
  fields,
});

// The columns SUBSCRIBE adds to each row, then the row's own, as tycostream
// parses them: mz_timestamp is numeric and mz_diff int8, so both are numbers
// A row's plain values, as the tests write them
type Values = Record<string, string | number | boolean | null>;

// A selected row as the statement gives it: its source's number, and one
// JSON object of its columns' values, as the text the database writes for them
const packed = (row: Values): RawRow => ({
  __source: 0,
  __keys: [String(Object.values(row)[0])],
  __row: Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      value === null ? null : String(value),
    ]),
  ),
});

const change = (timestamp: number, diff: number, row: Values): RawRow => ({
  mz_timestamp: timestamp,
  mz_progressed: false,
  mz_diff: diff,
  ...packed(row),
});
const progress = (timestamp: number): RawRow => ({
  mz_timestamp: timestamp,
  mz_progressed: true,
  mz_diff: null,
});

describe('MaterializeAdapter', () => {
  const idAndName = source([
    { name: 'id', column: 'id', type: PostgresType.Int4 },
    { name: 'name', column: 'name', type: PostgresType.Text },
  ]);

  // A connection whose FETCHes return the given rows, one list per FETCH,
  // then wait forever, as an idle subscription does
  const fakeClient = (fetches: RawRow[][]) => {
    const queries: unknown[][] = [];
    const client = {
      query: vi.fn((...args: unknown[]) => {
        queries.push(args);
        if ((args[0] as string).startsWith('FETCH')) {
          const rows = fetches.shift();
          return rows ? Promise.resolve({ rows }) : new Promise(() => {});
        }
        return Promise.resolve({ rows: [] });
      }),
    };
    return { client: client as unknown as pg.ClientBase, queries };
  };

  const adapter = new MaterializeAdapter();
  // A live read of the source's rows the selection selects, as an iterator
  // the tests can step through
  const readLive = (
    client: pg.ClientBase,
    source: SourceDefinition,
    selection: Selection = {},
  ) =>
    adapter
      .read(client, new Statement(source, selection, StreamMode.Live))
      [Symbol.asyncIterator]();
  const readAll = (client: pg.ClientBase) => readLive(client, idAndName);

  describe('read, as a snapshot', () => {
    it('should run the SELECT alone, with no SUBSCRIBE, and yield its rows as inserts', async () => {
      const query = vi.fn(() =>
        Promise.resolve({ rows: [packed({ id: 1, name: 'a' })] }),
      );
      const statement = new Statement(idAndName, {}, StreamMode.Snapshot);
      const batches: RowUpdateBatch[] = [];
      for await (const batch of adapter.read(
        { query } as unknown as pg.ClientBase,
        statement,
      )) {
        batches.push(batch);
      }

      expect(query.mock.calls).toEqual([[statement.sql, []]]);
      expect(batches).toEqual([
        {
          events: [
            {
              type: RowUpdateType.Insert,
              path: [],
              keys: [1],
              row: { id: 1, name: 'a' },
            },
          ],
        },
      ]);
    });
  });

  describe('read, live', () => {
    it('should turn off the idle timeout, then declare a cursor for the query inside a transaction, keeping its parameters', async () => {
      const { client, queries } = fakeClient([[progress(1)]]);
      const statement = new Statement(
        idAndName,
        { where: { id: { _eq: 7 } } },
        StreamMode.Live,
      );
      const batches = adapter.read(client, statement)[Symbol.asyncIterator]();
      void batches.next();
      await vi.waitFor(() => expect(queries.length).toBeGreaterThan(3));

      expect(queries[0]).toEqual([
        'SET idle_in_transaction_session_timeout = 0',
      ]);
      expect(queries[1]).toEqual(['BEGIN']);
      expect(queries[2]).toEqual([
        `DECLARE c CURSOR FOR SUBSCRIBE (${statement.sql}) WITH (SNAPSHOT, PROGRESS)`,
        [7],
      ]);
      expect(queries[3]).toEqual(['FETCH 1000 c']);
    });

    it('should yield each complete timestamp across fetches as row events, with its timestamp', async () => {
      const { client } = fakeClient([
        [change(1, 1, { id: 1, name: 'a' })],
        [change(1, 1, { id: 2, name: 'b' }), progress(2)],
        [
          change(2, -1, { id: 1, name: 'a' }),
          change(2, 1, { id: 1, name: 'c' }),
          change(2, -1, { id: 2, name: 'b' }),
          progress(3),
        ],
      ]);
      const batches = readAll(client);

      expect((await batches.next()).value).toEqual({
        timestamp: 1n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [1],
            row: { id: 1, name: 'a' },
          },
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [2],
            row: { id: 2, name: 'b' },
          },
        ],
      });
      expect((await batches.next()).value).toEqual({
        timestamp: 2n,
        events: [
          {
            type: RowUpdateType.Update,
            path: [],
            keys: [1],
            row: { id: 1, name: 'c' },
          },
          {
            type: RowUpdateType.Delete,
            path: [],
            keys: [2],
            row: { id: 2, name: 'b' },
          },
        ],
      });
    });

    it("should keep only the SELECT's columns, so a change to any other column is no change", async () => {
      const { client } = fakeClient([
        [change(1, 1, { id: 1, name: 'a' }), progress(2)],
        [
          change(2, -1, { id: 1, name: 'a' }),
          change(2, 1, { id: 1, name: 'b' }),
          progress(3),
        ],
        [change(3, 1, { id: 2, name: 'c' }), progress(4)],
      ]);
      const batches = readLive(client, idAndName, { columns: [] });

      expect((await batches.next()).value).toEqual({
        timestamp: 1n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [1],
            row: { id: 1 },
          },
        ],
      });
      // Timestamp 2 changed only name, so the next batch is timestamp 3's
      expect((await batches.next()).value).toEqual({
        timestamp: 3n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [2],
            row: { id: 2 },
          },
        ],
      });
    });

    it('should yield an empty snapshot, then the changes after it', async () => {
      // Materialize sends the snapshot's timestamp first, as a progress row
      const { client } = fakeClient([
        [progress(1), progress(2)],
        [change(2, 1, { id: 1, name: 'a' }), progress(3)],
      ]);
      const batches = readAll(client);

      expect((await batches.next()).value).toEqual({
        timestamp: 1n,
        events: [],
      });
      expect((await batches.next()).value).toEqual({
        timestamp: 2n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [1],
            row: { id: 1, name: 'a' },
          },
        ],
      });
    });

    it('should keep two live streams on the one adapter apart, each with its own source and rows', async () => {
      const prices = source([
        { name: 'symbol', column: 'symbol', type: PostgresType.Text },
        { name: 'price', column: 'price', type: PostgresType.Float8 },
      ]);
      const first = fakeClient([
        [change(1, 1, { id: 1, name: 'a' })],
        [progress(2)],
      ]);
      const second = fakeClient([
        [change(1, 1, { symbol: 'AAPL', price: 1.5 })],
        [progress(2)],
      ]);
      const firstBatches = readLive(first.client, idAndName);
      const secondBatches = readLive(second.client, prices);

      // Interleaved, so a batcher shared between them would mix their rows
      const [firstEvents, secondEvents] = await Promise.all([
        firstBatches.next(),
        secondBatches.next(),
      ]);
      expect(firstEvents.value).toEqual({
        timestamp: 1n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: [1],
            row: { id: 1, name: 'a' },
          },
        ],
      });
      expect(secondEvents.value).toEqual({
        timestamp: 1n,
        events: [
          {
            type: RowUpdateType.Insert,
            path: [],
            keys: ['AAPL'],
            row: { symbol: 'AAPL', price: 1.5 },
          },
        ],
      });
    });

    it('should skip a timestamp after the snapshot whose changes cancel out', async () => {
      const { client } = fakeClient([
        [change(1, 1, { id: 1, name: 'a' }), progress(2)],
        [
          change(2, 1, { id: 2, name: 'b' }),
          change(2, -1, { id: 2, name: 'b' }),
          progress(3),
        ],
        [change(3, -1, { id: 1, name: 'a' }), progress(4)],
      ]);
      const batches = readAll(client);
      await batches.next();

      expect((await batches.next()).value).toEqual({
        timestamp: 3n,
        events: [
          {
            type: RowUpdateType.Delete,
            path: [],
            keys: [1],
            row: { id: 1, name: 'a' },
          },
        ],
      });
    });

    describe('when Materialize ends the subscription, with an empty FETCH', () => {
      it('should yield the snapshot even when it is empty, then finish', async () => {
        const { client } = fakeClient([[progress(1)], []]);
        const batches = readAll(client);

        expect(await batches.next()).toEqual({
          done: false,
          value: { timestamp: 1n, events: [] },
        });
        expect((await batches.next()).done).toBe(true);
      });

      it('should release the rows at the last timestamp, then finish', async () => {
        const { client } = fakeClient([
          [progress(5), change(5, 1, { id: 1, name: 'a' })],
          [],
        ]);
        const batches = readAll(client);

        expect((await batches.next()).value).toEqual({
          timestamp: 5n,
          events: [
            {
              type: RowUpdateType.Insert,
              path: [],
              keys: [1],
              row: { id: 1, name: 'a' },
            },
          ],
        });
        expect((await batches.next()).done).toBe(true);
      });

      it('should send no FETCH after the empty one', async () => {
        const { client, queries } = fakeClient([[progress(1)], []]);
        const batches = readAll(client);
        await batches.next();
        await batches.next();

        expect(
          queries.filter(([sql]) => (sql as string).startsWith('FETCH')),
        ).toHaveLength(2);
      });
    });

    it('should fail when a key is not unique', async () => {
      const { client } = fakeClient([
        [
          change(1, 1, { id: 1, name: 'a' }),
          change(1, 1, { id: 1, name: 'b' }),
          progress(2),
        ],
      ]);
      const batches = readAll(client);

      await expect(batches.next()).rejects.toThrow(KeyViolationError);
    });
  });
});

describe('ProgressBatcher', () => {
  let batcher: ProgressBatcher;

  beforeEach(() => {
    batcher = new ProgressBatcher();
  });

  describe('batching by progress', () => {
    it('should hold rows until a progress row passes their timestamp', () => {
      expect(
        batcher.take([
          change(1, 1, { id: 1, name: 'a' }),
          change(1, 1, { id: 2, name: 'b' }),
        ]),
      ).toEqual([]);
      expect(batcher.take([progress(2)])).toEqual([
        {
          timestamp: 1n,
          rows: [
            { diff: 1, row: packed({ id: 1, name: 'a' }) },
            { diff: 1, row: packed({ id: 2, name: 'b' }) },
          ],
        },
      ]);
    });

    it('should not release a timestamp that progress has only reached', () => {
      expect(
        batcher.take([change(2, 1, { id: 1, name: 'a' }), progress(2)]),
      ).toEqual([]);
    });

    it('should release each complete timestamp as its own batch, oldest first', () => {
      expect(
        batcher.take([
          change(3, -1, { id: 1, name: 'a' }),
          change(1, 1, { id: 1, name: 'a' }),
          change(3, 1, { id: 1, name: 'b' }),
          progress(4),
        ]),
      ).toEqual([
        {
          timestamp: 1n,
          rows: [{ diff: 1, row: packed({ id: 1, name: 'a' }) }],
        },
        {
          timestamp: 3n,
          rows: [
            { diff: -1, row: packed({ id: 1, name: 'a' }) },
            { diff: 1, row: packed({ id: 1, name: 'b' }) },
          ],
        },
      ]);
    });

    it('should keep a timestamp whole across several fetches', () => {
      batcher.take([change(1, 1, { id: 1, name: 'a' })]);
      batcher.take([change(1, 1, { id: 2, name: 'b' })]);
      expect(batcher.take([progress(2)])).toEqual([
        {
          timestamp: 1n,
          rows: [
            { diff: 1, row: packed({ id: 1, name: 'a' }) },
            { diff: 1, row: packed({ id: 2, name: 'b' }) },
          ],
        },
      ]);
    });

    it('should release the snapshot even when it has no rows, at the first timestamp given', () => {
      expect(batcher.take([progress(1), progress(2)])).toEqual([
        { timestamp: 1n, rows: [] },
      ]);
    });

    it('should release nothing for progress on an idle view after the snapshot', () => {
      batcher.take([progress(1), progress(2)]);
      expect(batcher.take([progress(3), progress(4)])).toEqual([]);
    });

    it('should release every timestamp still held, oldest first, once', () => {
      batcher.take([
        change(3, 1, { id: 2, name: 'b' }),
        progress(1),
        change(1, 1, { id: 1, name: 'a' }),
      ]);
      expect(batcher.release()).toEqual([
        {
          timestamp: 1n,
          rows: [{ diff: 1, row: packed({ id: 1, name: 'a' }) }],
        },
        {
          timestamp: 3n,
          rows: [{ diff: 1, row: packed({ id: 2, name: 'b' }) }],
        },
      ]);
      expect(batcher.release()).toEqual([]);
    });

    it('should keep the count in diffs above one', () => {
      batcher.take([change(1, 2, { id: 1, name: 'a' })]);
      expect(batcher.take([progress(2)])[0].rows[0].diff).toBe(2);
    });
  });

  it("should keep each row's own columns, without the ones SUBSCRIBE adds", () => {
    batcher.take([change(1, 1, { id: 7, name: 'a', email: 'a@b.c' })]);
    const [
      {
        rows: [{ row }],
      },
    ] = batcher.take([progress(2)]);
    expect(row).toEqual(packed({ id: 7, name: 'a', email: 'a@b.c' }));
  });
});

describe('pairChanges', () => {
  const row = (id: number, symbol: string, qty: number | null, at = 'T1') => ({
    id,
    symbol,
    qty,
    traded_at: at,
  });
  // A selected row, unpacked: a trade, by its id
  const unpacked = (r: Row, path: string[] = []): UnpackedRow => ({
    path,
    keys: [r.id],
    keyField: 'id',
    row: r,
  });
  const add = (r: Row): DiffRow<UnpackedRow> => ({ diff: 1, row: unpacked(r) });
  const remove = (r: Row): DiffRow<UnpackedRow> => ({
    diff: -1,
    row: unpacked(r),
  });

  describe('one row per key', () => {
    it('should make a lone +1 an insert with its row', () => {
      expect(pairChanges([add(row(1, 'AAPL', 10))])).toEqual([
        {
          type: RowUpdateType.Insert,
          path: [],
          keys: [1],
          row: row(1, 'AAPL', 10),
        },
      ]);
    });

    it('should make a lone -1 a delete with its row', () => {
      expect(pairChanges([remove(row(1, 'AAPL', 10))])).toEqual([
        {
          type: RowUpdateType.Delete,
          path: [],
          keys: [1],
          row: row(1, 'AAPL', 10),
        },
      ]);
    });
  });

  describe('updates', () => {
    it('should pair a -1 and a +1 into an update with the new row', () => {
      expect(
        pairChanges([
          remove(row(1, 'AAPL', 10)),
          add(row(1, 'AAPL', 15, 'T2')),
        ]),
      ).toEqual([
        {
          type: RowUpdateType.Update,
          path: [],
          keys: [1],
          row: row(1, 'AAPL', 15, 'T2'),
        },
      ]);
    });

    it('should pair them whichever arrives first', () => {
      expect(
        pairChanges([add(row(1, 'AAPL', 15)), remove(row(1, 'AAPL', 10))]),
      ).toEqual([
        {
          type: RowUpdateType.Update,
          path: [],
          keys: [1],
          row: row(1, 'AAPL', 15),
        },
      ]);
    });

    it('should pair a field changing to or from null as an update with the new row', () => {
      expect(
        pairChanges([remove(row(1, 'AAPL', 10)), add(row(1, 'AAPL', null))]),
      ).toEqual([
        {
          type: RowUpdateType.Update,
          path: [],
          keys: [1],
          row: row(1, 'AAPL', null),
        },
      ]);
      expect(
        pairChanges([remove(row(1, 'AAPL', null)), add(row(1, 'AAPL', 0))]),
      ).toMatchObject([{ type: RowUpdateType.Update, row: row(1, 'AAPL', 0) }]);
    });

    it('should compare JSON values by their content', () => {
      const before = {
        id: 1,
        symbol: 'AAPL',
        qty: { lots: [1] },
        traded_at: 'T1',
      };
      expect(
        pairChanges([remove(before), add({ ...before, qty: { lots: [1] } })]),
      ).toEqual([]);
      expect(
        pairChanges([remove(before), add({ ...before, qty: { lots: [2] } })]),
      ).toMatchObject([
        { type: RowUpdateType.Update, row: { ...before, qty: { lots: [2] } } },
      ]);
    });
  });

  describe('netting', () => {
    it('should drop identical rows that cancel out', () => {
      expect(
        pairChanges([add(row(1, 'AAPL', 10)), remove(row(1, 'AAPL', 10))]),
      ).toEqual([]);
    });

    it('should net before pairing, so a change that is undone within the timestamp is no change', () => {
      expect(
        pairChanges([
          remove(row(1, 'AAPL', 10)),
          add(row(1, 'AAPL', 15)),
          remove(row(1, 'AAPL', 15)),
          add(row(1, 'AAPL', 10)),
        ]),
      ).toEqual([]);
    });

    it('should not net rows that differ only by null and the text "null"', () => {
      const nullSymbol = { id: 1, symbol: null, qty: 1, traded_at: 'T1' };
      const textNull = { id: 1, symbol: 'null', qty: 1, traded_at: 'T1' };
      expect(pairChanges([remove(nullSymbol), add(textNull)])[0].type).toBe(
        RowUpdateType.Update,
      );
    });
  });

  describe('several keys in one timestamp', () => {
    it('should give each key its own event', () => {
      const events = pairChanges([
        add(row(3, 'MSFT', 5)),
        remove(row(1, 'AAPL', 10)),
        add(row(1, 'AAPL', 15)),
        remove(row(2, 'GOOG', 7)),
      ]);
      expect(events).toHaveLength(3);
      expect(events.map((e) => [e.row.id, e.type])).toEqual([
        [3, RowUpdateType.Insert],
        [1, RowUpdateType.Update],
        [2, RowUpdateType.Delete],
      ]);
    });

    it('should make a snapshot, all +1, into inserts', () => {
      const snapshot = [1, 2, 3].map((id) => add(row(id, 'AAPL', id)));
      expect(pairChanges(snapshot).map((e) => e.type)).toEqual([
        RowUpdateType.Insert,
        RowUpdateType.Insert,
        RowUpdateType.Insert,
      ]);
    });
  });

  describe('rows entering and leaving a filter', () => {
    it('should make a row entering the filter an insert, and one leaving it a delete', () => {
      // A filtered SUBSCRIBE sends only the side of a change that matches
      expect(pairChanges([add(row(1, 'AAPL', 15))])[0].type).toBe(
        RowUpdateType.Insert,
      );
      expect(pairChanges([remove(row(1, 'AAPL', 10))])[0].type).toBe(
        RowUpdateType.Delete,
      );
    });
  });

  describe('key violations', () => {
    it('should reject two +1 rows for one key', () => {
      expect(() =>
        pairChanges([add(row(1, 'AAPL', 10)), add(row(1, 'MSFT', 10))]),
      ).toThrow(KeyViolationError);
    });

    it('should reject a diff of +2', () => {
      expect(() =>
        pairChanges([{ diff: 2, row: unpacked(row(1, 'AAPL', 10)) }]),
      ).toThrow(
        "More than one row for id with keys [1]: its key, a parent's or a related row's isn't unique",
      );
    });

    it('should reject two -1 rows for one key', () => {
      expect(() =>
        pairChanges([remove(row(1, 'AAPL', 10)), remove(row(1, 'MSFT', 10))]),
      ).toThrow(KeyViolationError);
    });

    it("should name a related source's key by its path", () => {
      const trade = {
        diff: 1,
        row: {
          ...unpacked({ id: 7, quantity: 100 }, ['trades']),
          keys: [1, 7],
        },
      };
      expect(() => pairChanges([trade, trade])).toThrow(
        "More than one row for trades.id with keys [1,7]: its key, a parent's or a related row's isn't unique",
      );
    });
  });

  describe('each row by its path and keys', () => {
    // A position's trade or order, under position 1
    const listed = (path: string, keys: unknown[], diff: number) => ({
      diff,
      row: {
        path: [path],
        keys,
        keyField: 'id',
        row: { id: keys.at(-1), quantity: 100 },
      },
    });

    it("should keep two related sources' rows apart, though their keys match: trade 5's and order 5's", () => {
      expect(
        pairChanges([
          listed('trades', [1, 5], 1),
          listed('orders', [1, 5], 1),
        ]).map(({ path, keys, type }) => ({ path, keys, type })),
      ).toEqual([
        { path: ['trades'], keys: [1, 5], type: RowUpdateType.Insert },
        { path: ['orders'], keys: [1, 5], type: RowUpdateType.Insert },
      ]);
    });

    it('should make a trade moved to another position a delete under one and an insert under the other', () => {
      expect(
        pairChanges([
          listed('trades', [2, 9], -1),
          listed('trades', [1, 9], 1),
        ]).map(({ keys, type }) => [keys, type]),
      ).toEqual([
        [[2, 9], RowUpdateType.Delete],
        [[1, 9], RowUpdateType.Insert],
      ]);
    });
  });
});

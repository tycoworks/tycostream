import * as path from 'path';
import { TestEnvironment } from './utils/index.js';

describe('Integration Test', () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    // Bootstrap complete test environment
    testEnv = await TestEnvironment.create({
      appPort: 4001,
      schemaPath: path.join(import.meta.dirname, 'integration-schema.yaml'),
      database: {
        host: 'localhost',
        port: 6875,
        user: 'materialize',
        password: 'materialize',
        name: 'materialize',
        workers: '1',
      },
      graphqlUI: false,
      logLevel: 'error',
    });

    // Create test tables matching our schema
    await testEnv.executeSql(`
      CREATE TABLE users (
        user_id INTEGER,
        name TEXT,
        email VARCHAR(255),
        active BOOLEAN,
        rank TEXT,
        created_at TIMESTAMP,
        updated_at TIMESTAMPTZ,
        metadata JSON
      )
    `);

    await testEnv.executeSql(`
      CREATE TABLE all_types (
        id INTEGER,
        bool_val BOOLEAN,
        smallint_val SMALLINT,
        int_val INTEGER,
        bigint_val BIGINT,
        decimal_val DECIMAL,
        numeric_val NUMERIC,
        real_val REAL,
        double_val DOUBLE PRECISION,
        char_val CHAR(10),
        varchar_val VARCHAR(255),
        text_val TEXT,
        uuid_val UUID,
        date_val DATE,
        time_val TIME,
        timestamp_val TIMESTAMP,
        timestamptz_val TIMESTAMPTZ,
        json_val JSON,
        jsonb_val JSONB
      )
    `);
  }, 120000);

  afterAll(async () => {
    await testEnv.stop();
  });

  it('should handle complete integration flow with filtering', async () => {
    // This is the ONE comprehensive integration test
    // We'll use a filter throughout to prove everything works with filtering enabled

    // Final expected state - only active users with rank >= silver should be visible
    // This tests enum ordinal comparison (bronze < silver < gold < platinum)
    const expectedState = new Map([
      // From initial operations (Alice is platinum rank)
      [
        1,
        {
          user_id: 1,
          name: 'Alice Updated',
          email: 'alice@example.com',
          active: true,
          rank: 'platinum',
        },
      ],

      // From concurrent test (no email field provided, so it's null)
      [
        100,
        {
          user_id: 100,
          name: 'Shared User',
          email: null,
          active: true,
          rank: 'silver',
        },
      ],

      // From late joiner test
      [
        1000,
        {
          user_id: 1000,
          name: 'LateJoiner1',
          email: 'late1@test.com',
          active: true,
          rank: 'gold',
        },
      ],
      [
        1002,
        {
          user_id: 1002,
          name: 'LateJoiner3',
          email: 'late3@test.com',
          active: true,
          rank: 'silver',
        },
      ],
    ]);

    // Create a client and add subscription for active users with rank >= silver
    // This tests enum ordinal comparisons
    const client = testEnv.createClient('integration-test-client');

    await client.subscribe('active-users', {
      query: `
        subscription {
          users(where: {
            _and: [
              { active: { _eq: true } },
              { rank: { _gte: silver } }
            ]
          }) {
            operation
            key
            data {
              user_id
              name
              email
              active
              rank
            }
          }
        }
      `,
      expectedState,
      dataPath: 'users',
    });

    // === BASIC OPERATIONS ===
    // Insert users - one active platinum, one inactive bronze
    // Bronze rank should be filtered out by rank >= silver condition
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (1, 'Alice', 'alice@test.com', true, 'platinum')",
    );

    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (2, 'Bob', 'bob@test.com', false, 'bronze')",
    );

    // Update the active user - test multi-field updates
    await testEnv.executeSql(
      "UPDATE users SET name = 'Alice Updated', email = 'alice@example.com' WHERE user_id = 1",
    );

    // === DELETE OPERATIONS ===
    // Insert and delete an active user
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active) VALUES (3, 'ToDelete', 'delete@test.com', true)",
    );

    await testEnv.executeSql('DELETE FROM users WHERE user_id = 3');

    // === VIEW ENTER/LEAVE ===
    // Test user entering view (inactive -> active)
    await testEnv.executeSql(
      'UPDATE users SET active = true WHERE user_id = 2',
    );

    // Test user leaving view (active -> inactive)
    await testEnv.executeSql(
      'UPDATE users SET active = false WHERE user_id = 2',
    );

    // === CONCURRENT OPERATIONS ===
    // Add a user that will be shared across "concurrent" scenarios
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, active, rank) VALUES (100, 'Shared User', true, 'silver')",
    );

    // === LATE JOINER SIMULATION ===
    // Insert data that would have existed before subscription
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (1000, 'LateJoiner1', 'late1@test.com', true, 'gold')",
    );
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (1001, 'LateJoiner2', 'late2@test.com', false, 'bronze')",
    );
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (1002, 'LateJoiner3', 'late3@test.com', true, 'silver')",
    );

    // === ENUM ORDINAL TEST ===
    // Insert an active user with bronze rank - should NOT appear due to rank < silver
    await testEnv.executeSql(
      "INSERT INTO users (user_id, name, email, active, rank) VALUES (1003, 'BronzeUser', 'bronze@test.com', true, 'bronze')",
    );

    // === TYPE TESTING WITH NULL VALUES ===
    // Test various data types including NULL handling
    await testEnv.executeSql(
      'INSERT INTO users (user_id, name, email, active, created_at, updated_at, metadata) VALUES ' +
        "(2000, 'TypeTest', NULL, true, '2023-12-25 13:45:30', '2023-12-25 13:45:30+00', '{\"key\": \"value\"}')",
    );

    // Update to test metadata changes
    await testEnv.executeSql(
      'UPDATE users SET metadata = \'{"updated": true}\' WHERE user_id = 2000',
    );

    // Remove from view
    await testEnv.executeSql(
      'UPDATE users SET active = false WHERE user_id = 2000',
    );

    // Wait for all events to process and convergence
    await client.waitForCompletion();

    // The test passes if we converged to expectedState
    // No need for individual assertions - the framework handles state comparison
  }, 120000); // 2 minute timeout for comprehensive test

  it('should drop the Materialize subscription as soon as an SSE client disconnects', async () => {
    const subscriptions = async () => {
      const [{ n }] = await testEnv.querySql<{ n: string }>(
        'SELECT count(*) AS n FROM mz_internal.mz_subscriptions',
      );
      return Number(n);
    };
    const before = await subscriptions();

    // A browser-style SSE subscription to a view that stays idle
    const controller = new AbortController();
    const response = await fetch(`http://localhost:${testEnv.port}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        query: 'subscription { users { operation } }',
      }),
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    await testEnv.waitUntil(async () => (await subscriptions()) > before);

    controller.abort();

    await testEnv.waitUntil(async () => (await subscriptions()) === before);
  }, 30000);

  // A subscription over SSE, as a browser opens one, and its messages one at
  // a time: each `next` message's updates of the source, skipping keep-alives
  // A query over HTTP
  const graphql = (query: string, signal?: AbortSignal) =>
    fetch(`http://localhost:${testEnv.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal,
    });

  const subscribeOverSse = async <Update>(query: string, source: string) => {
    const controller = new AbortController();
    const response = await fetch(`http://localhost:${testEnv.port}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let buffered = '';
    const next = async (): Promise<Update[]> => {
      for (;;) {
        const end = buffered.indexOf('\n\n');
        if (end >= 0) {
          const message = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          const data = message
            .split('\n')
            .find((line) => line.startsWith('data:'));
          if (message.startsWith('event: next') && data) {
            return (
              JSON.parse(data.slice('data:'.length)) as {
                data: Record<string, Update[]>;
              }
            ).data[source];
          }
          continue;
        }
        const { value, done } = await reader.read();
        if (done) {
          throw new Error('The stream ended');
        }
        buffered += value;
      }
    };
    return { next, close: () => controller.abort() };
  };

  it("should send one SSE message per timestamp: the snapshot, even when empty, then each later timestamp's updates together", async () => {
    type Update = { operation: string; data: { user_id: number } };
    // Rows no other test writes, so the snapshot is empty
    const subscription = await subscribeOverSse<Update>(
      'subscription { users(where: { user_id: { _gte: 8000, _lt: 9000 } }) { operation data { user_id } } }',
      'users',
    );

    try {
      expect(await subscription.next()).toEqual([]);

      // Two rows in one statement share a timestamp, so they arrive together
      await testEnv.executeSql(
        `INSERT INTO users (user_id, name) VALUES (8001, 'a'), (8002, 'b')`,
      );
      expect(
        (await subscription.next())
          .map((update) => [update.operation, update.data.user_id])
          .sort(),
      ).toEqual([
        ['INSERT', 8001],
        ['INSERT', 8002],
      ]);
    } finally {
      subscription.close();
    }
  }, 30000);

  it('should send an empty snapshot, then complete, for a subscription whose result can never change', async () => {
    type Update = { operation: string; data: { user_id: number } };
    const subscription = await subscribeOverSse<Update>(
      'subscription { users(limit: 0) { operation data { user_id } } }',
      'users',
    );

    try {
      expect(await subscription.next()).toEqual([]);
      // The complete event, then the end of the stream
      await expect(subscription.next()).rejects.toThrow('The stream ended');
    } finally {
      subscription.close();
    }
  }, 30000);

  it('should send only the columns a subscription selects, so a change to any other column sends nothing', async () => {
    type Update = {
      operation: string;
      key: number;
      data: { id: number; name: string };
    };
    // Rows no other test writes. The columns are selected through an alias
    // and a fragment, as clients write them.
    const subscription = await subscribeOverSse<Update>(
      `subscription {
        users(where: { user_id: { _gte: 7000, _lt: 8000 } }) {
          operation
          key
          data { id: user_id ...named }
        }
      }
      fragment named on users { name }`,
      'users',
    );

    try {
      expect(await subscription.next()).toEqual([]);

      await testEnv.executeSql(
        `INSERT INTO users (user_id, name, email) VALUES (7001, 'a', 'a@test.com')`,
      );
      expect(await subscription.next()).toEqual([
        {
          operation: 'INSERT',
          key: 7001,
          data: { id: 7001, name: 'a' },
        },
      ]);

      // email isn't selected, so its change sends nothing, and the next
      // message is name's change
      await testEnv.executeSql(
        `UPDATE users SET email = 'b@test.com' WHERE user_id = 7001`,
      );
      await testEnv.executeSql(
        `UPDATE users SET name = 'b' WHERE user_id = 7001`,
      );
      expect(await subscription.next()).toEqual([
        {
          operation: 'UPDATE',
          key: 7001,
          data: { id: 7001, name: 'b' },
        },
      ]);
    } finally {
      subscription.close();
    }
  }, 30000);

  it("should send an update's whole row, the columns that didn't change too", async () => {
    type Update = {
      operation: string;
      key: number;
      data: { user_id: number; name: string; email: string } | null;
    };
    // Rows no other test writes
    const subscription = await subscribeOverSse<Update>(
      `subscription {
        users(where: { user_id: { _gte: 6000, _lt: 7000 } }) {
          operation
          key
          data { user_id name email }
        }
      }`,
      'users',
    );

    try {
      expect(await subscription.next()).toEqual([]);

      await testEnv.executeSql(
        `INSERT INTO users (user_id, name, email) VALUES (6001, 'a', 'a@test.com')`,
      );
      await subscription.next();

      // Only email changes, and name arrives with its value
      await testEnv.executeSql(
        `UPDATE users SET email = 'b@test.com' WHERE user_id = 6001`,
      );
      expect(await subscription.next()).toEqual([
        {
          operation: 'UPDATE',
          key: 6001,
          data: { user_id: 6001, name: 'a', email: 'b@test.com' },
        },
      ]);

      await testEnv.executeSql(`DELETE FROM users WHERE user_id = 6001`);
      expect(await subscription.next()).toEqual([
        { operation: 'DELETE', key: 6001, data: null },
      ]);
    } finally {
      subscription.close();
    }
  }, 30000);

  describe('queries', () => {
    it('should filter and return custom scalars, such as bigint, numeric, uuid, timestamps and jsonb, in their JSON forms', async () => {
      await testEnv.executeSql(`
        INSERT INTO all_types (id, smallint_val, bigint_val, numeric_val, double_val, uuid_val, timestamptz_val, timestamp_val, date_val, jsonb_val) VALUES
          (1, 7, 9007199254740991, 1234.5678, 2.5, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '2026-01-01 09:30:00+02', '2026-01-01 09:30:00.5', '2026-01-02', '{"side": "buy", "lots": [1, 2]}'),
          (2, 8, 1, 0.5, 1.5, 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '2027-01-01 09:30:00+00', NULL, NULL, NULL)
      `);

      const response = await graphql(`
        {
          all_types(
            where: {
              bigint_val: { _eq: "9007199254740991" }
              numeric_val: { _gt: "1" }
              uuid_val: { _eq: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11" }
              timestamptz_val: { _lt: "2026-06-01T00:00:00Z" }
              smallint_val: { _in: [7] }
              double_val: { _gte: 2.5 }
            }
          ) {
            id
            bigint_val
            numeric_val
            uuid_val
            timestamptz_val
            timestamp_val
            date_val
            jsonb_val
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: {
          all_types: [
            {
              id: 1,
              // JSON numbers, as Hasura sends them by default
              bigint_val: 9007199254740991,
              numeric_val: 1234.5678,
              uuid_val: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
              // ISO 8601, as Postgres writes timestamps in JSON
              timestamptz_val: '2026-01-01T07:30:00+00:00',
              timestamp_val: '2026-01-01T09:30:00.5',
              date_val: '2026-01-02',
              // JSON, not its text
              jsonb_val: { side: 'buy', lots: [1, 2] },
            },
          ],
        },
      });
    });

    it('should return every served type as the database stores it, a char(n) without its trailing padding, and the text "null" apart from null', async () => {
      await testEnv.executeSql(`
        INSERT INTO all_types VALUES
          (3, true, 7, 2147483647, 9007199254740991, 0.1, 12345.678, 1.5, 0.25,
           'AAPL', 'v', 'null', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
           '2026-01-02', '09:30:00.25', '2026-01-01 09:30:00.5', '2026-01-01 09:30:00+02',
           '{"a": [1, null]}', '"str"'),
          (4, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL)
      `);

      const response = await graphql(`
        {
          all_types(where: { id: { _in: [3, 4] } }, order_by: [{ id: asc }]) {
            id
            bool_val
            smallint_val
            int_val
            bigint_val
            decimal_val
            numeric_val
            real_val
            double_val
            char_val
            varchar_val
            text_val
            uuid_val
            date_val
            time_val
            timestamp_val
            timestamptz_val
            json_val
            jsonb_val
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: {
          all_types: [
            {
              id: 3,
              bool_val: true,
              smallint_val: 7,
              int_val: 2147483647,
              bigint_val: 9007199254740991,
              decimal_val: 0.1,
              numeric_val: 12345.678,
              real_val: 1.5,
              double_val: 0.25,
              // Postgres drops a char(n)'s trailing padding when it writes it
              // as text
              char_val: 'AAPL',
              varchar_val: 'v',
              text_val: 'null',
              uuid_val: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
              date_val: '2026-01-02',
              time_val: '09:30:00.25',
              timestamp_val: '2026-01-01T09:30:00.5',
              timestamptz_val: '2026-01-01T07:30:00+00:00',
              json_val: { a: [1, null] },
              jsonb_val: 'str',
            },
            {
              id: 4,
              bool_val: null,
              smallint_val: null,
              int_val: null,
              bigint_val: null,
              decimal_val: null,
              numeric_val: null,
              real_val: null,
              double_val: null,
              char_val: null,
              varchar_val: null,
              text_val: null,
              uuid_val: null,
              date_val: null,
              time_val: null,
              timestamp_val: null,
              timestamptz_val: null,
              json_val: null,
              jsonb_val: null,
            },
          ],
        },
      });
    });

    it('should return the rows in order, up to the limit', async () => {
      await testEnv.executeSql(`
        INSERT INTO users (user_id, name) VALUES
          (9201, 'carol'), (9202, 'alice'), (9203, 'bob')
      `);

      const response = await graphql(`
        {
          users(
            where: { user_id: { _in: [9201, 9202, 9203] } }
            order_by: [{ name: asc }]
            limit: 2
          ) {
            name
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: { users: [{ name: 'alice' }, { name: 'bob' }] },
      });
    });

    it("should return a source's current rows that match the filter, typed as the schema says", async () => {
      await testEnv.executeSql(`
        INSERT INTO users (user_id, name, active, rank) VALUES
          (9001, 'Query One', true, 'gold'),
          (9002, 'Query Two', false, 'bronze')
      `);

      const response = await graphql(`
        {
          users(
            where: { user_id: { _in: [9001, 9002] }, active: { _eq: true } }
          ) {
            user_id
            name
            active
            rank
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: {
          users: [
            { user_id: 9001, name: 'Query One', active: true, rank: 'gold' },
          ],
        },
      });
    });

    it('should end a query in Materialize as soon as its client leaves', async () => {
      const queriesRunning = async () => {
        const [{ n }] = await testEnv.querySql<{ n: string }>(
          'SELECT count(*) AS n FROM mz_internal.mz_active_peeks',
        );
        return Number(n);
      };
      await testEnv.executeSql('CREATE TABLE slow_input (a INT)');
      await testEnv.executeSql(
        'INSERT INTO slow_input SELECT generate_series(1, 50000)',
      );
      await testEnv.executeSql(
        'CREATE VIEW slow_count AS SELECT count(*)::int AS id FROM slow_input x, slow_input y WHERE x.a < y.a',
      );

      const controller = new AbortController();
      const querying = graphql('{ slow_count { id } }', controller.signal);
      await testEnv.waitUntil(async () => (await queriesRunning()) > 0);

      controller.abort();
      await expect(querying).rejects.toThrow();

      // Well within the 30 s time limit that would otherwise end it
      await testEnv.waitUntil(async () => (await queriesRunning()) === 0);
    }, 30000);
  });

  describe('relationships', () => {
    beforeAll(async () => {
      await testEnv.executeSql(
        'CREATE TABLE positions (instrument_id INT, symbol TEXT, net_position BIGINT)',
      );
      await testEnv.executeSql('CREATE TABLE accounts (id INT, name TEXT)');
      await testEnv.executeSql(
        'CREATE TABLE trades (id INT, instrument_id INT, account_id INT, quantity INT)',
      );
      await testEnv.executeSql(
        'CREATE TABLE fills (id INT, trade_id INT, quantity INT)',
      );
      await testEnv.executeSql(`
        INSERT INTO positions VALUES (1, 'AAPL', 600), (2, 'MSFT', 0), (3, 'GOOG', 100)
      `);
      await testEnv.executeSql(`
        INSERT INTO accounts VALUES (1, 'Growth Fund'), (2, 'Income Fund')
      `);
      // Trade 9 has no account, and trade 10 no position
      await testEnv.executeSql(`
        INSERT INTO trades VALUES
          (5, 1, 1, 100), (7, 1, 2, 400), (8, 1, 1, 100),
          (9, 3, NULL, 100), (10, 4, 2, 50)
      `);
    });

    // A subscription's update, and any of its lists' updates beside its data
    type Update = {
      operation?: string;
      key?: unknown;
      data: Record<string, unknown> | null;
      [list: string]: unknown;
    };
    // Updates, and their lists' updates, in one order, by their key, as
    // updates are unordered
    const inOrder = (updates: Update[]): Update[] =>
      updates
        .map(
          (update) =>
            Object.fromEntries(
              Object.entries(update).map(([field, value]) => [
                field,
                Array.isArray(value) && typeof value[0] === 'object'
                  ? inOrder(value as Update[])
                  : value,
              ]),
            ) as Update,
        )
        .sort((a, b) =>
          JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
        );

    it("should nest each position's latest trades under it, each with its account, and give a position with none []", async () => {
      const response = await graphql(`
        {
          positions(
            where: { instrument_id: { _in: [1, 2, 3] } }
            order_by: [{ symbol: asc }]
          ) {
            symbol
            net_position
            trades(order_by: [{ id: desc }], limit: 2) {
              id
              quantity
              accounts {
                name
              }
            }
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: {
          positions: [
            {
              symbol: 'AAPL',
              net_position: 600,
              trades: [
                { id: 8, quantity: 100, accounts: { name: 'Growth Fund' } },
                { id: 7, quantity: 400, accounts: { name: 'Income Fund' } },
              ],
            },
            {
              symbol: 'GOOG',
              net_position: 100,
              trades: [{ id: 9, quantity: 100, accounts: null }],
            },
            { symbol: 'MSFT', net_position: 0, trades: [] },
          ],
        },
      });
    });

    it("should give each trade its position, null when it has none, and that position's trades", async () => {
      const response = await graphql(`
        {
          trades(where: { id: { _in: [8, 9, 10] } }, order_by: [{ id: asc }]) {
            id
            positions {
              symbol
              trades(order_by: [{ id: asc }]) {
                id
              }
            }
          }
        }
      `);

      expect(await response.json()).toEqual({
        data: {
          trades: [
            {
              id: 8,
              positions: {
                symbol: 'AAPL',
                trades: [{ id: 5 }, { id: 7 }, { id: 8 }],
              },
            },
            { id: 9, positions: { symbol: 'GOOG', trades: [{ id: 9 }] } },
            { id: 10, positions: null },
          ],
        },
      });
    });

    it("should serve a table under another name: a query, a subscription and a relationship, each reading the table the source's view names", async () => {
      await testEnv.executeSql(`INSERT INTO positions VALUES (90, 'SIE', 5)`);
      await testEnv.executeSql(`INSERT INTO trades VALUES (90, 90, 1, 5)`);

      const response = await graphql(`
        {
          open_positions(where: { instrumentId: { _eq: 90 } }) {
            symbol
            open_trades {
              id
              open_positions {
                symbol
              }
            }
          }
        }
      `);
      expect(await response.json()).toEqual({
        data: {
          open_positions: [
            {
              symbol: 'SIE',
              open_trades: [{ id: 90, open_positions: { symbol: 'SIE' } }],
            },
          ],
        },
      });

      const subscription = await subscribeOverSse<Update>(
        `subscription {
          open_positions(where: { instrumentId: { _eq: 90 } }) {
            data { symbol }
            open_trades { data { id } }
          }
        }`,
        'open_positions',
      );
      try {
        expect(await subscription.next()).toEqual([
          { data: { symbol: 'SIE' }, open_trades: [{ data: { id: 90 } }] },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it("should serve a name's renamed columns under their new names: selected, filtered and ordered by in a query and a subscription, and inside a related row", async () => {
      await testEnv.executeSql(
        `INSERT INTO positions VALUES (91, 'SAP', 12), (92, 'ASML', 8)`,
      );
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (91, 91, 1, 12), (92, 92, 1, 8)`,
      );

      const response = await graphql(`
        {
          open_trades(
            where: { instrumentId: { _in: [91, 92] } }
            order_by: [{ instrumentId: desc }]
          ) {
            id
            instrumentId
            open_positions {
              instrumentId
              netPosition
            }
          }
        }
      `);
      expect(await response.json()).toEqual({
        data: {
          open_trades: [
            {
              id: 92,
              instrumentId: 92,
              open_positions: { instrumentId: 92, netPosition: 8 },
            },
            {
              id: 91,
              instrumentId: 91,
              open_positions: { instrumentId: 91, netPosition: 12 },
            },
          ],
        },
      });

      const subscription = await subscribeOverSse<Update>(
        `subscription {
          open_positions(
            where: { instrumentId: { _in: [91, 92] }, netPosition: { _gt: 10 } }
          ) {
            operation
            key
            data { instrumentId netPosition }
            open_trades { data { id instrumentId } }
          }
        }`,
        'open_positions',
      );
      try {
        expect(await subscription.next()).toEqual([
          {
            operation: 'INSERT',
            key: 91,
            data: { instrumentId: 91, netPosition: 12 },
            open_trades: [{ data: { id: 91, instrumentId: 91 } }],
          },
        ]);

        await testEnv.executeSql(
          `UPDATE positions SET net_position = 20 WHERE instrument_id = 91`,
        );
        expect(await subscription.next()).toEqual([
          {
            operation: 'UPDATE',
            key: 91,
            data: { instrumentId: 91, netPosition: 20 },
            open_trades: [],
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it("should send each position's latest trades beside its data: the snapshot as a tree, then a new trade and the one it pushes out under an update of the position's key", async () => {
      // Rows the other tests don't read
      await testEnv.executeSql(`INSERT INTO positions VALUES (7, 'TSLA', 30)`);
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (30, 7, 1, 10), (31, 7, 1, 20)`,
      );
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          positions(where: { instrument_id: { _eq: 7 } }) {
            operation
            key
            data { instrument_id symbol }
            trades(order_by: [{ id: desc }], limit: 2) {
              operation
              key
              data { id quantity }
            }
          }
        }`,
        'positions',
      );

      try {
        expect(inOrder(await subscription.next())).toEqual([
          {
            operation: 'INSERT',
            key: 7,
            data: { instrument_id: 7, symbol: 'TSLA' },
            trades: [
              {
                operation: 'INSERT',
                key: 30,
                data: { id: 30, quantity: 10 },
              },
              {
                operation: 'INSERT',
                key: 31,
                data: { id: 31, quantity: 20 },
              },
            ],
          },
        ]);

        // The position's row doesn't change, so its data is null
        await testEnv.executeSql(`INSERT INTO trades VALUES (32, 7, 2, 30)`);
        expect(inOrder(await subscription.next())).toEqual([
          {
            operation: 'UPDATE',
            key: 7,
            data: null,
            trades: [
              {
                operation: 'DELETE',
                key: 30,
                data: null,
              },
              {
                operation: 'INSERT',
                key: 32,
                data: { id: 32, quantity: 30 },
              },
            ],
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it("should send a trade's position inside its data, and each change to the position as an update of each of its trades, with the whole row", async () => {
      // Rows the queries don't read: two NVDA trades, and one whose position
      // doesn't exist yet
      await testEnv.executeSql(`INSERT INTO positions VALUES (5, 'NVDA', 300)`);
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (20, 5, 1, 100), (21, 5, 2, 200), (22, 6, 1, 50)`,
      );
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          trades(where: { id: { _in: [20, 21, 22] } }) {
            operation
            key
            data { id positions { symbol net_position } }
          }
        }`,
        'trades',
      );

      try {
        const nvda = { symbol: 'NVDA', net_position: 300 };
        expect(inOrder(await subscription.next())).toEqual([
          {
            operation: 'INSERT',
            key: 20,
            data: { id: 20, positions: nvda },
          },
          {
            operation: 'INSERT',
            key: 21,
            data: { id: 21, positions: nvda },
          },
          {
            operation: 'INSERT',
            key: 22,
            data: { id: 22, positions: null },
          },
        ]);

        await testEnv.executeSql(
          `UPDATE positions SET net_position = 400 WHERE instrument_id = 5`,
        );
        const changed = { symbol: 'NVDA', net_position: 400 };
        expect(inOrder(await subscription.next())).toEqual([
          {
            operation: 'UPDATE',
            key: 20,
            data: { id: 20, positions: changed },
          },
          {
            operation: 'UPDATE',
            key: 21,
            data: { id: 21, positions: changed },
          },
        ]);

        // Trade 22's position arrives
        await testEnv.executeSql(`INSERT INTO positions VALUES (6, 'AMD', 50)`);
        expect(await subscription.next()).toEqual([
          {
            operation: 'UPDATE',
            key: 22,
            data: { id: 22, positions: { symbol: 'AMD', net_position: 50 } },
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);
    // Subscribes to the given positions with their trades, as positions-app
    // would, and gives the subscription with its snapshot read
    const positionsWithTrades = async (where: string) => {
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          positions(where: ${where}) {
            operation
            key
            data { instrument_id symbol }
            trades { operation key data { id quantity } }
          }
        }`,
        'positions',
      );
      await subscription.next();
      return subscription;
    };

    it("should send a corrected trade under an update of its position's key", async () => {
      await testEnv.executeSql(`INSERT INTO positions VALUES (40, 'AMZN', 30)`);
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (40, 40, 1, 10), (41, 40, 1, 20)`,
      );
      const subscription = await positionsWithTrades(
        '{ instrument_id: { _eq: 40 } }',
      );

      try {
        await testEnv.executeSql(
          `UPDATE trades SET quantity = 15 WHERE id = 40`,
        );
        expect(await subscription.next()).toEqual([
          {
            operation: 'UPDATE',
            key: 40,
            data: null,
            trades: [
              {
                operation: 'UPDATE',
                key: 40,
                data: { id: 40, quantity: 15 },
              },
            ],
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it("should send a closed position's DELETE with its trades' DELETEs", async () => {
      await testEnv.executeSql(`INSERT INTO positions VALUES (45, 'ADBE', 30)`);
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (45, 45, 1, 10), (46, 45, 1, 20)`,
      );
      const subscription = await positionsWithTrades(
        '{ instrument_id: { _eq: 45 } }',
      );

      try {
        await testEnv.executeSql(
          `DELETE FROM positions WHERE instrument_id = 45`,
        );
        expect(inOrder(await subscription.next())).toEqual(
          inOrder([
            {
              operation: 'DELETE',
              key: 45,
              data: null,
              trades: [
                {
                  operation: 'DELETE',
                  key: 45,
                  data: null,
                },
                {
                  operation: 'DELETE',
                  key: 46,
                  data: null,
                },
              ],
            },
          ]),
        );
      } finally {
        subscription.close();
      }
    }, 30000);

    it('should send a trade moved between positions as a DELETE under one and an INSERT under the other', async () => {
      await testEnv.executeSql(
        `INSERT INTO positions VALUES (50, 'META', 10), (51, 'NFLX', 0)`,
      );
      await testEnv.executeSql(`INSERT INTO trades VALUES (50, 50, 1, 10)`);
      const subscription = await positionsWithTrades(
        '{ instrument_id: { _in: [50, 51] } }',
      );

      try {
        await testEnv.executeSql(
          `UPDATE trades SET instrument_id = 51 WHERE id = 50`,
        );
        expect(inOrder(await subscription.next())).toEqual(
          inOrder([
            {
              operation: 'UPDATE',
              key: 50,
              data: null,
              trades: [
                {
                  operation: 'DELETE',
                  key: 50,
                  data: null,
                },
              ],
            },
            {
              operation: 'UPDATE',
              key: 51,
              data: null,
              trades: [
                {
                  operation: 'INSERT',
                  key: 50,
                  data: { id: 50, quantity: 10 },
                },
              ],
            },
          ]),
        );
      } finally {
        subscription.close();
      }
    }, 30000);

    it("should send a change two lists deep under an update of each parent's key: a fill of a position's trade", async () => {
      await testEnv.executeSql(`INSERT INTO positions VALUES (60, 'ORCL', 10)`);
      await testEnv.executeSql(`INSERT INTO trades VALUES (60, 60, 1, 10)`);
      await testEnv.executeSql(`INSERT INTO fills VALUES (600, 60, 5)`);
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          positions(where: { instrument_id: { _eq: 60 } }) {
            operation
            key
            data { instrument_id }
            trades {
              operation
              key
              data { id }
              fills { operation key data { id quantity } }
            }
          }
        }`,
        'positions',
      );

      try {
        await subscription.next();
        await testEnv.executeSql(`INSERT INTO fills VALUES (601, 60, 5)`);
        expect(await subscription.next()).toEqual([
          {
            operation: 'UPDATE',
            key: 60,
            data: null,
            trades: [
              {
                operation: 'UPDATE',
                key: 60,
                data: null,
                fills: [
                  {
                    operation: 'INSERT',
                    key: 601,
                    data: { id: 601, quantity: 5 },
                  },
                ],
              },
            ],
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it('should bring a position entering the top N with its trades, and take one leaving with its trades', async () => {
      await testEnv.executeSql(
        `INSERT INTO positions VALUES (70, 'INTC', 300), (71, 'CSCO', 200), (72, 'IBM', 100)`,
      );
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (70, 70, 1, 10), (71, 71, 1, 10), (72, 72, 1, 10)`,
      );
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          positions(
            where: { instrument_id: { _in: [70, 71, 72] } }
            order_by: [{ net_position: desc }]
            limit: 2
          ) {
            operation
            key
            data { instrument_id }
            trades { operation key data { id } }
          }
        }`,
        'positions',
      );

      try {
        expect(inOrder(await subscription.next())).toEqual(
          inOrder([
            {
              operation: 'INSERT',
              key: 70,
              data: { instrument_id: 70 },
              trades: [{ operation: 'INSERT', key: 70, data: { id: 70 } }],
            },
            {
              operation: 'INSERT',
              key: 71,
              data: { instrument_id: 71 },
              trades: [{ operation: 'INSERT', key: 71, data: { id: 71 } }],
            },
          ]),
        );

        // IBM overtakes both, which pushes CSCO out
        await testEnv.executeSql(
          `UPDATE positions SET net_position = 400 WHERE instrument_id = 72`,
        );
        expect(inOrder(await subscription.next())).toEqual(
          inOrder([
            {
              operation: 'INSERT',
              key: 72,
              data: { instrument_id: 72 },
              trades: [{ operation: 'INSERT', key: 72, data: { id: 72 } }],
            },
            {
              operation: 'DELETE',
              key: 71,
              data: null,
              trades: [{ operation: 'DELETE', key: 71, data: null }],
            },
          ]),
        );
      } finally {
        subscription.close();
      }
    }, 30000);

    it('should answer two aliases of one list, selected with the same arguments, from the same updates', async () => {
      await testEnv.executeSql(`INSERT INTO positions VALUES (80, 'SAP', 10)`);
      await testEnv.executeSql(
        `INSERT INTO trades VALUES (80, 80, 1, 10), (81, 80, 1, 20)`,
      );
      const subscription = await subscribeOverSse<Update>(
        `subscription {
          positions(where: { instrument_id: { _eq: 80 } }) {
            data { instrument_id }
            latest: trades(order_by: [{ id: desc }], limit: 1) { operation data { id } }
            newest: trades(order_by: [{ id: desc }], limit: 1) { data { id } }
          }
        }`,
        'positions',
      );

      try {
        expect(await subscription.next()).toEqual([
          {
            data: { instrument_id: 80 },
            latest: [{ operation: 'INSERT', data: { id: 81 } }],
            newest: [{ data: { id: 81 } }],
          },
        ]);
      } finally {
        subscription.close();
      }
    }, 30000);

    it('should refuse a list inside data, and one list selected twice with different arguments', async () => {
      const refusal = async (subscription: string) =>
        (
          (await (await graphql(subscription)).json()) as {
            errors: { message: string }[];
          }
        ).errors.map((error) => error.message);

      expect(
        await refusal('subscription { positions { data { trades { id } } } }'),
      ).toEqual(["Subscriptions select 'trades' beside 'data', not inside it"]);
      expect(
        await refusal(
          'subscription { positions { a: trades(limit: 1) { key } b: trades(limit: 2) { key } } }',
        ),
      ).toEqual([
        "'trades' is selected twice with different arguments; select it once",
      ]);
    });
  });
});

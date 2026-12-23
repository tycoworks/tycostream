import * as fs from 'fs';
import { PostgresType } from '../common/types.js';
import { OperationType } from './source.types.js';
import type { SourceConfiguration } from './source.types.js';
import * as yaml from 'js-yaml';
import sourcesConfig from './sources.config.js';
import type { Mock } from 'vitest';

vi.mock('fs');
vi.mock('js-yaml');

describe('SourcesConfig', () => {
  const mockYamlContent = `
sources:
  trades:
    primary_key: id
    columns:
      id: int4
      instrument_id: int4
      quantity: int4
      price: numeric
      executed_at: timestamp
  live_pnl:
    primary_key: instrument_id
    columns:
      instrument_id: int4
      symbol: text
      net_position: int8
api:
  trades:
    source: trades
    serve: [query, subscription]
  live_pnl:
    source: live_pnl
    serve: [query, subscription]
`;

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should load source definitions from YAML', () => {
    (fs.readFileSync as Mock).mockReturnValue(mockYamlContent);
    (yaml.load as Mock).mockReturnValue({
      api: {
        trades: { source: 'trades', serve: ['query', 'subscription'] },
        live_pnl: {
          source: 'live_pnl',
          serve: ['query', 'subscription'],
        },
      },
      sources: {
        trades: {
          primary_key: 'id',
          columns: {
            id: 'int4',
            instrument_id: 'int4',
            quantity: 'int4',
            price: 'numeric',
            executed_at: 'timestamp',
          },
        },
        live_pnl: {
          primary_key: 'instrument_id',
          columns: {
            instrument_id: 'int4',
            symbol: 'text',
            net_position: 'int8',
          },
        },
      },
    });

    const config = sourcesConfig();

    expect(config.sources).toBeInstanceOf(Map);
    expect(config.sources.size).toBe(2);
    expect(config.sources.has('trades')).toBe(true);
    expect(config.sources.has('live_pnl')).toBe(true);

    const trades = config.sources.get('trades');
    expect(trades?.primaryKeyField).toBe('id');
    expect(trades?.fields).toHaveLength(5);

    expect(config.enums).toBeInstanceOf(Map);
    expect(config.enums.size).toBe(0); // No enums in this test
  });

  describe('foreign keys', () => {
    const positions = {
      primary_key: 'instrument_id',
      columns: { instrument_id: 'int4', symbol: 'text', net_position: 'int8' },
    };
    const load = (trades: object) => {
      (fs.readFileSync as Mock).mockReturnValue('');
      (yaml.load as Mock).mockReturnValue({
        api: {
          trades: {
            source: 'trades',
            serve: ['query', 'subscription'],
          },
          positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        sources: { trades, positions },
      });
      return sourcesConfig();
    };

    it('should give both sources a relationship from each foreign key, sharing its join: the source one row of the source it references, and that source many of its rows', () => {
      const config = load({
        primary_key: 'id',
        columns: { id: 'int4', instrument_id: 'int4', quantity: 'int4' },
        foreign_keys: { instrument_id: 'positions' },
      });
      const trades = config.sources.get('trades');
      const positions = config.sources.get('positions');

      expect(trades?.relationships).toEqual(
        new Map([
          [
            'positions',
            {
              source: positions,
              column: 'instrument_id',
              relatedColumn: 'instrument_id',
              many: false,
            },
          ],
        ]),
      );
      expect(positions?.relationships).toEqual(
        new Map([
          [
            'trades',
            {
              source: trades,
              column: 'instrument_id',
              relatedColumn: 'instrument_id',
              many: true,
            },
          ],
        ]),
      );
    });

    it('should throw when two foreign keys would give relationships of one name, as two between the same sources do', () => {
      expect(() =>
        load({
          primary_key: 'id',
          columns: { id: 'int4', instrument_id: 'int4', hedge_id: 'int4' },
          foreign_keys: { instrument_id: 'positions', hedge_id: 'positions' },
        }),
      ).toThrow(
        "Source 'trades' would have two relationships named 'positions'",
      );
    });

    it('should throw on a foreign key from a source to itself, whose two relationships would share its name', () => {
      (fs.readFileSync as Mock).mockReturnValue('');
      (yaml.load as Mock).mockReturnValue({
        api: {
          orders: {
            source: 'orders',
            serve: ['query', 'subscription'],
          },
        },
        sources: {
          orders: {
            primary_key: 'id',
            columns: { id: 'int4', parent_id: 'int4' },
            foreign_keys: { parent_id: 'orders' },
          },
        },
      });

      expect(() => sourcesConfig()).toThrow(
        "Source 'orders' would have two relationships named 'orders'",
      );
    });

    it("should throw on a foreign key column the source doesn't have", () => {
      expect(() =>
        load({
          primary_key: 'id',
          columns: { id: 'int4', quantity: 'int4' },
          foreign_keys: { instrument_id: 'positions' },
        }),
      ).toThrow(
        "Foreign key 'instrument_id' not found in columns for source 'trades'",
      );
    });

    it('should throw on a foreign key that references an unknown source', () => {
      expect(() =>
        load({
          primary_key: 'id',
          columns: { id: 'int4', instrument_id: 'int4' },
          foreign_keys: { instrument_id: 'position' },
        }),
      ).toThrow(
        "Foreign key 'instrument_id' of source 'trades' references unknown source 'position'",
      );
    });
  });

  it('should throw error when schema file is missing', () => {
    const error = new Error('ENOENT') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    (fs.readFileSync as Mock).mockImplementation(() => {
      throw error;
    });

    expect(() => sourcesConfig()).toThrow('Schema file not found');
  });

  describe('api', () => {
    const columns = { id: 'int4', instrument_id: 'int4' };
    const load = (api: object | undefined, sources: object) => {
      (fs.readFileSync as Mock).mockReturnValue('');
      (yaml.load as Mock).mockReturnValue({ api, sources });
      return sourcesConfig();
    };
    const positions = { primary_key: 'id', columns };
    const trades = {
      primary_key: 'id',
      columns,
      foreign_keys: { instrument_id: 'positions' },
    };

    it('should throw when the api section is missing or empty', () => {
      for (const api of [undefined, {}]) {
        expect(() => load(api, { positions })).toThrow(
          'Invalid schema file: must contain an "api" section',
        );
      }
    });

    it('should throw on a name without a source, naming it', () => {
      expect(() =>
        load({ positions: { serve: ['query'] } }, { positions }),
      ).toThrow("API name 'positions' missing required 'source' field");
    });

    it('should throw on a serve that is missing, empty, or a bare string, naming its name', () => {
      for (const entry of [
        { source: 'positions' },
        { source: 'positions', serve: [] },
        { source: 'positions', serve: 'query' },
      ]) {
        expect(() => load({ positions: entry }, { positions })).toThrow(
          "API name 'positions' must have a 'serve' list with at least one value",
        );
      }
    });

    it('should throw on a serve value that is neither query nor subscription, listing the supported ones', () => {
      expect(() =>
        load(
          { positions: { source: 'positions', serve: ['query', 'mutation'] } },
          { positions },
        ),
      ).toThrow(
        "API name 'positions' has unsupported serve value 'mutation'. Supported values are: query, subscription",
      );
    });

    it('should throw on the short form, saying a name needs a source and a serve', () => {
      expect(() => load({ positions: 'positions' }, { positions })).toThrow(
        "API name 'positions' must have 'source' and 'serve' fields",
      );
    });

    it('should load what each name serves', () => {
      const config = load(
        {
          positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
          open_trades: { source: 'trades', serve: ['query'] },
        },
        { positions, trades },
      );

      expect(config.sources.get('positions')!.serve).toEqual([
        OperationType.Query,
        OperationType.Subscription,
      ]);
      expect(config.sources.get('open_trades')!.serve).toEqual([
        OperationType.Query,
      ]);
    });

    it('should throw on a name that reads an unknown source', () => {
      expect(() =>
        load(
          {
            open_positions: {
              source: 'position',
              serve: ['query', 'subscription'],
            },
          },
          { positions },
        ),
      ).toThrow("API name 'open_positions' reads unknown source 'position'");
    });

    it('should serve each name under its own, reading its source, and leave a source the api does not list unserved', () => {
      const config = load(
        {
          open_positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        { positions, trades },
      );

      expect([...config.sources.keys()]).toEqual(['open_positions']);
      expect(config.sources.get('open_positions')).toMatchObject({
        name: 'open_positions',
        view: 'positions',
        serve: [OperationType.Query, OperationType.Subscription],
        primaryKeyField: 'id',
      });
    });

    it('should still check a source the api does not list', () => {
      expect(() =>
        load(
          {
            positions: {
              source: 'positions',
              serve: ['query', 'subscription'],
            },
          },
          {
            positions,
            trades: { ...trades, foreign_keys: { missing: 'positions' } },
          },
        ),
      ).toThrow(
        "Foreign key 'missing' not found in columns for source 'trades'",
      );
    });

    it('should serve one source under two names', () => {
      const config = load(
        {
          positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
          open_positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        { positions },
      );

      expect(config.sources.get('positions')?.view).toBe('positions');
      expect(config.sources.get('open_positions')?.view).toBe('positions');
    });

    it('should relate only names the api lists, by those names', () => {
      const config = load(
        {
          open_trades: {
            source: 'trades',
            serve: ['query', 'subscription'],
          },
          positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        { positions, trades },
      );

      expect([
        ...config.sources.get('open_trades')!.relationships!.keys(),
      ]).toEqual(['positions']);
      expect([
        ...config.sources.get('positions')!.relationships!.keys(),
      ]).toEqual(['open_trades']);

      const unrelated = load(
        {
          positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        { positions, trades },
      );
      expect(unrelated.sources.get('positions')!.relationships!.size).toBe(0);
    });

    it('should relate a source listed twice under each of its names', () => {
      const config = load(
        {
          trades: {
            source: 'trades',
            serve: ['query', 'subscription'],
          },
          open_positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
          all_positions: {
            source: 'positions',
            serve: ['query', 'subscription'],
          },
        },
        { positions, trades },
      );

      expect([...config.sources.get('trades')!.relationships!.keys()]).toEqual([
        'open_positions',
        'all_positions',
      ]);
      expect([
        ...config.sources.get('open_positions')!.relationships!.keys(),
      ]).toEqual(['trades']);
      expect([
        ...config.sources.get('all_positions')!.relationships!.keys(),
      ]).toEqual(['trades']);
    });

    describe('columns', () => {
      // Positions, served under its own name with the given columns
      const loadColumns = (columns: unknown) =>
        load(
          { positions: { source: 'positions', serve: ['query'], columns } },
          { positions },
        );
      const namesOf = (config: SourceConfiguration, apiName: string) =>
        config.sources.get(apiName)!.fields.map((field) => field.name);

      it('should serve each column under its new name, reading it by its own, and a column with no new name under its own', () => {
        expect(
          loadColumns({ instrument_id: 'instrumentId' }).sources.get(
            'positions',
          )!.fields,
        ).toEqual([
          { name: 'id', column: 'id', type: PostgresType.Int4 },
          {
            name: 'instrumentId',
            column: 'instrument_id',
            type: PostgresType.Int4,
          },
        ]);
      });

      it("should name the key by its new name, and keep each foreign key's join on the columns", () => {
        const config = load(
          {
            trades: {
              source: 'trades',
              serve: ['query'],
              columns: { instrument_id: 'instrumentId' },
            },
            positions: {
              source: 'positions',
              serve: ['query'],
              columns: { id: 'positionId' },
            },
          },
          { positions, trades },
        );

        expect(config.sources.get('positions')!.primaryKeyField).toBe(
          'positionId',
        );
        expect(
          config.sources.get('trades')!.relationships!.get('positions'),
        ).toMatchObject({ column: 'instrument_id', relatedColumn: 'id' });
        expect(
          config.sources.get('positions')!.relationships!.get('trades'),
        ).toMatchObject({ column: 'id', relatedColumn: 'instrument_id' });
      });

      it('should rename a source served under two names for each name alone', () => {
        const config = load(
          {
            positions: { source: 'positions', serve: ['query'] },
            open_positions: {
              source: 'positions',
              serve: ['query'],
              columns: { instrument_id: 'instrumentId' },
            },
          },
          { positions },
        );

        expect(namesOf(config, 'positions')).toEqual(['id', 'instrument_id']);
        expect(namesOf(config, 'open_positions')).toEqual([
          'id',
          'instrumentId',
        ]);
      });

      it('should rename nothing for an empty columns, as YAML gives one with no value', () => {
        expect(namesOf(loadColumns(null), 'positions')).toEqual([
          'id',
          'instrument_id',
        ]);
      });

      it("should throw on renaming a column the source doesn't have", () => {
        expect(() => loadColumns({ instrument: 'instrumentId' })).toThrow(
          "API name 'positions' renames unknown column 'instrument' of source 'positions'",
        );
      });

      it('should throw on a new name that is empty, or not a string, as a number or an empty value give', () => {
        for (const name of ['', 5, null]) {
          expect(() => loadColumns({ instrument_id: name })).toThrow(
            "API name 'positions' must give column 'instrument_id' a non-empty name",
          );
        }
      });

      it('should throw when two columns would have one name, naming both, but let two swap names', () => {
        expect(() => loadColumns({ instrument_id: 'id' })).toThrow(
          "API name 'positions' would have two fields named 'id': columns 'id' and 'instrument_id'",
        );
        expect(() => loadColumns({ id: 'key', instrument_id: 'key' })).toThrow(
          "API name 'positions' would have two fields named 'key': columns 'id' and 'instrument_id'",
        );
        expect(
          namesOf(
            loadColumns({ id: 'instrument_id', instrument_id: 'id' }),
            'positions',
          ),
        ).toEqual(['instrument_id', 'id']);
      });
    });
  });

  it('should throw on invalid primary key', () => {
    (fs.readFileSync as Mock).mockReturnValue(mockYamlContent);
    (yaml.load as Mock).mockReturnValue({
      api: {
        invalid: {
          source: 'invalid',
          serve: ['query', 'subscription'],
        },
      },
      sources: {
        invalid: {
          primary_key: 'missing_field',
          columns: {
            id: 'int4',
          },
        },
      },
    });

    expect(() => sourcesConfig()).toThrow(
      "Primary key 'missing_field' not found in columns for source 'invalid'",
    );
  });

  it('should throw error for invalid type names', () => {
    (fs.readFileSync as Mock).mockReturnValue('sources with invalid type');
    (yaml.load as Mock).mockReturnValue({
      api: {
        test: { source: 'test', serve: ['query', 'subscription'] },
      },
      sources: {
        test: {
          primary_key: 'id',
          columns: {
            id: 'NotAType',
            value: 'int4',
          },
        },
      },
    });

    expect(() => sourcesConfig()).toThrow(
      "Invalid type 'NotAType' for column 'id' in source 'test': Unsupported type in configuration: NotAType",
    );
  });

  // A one-column source of the given type, as schema.yaml would give it
  const loadColumnOfType = (typeName: string) => {
    (fs.readFileSync as Mock).mockReturnValue('one column');
    (yaml.load as Mock).mockReturnValue({
      api: {
        test: { source: 'test', serve: ['query', 'subscription'] },
      },
      sources: { test: { primary_key: 'id', columns: { id: typeName } } },
    });
    return sourcesConfig().sources.get('test')!.fields[0];
  };

  it.each([
    ['int4', PostgresType.Int4],
    ['int8', PostgresType.Int8],
    ['numeric', PostgresType.Numeric],
    ['varchar', PostgresType.Varchar],
    ['timestamptz', PostgresType.Timestamptz],
    ['jsonb', PostgresType.Jsonb],
  ])(
    "should read a column's type by its name in Postgres's catalog, such as %s",
    (typeName, type) => {
      expect(loadColumnOfType(typeName)).toEqual({
        name: 'id',
        column: 'id',
        type,
      });
    },
  );

  it.each([
    // The SQL name, rather than the catalog's
    'integer',
    // tycostream's old name
    'Integer',
    // Postgres types tycostream doesn't serve, including arrays for now
    'money',
    '_int4',
  ])("should reject '%s', listing the types it serves", (typeName) => {
    expect(() => loadColumnOfType(typeName)).toThrow(
      `Unsupported type in configuration: ${typeName}. Supported types are: int2, int4,`,
    );
  });

  it('should parse enum definitions and attach to fields', () => {
    (fs.readFileSync as Mock).mockReturnValue('test');
    (yaml.load as Mock).mockReturnValue({
      enums: {
        trade_side: ['buy', 'sell'],
        order_status: ['pending', 'filled', 'cancelled'],
      },
      api: {
        trades: { source: 'trades', serve: ['query', 'subscription'] },
      },
      sources: {
        trades: {
          primary_key: 'id',
          columns: {
            id: 'int4',
            side: 'trade_side', // Direct reference to enum
            status: 'order_status', // Direct reference to enum
            notes: 'text', // Regular text field
          },
        },
      },
    });

    const config = sourcesConfig();
    const trades = config.sources.get('trades');

    expect(trades).toBeDefined();
    expect(trades?.fields).toHaveLength(4);

    // Check that enums were parsed
    expect(config.enums.size).toBe(2);
    expect(config.enums.has('trade_side')).toBe(true);
    expect(config.enums.has('order_status')).toBe(true);

    // Check side field has trade_side enum metadata
    const sideField = trades?.fields.find((f) => f.name === 'side');
    expect(sideField?.type).toBe(PostgresType.Text); // Enums are strings at runtime
    expect(sideField?.enumType).toEqual({
      name: 'trade_side',
      values: ['buy', 'sell'],
    });

    // Check status field has order_status enum metadata
    const statusField = trades?.fields.find((f) => f.name === 'status');
    expect(statusField?.type).toBe(PostgresType.Text); // Enums are strings at runtime
    expect(statusField?.enumType).toEqual({
      name: 'order_status',
      values: ['pending', 'filled', 'cancelled'],
    });

    // Check notes field is regular string without enum
    const notesField = trades?.fields.find((f) => f.name === 'notes');
    expect(notesField?.type).toBe(PostgresType.Text);
    expect(notesField?.enumType).toBeUndefined();
  });

  it('should validate enum definitions', () => {
    (fs.readFileSync as Mock).mockReturnValue('test');
    (yaml.load as Mock).mockReturnValue({
      enums: {
        empty_enum: [], // Invalid: empty array
      },
      api: {
        test: { source: 'test', serve: ['query', 'subscription'] },
      },
      sources: {
        test: {
          primary_key: 'id',
          columns: {
            id: 'int4',
          },
        },
      },
    });

    expect(() => sourcesConfig()).toThrow(
      "Enum 'empty_enum' must have at least one value",
    );
  });
});

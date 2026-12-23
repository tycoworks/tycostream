import type {
  SourceDefinition,
  SourceField,
  EnumType,
  SourceConfiguration,
} from '../config/source.types.js';
import { OperationType } from '../config/source.types.js';
import {
  ComparisonOperator,
  LogicalOperator,
  OrderDirection,
  PostgresType,
  RowUpdateType,
} from '../common/types.js';
import {
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
} from 'graphql';

/**
 * The root types' names
 */
export enum RootType {
  Query = 'query_root',
  Subscription = 'subscription_root',
}

/**
 * The arguments a selection of a source's rows takes: every root field's,
 * and every relationship to many rows'
 */
export enum SelectionArgument {
  Where = 'where',
  OrderBy = 'order_by',
  Limit = 'limit',
  Offset = 'offset',
}

/**
 * The fields of every update type
 */
export enum UpdateField {
  Operation = 'operation',
  Key = 'key',
  Data = 'data',
}

// The generated types' names
const ROW_OPERATION_TYPE = 'row_operation';
const ORDER_DIRECTION_TYPE = 'order_by';
const orderByTypeName = (sourceName: string) => `${sourceName}_order_by`;
const boolExpTypeName = (sourceName: string) => `${sourceName}_bool_exp`;
const comparisonTypeName = (typeName: string) => `${typeName}_comparison_exp`;
export const updateTypeName = (sourceName: string) => `${sourceName}_update`;

// Hasura's placeholder: the query root's field when there are no queries, as
// GraphQL needs one
const NO_QUERIES_FIELD = 'no_queries_available';

/**
 * The GraphQL scalars tycostream declares, for the Postgres types GraphQL's
 * own scalars don't fit, each named after its Postgres type
 */
enum CustomScalar {
  SmallInt = 'smallint',
  BigInt = 'bigint',
  Float8 = 'float8',
  Numeric = 'numeric',
  Bpchar = 'bpchar',
  Uuid = 'uuid',
  Timestamp = 'timestamp',
  Timestamptz = 'timestamptz',
  Date = 'date',
  Time = 'time',
  Interval = 'interval',
  Json = 'json',
  Jsonb = 'jsonb',
  Bytea = 'bytea',
}
const CUSTOM_SCALARS: ReadonlySet<string> = new Set(
  Object.values(CustomScalar),
);

/**
 * Each Postgres type's GraphQL scalar: GraphQL's own where one fits, and a
 * custom one for the rest
 */
const SCALARS: Record<PostgresType, string> = {
  [PostgresType.Int2]: CustomScalar.SmallInt,
  [PostgresType.Int4]: GraphQLInt.name,
  [PostgresType.Int8]: CustomScalar.BigInt,
  [PostgresType.Float4]: GraphQLFloat.name,
  [PostgresType.Float8]: CustomScalar.Float8,
  [PostgresType.Numeric]: CustomScalar.Numeric,
  [PostgresType.Text]: GraphQLString.name,
  [PostgresType.Varchar]: GraphQLString.name,
  [PostgresType.Bpchar]: CustomScalar.Bpchar,
  [PostgresType.Bool]: GraphQLBoolean.name,
  [PostgresType.Uuid]: CustomScalar.Uuid,
  [PostgresType.Timestamp]: CustomScalar.Timestamp,
  [PostgresType.Timestamptz]: CustomScalar.Timestamptz,
  [PostgresType.Date]: CustomScalar.Date,
  [PostgresType.Time]: CustomScalar.Time,
  [PostgresType.Interval]: CustomScalar.Interval,
  [PostgresType.Json]: CustomScalar.Json,
  [PostgresType.Jsonb]: CustomScalar.Jsonb,
  [PostgresType.Bytea]: CustomScalar.Bytea,
};

// The text types, whose comparisons add the patterns
const TEXT_TYPES: ReadonlySet<PostgresType> = new Set([
  PostgresType.Text,
  PostgresType.Varchar,
  PostgresType.Bpchar,
]);

/**
 * The comparison operators each kind of field offers in a where filter:
 * every scalar and enum has the base set, and text adds patterns
 */
const BASE_OPERATORS = [
  ComparisonOperator.Eq,
  ComparisonOperator.Neq,
  ComparisonOperator.Gt,
  ComparisonOperator.Gte,
  ComparisonOperator.Lt,
  ComparisonOperator.Lte,
  ComparisonOperator.In,
  ComparisonOperator.Nin,
  ComparisonOperator.IsNull,
];
// Materialize has no SIMILAR TO, so there's no _similar or _nsimilar
const PATTERN_OPERATORS = [
  ComparisonOperator.Like,
  ComparisonOperator.Nlike,
  ComparisonOperator.Ilike,
  ComparisonOperator.Nilike,
  ComparisonOperator.Regex,
  ComparisonOperator.Nregex,
  ComparisonOperator.Iregex,
  ComparisonOperator.Niregex,
];
const STRING_OPERATORS = [...BASE_OPERATORS, ...PATTERN_OPERATORS];

/**
 * Builds a comparison input type: each operator takes a value of the field's
 * type, a list of them for set operators, or a boolean for _is_null
 */
function buildComparisonInput(
  name: string,
  valueType: string,
  operators: ComparisonOperator[],
): string {
  const fields = operators
    .map((operator) => {
      switch (operator) {
        case ComparisonOperator.In:
        case ComparisonOperator.Nin:
          return `      ${operator}: [${valueType}!]`;
        case ComparisonOperator.IsNull:
          return `      ${operator}: ${GraphQLBoolean.name}`;
        default:
          return `      ${operator}: ${valueType}`;
      }
    })
    .join('\n');
  return `    input ${name} {\n${fields}\n    }`;
}

/**
 * Generates GraphQL SDL schema from source configuration
 * Creates type definitions for each source, the root types, and custom types
 */
export function generateSchema(config: SourceConfiguration): string {
  const { sources, enums } = config;

  // Build all the dynamic parts
  const enumTypeDefinitions = buildEnumTypes(enums);
  const enumComparisonTypes = buildEnumComparisonTypes(enums);
  const scalars = scalarsUsed(sources);
  const scalarDeclarations = buildScalarDeclarations(scalars);
  const comparisonTypes = buildComparisonTypes(scalars);
  const expressionInputTypes = buildExpressionInputTypes(sources);
  const orderByInputTypes = buildOrderByInputTypes(sources);
  const sourceTypes = buildSourceTypes(sources);
  const queryRoot = buildQueryRoot(sources);
  const subscriptionRoot = buildSubscriptionRoot(sources);

  const schema = `
    # ================== ENUMS & BASE TYPES ==================

    # Row operation types for subscriptions
    enum ${ROW_OPERATION_TYPE} {
      ${RowUpdateType.Insert}
      ${RowUpdateType.Update}
      ${RowUpdateType.Delete}
    }

    # The ways a column can sort
    enum ${ORDER_DIRECTION_TYPE} {
${Object.values(OrderDirection)
  .map((direction) => `      ${direction}`)
  .join('\n')}
    }

    ${enumTypeDefinitions}

${scalarDeclarations}
    
    # ================== INPUT TYPES ==================

${comparisonTypes}

${enumComparisonTypes}

${expressionInputTypes}

${orderByInputTypes}
    
    # ================== OBJECT TYPES ==================
    
${sourceTypes}
    
    # ================== ROOT TYPES ==================
    
    schema {
      query: ${RootType.Query}
    }

${queryRoot}

${subscriptionRoot}`;

  return schema;
}

/**
 * Build GraphQL enum type definitions from collected enum types
 */
function buildEnumTypes(enumTypes: Map<string, EnumType>): string {
  if (enumTypes.size === 0) {
    return '';
  }

  const enumDefinitions: string[] = [];

  for (const enumType of enumTypes.values()) {
    const values = enumType.values.map((value) => `      ${value}`).join('\n');
    enumDefinitions.push(`    # User-defined enum: ${enumType.name}
    enum ${enumType.name} {
${values}
    }`);
  }

  return enumDefinitions.join('\n\n');
}

/**
 * Build comparison types for each enum
 * Creates enum-specific comparison input types with ordinal operators
 */
function buildEnumComparisonTypes(enumTypes: Map<string, EnumType>): string {
  if (enumTypes.size === 0) {
    return '';
  }

  const comparisonTypes: string[] = [];

  for (const enumType of enumTypes.values()) {
    const enumName = enumType.name;
    comparisonTypes.push(
      `    # Comparison operators for ${enumName} enum\n` +
        buildComparisonInput(
          comparisonTypeName(enumName),
          enumName,
          BASE_OPERATORS,
        ),
    );
  }

  return comparisonTypes.join('\n\n');
}

/**
 * The scalars the sources' columns use, apart from enums, in a fixed order,
 * each with the operators its comparisons offer: the base set, and for text
 * its patterns too. The schema declares and compares only these.
 */
function scalarsUsed(
  sources: Map<string, SourceDefinition>,
): Map<string, ComparisonOperator[]> {
  const used = new Map<string, ComparisonOperator[]>();
  for (const source of sources.values()) {
    for (const field of source.fields) {
      if (!field.enumType) {
        used.set(
          SCALARS[field.type],
          TEXT_TYPES.has(field.type) ? STRING_OPERATORS : BASE_OPERATORS,
        );
      }
    }
  }
  return new Map([...used].sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Declares the scalars that aren't GraphQL's own, such as bigint
 */
function buildScalarDeclarations(
  scalars: Map<string, ComparisonOperator[]>,
): string {
  return [...scalars.keys()]
    .filter((scalar) => CUSTOM_SCALARS.has(scalar))
    .map((scalar) => `    scalar ${scalar}`)
    .join('\n');
}

/**
 * Builds each scalar's comparison input
 */
function buildComparisonTypes(
  scalars: Map<string, ComparisonOperator[]>,
): string {
  return [...scalars]
    .map(([scalar, operators]) =>
      buildComparisonInput(comparisonTypeName(scalar), scalar, operators),
    )
    .join('\n\n');
}

/**
 * Build source types and their update types
 * Creates the object types for each source and their subscription update types
 */
function buildSourceTypes(sources: Map<string, SourceDefinition>): string {
  const types: string[] = [];

  for (const [sourceName, sourceDefinition] of sources) {
    const fields = [
      buildFieldDefinitions(sourceDefinition),
      ...buildRelationshipFields(sourceDefinition),
    ].join('\n');
    const keyField = sourceDefinition.fields.find(
      (field) => field.name === sourceDefinition.primaryKeyField,
    )!;

    types.push(`    # ${sourceName} type
    type ${sourceName} {
${fields}
    }
    
    # ${sourceName} update event: its key, its whole row or null, and its
    # lists' updates beside them
    type ${updateTypeName(sourceName)} {
      ${UpdateField.Operation}: ${ROW_OPERATION_TYPE}!
      ${UpdateField.Key}: ${getFieldType(keyField)}!
      ${UpdateField.Data}: ${sourceName}
${buildListFields(sourceDefinition, updateTypeName).join('\n')}
    }`);
  }

  return types.join('\n\n');
}

/**
 * Build the query root type: a field per name served as a query, taking a
 * selection of its rows
 */
function buildQueryRoot(sources: Map<string, SourceDefinition>): string {
  const fields = Array.from(sources.values())
    .filter((source) => source.serve.includes(OperationType.Query))
    .map(
      (source) =>
        `      ${source.name}(${selectionArguments(source.name)}): [${source.name}!]!`,
    );
  // Nullable, so GraphQL's default resolver gives null
  if (fields.length === 0) {
    fields.push(`      ${NO_QUERIES_FIELD}: ${GraphQLString.name}`);
  }

  return `    # Queries: each source's current rows, once
    type ${RootType.Query} {
${fields.join('\n')}
    }`;
}

/**
 * Build the subscription root type, adding it to the schema: a field per name
 * served as a subscription, taking a selection of its rows
 */
function buildSubscriptionRoot(sources: Map<string, SourceDefinition>): string {
  const fields = Array.from(sources.values())
    .filter((source) => source.serve.includes(OperationType.Subscription))
    .map(
      (source) =>
        `      ${source.name}(${selectionArguments(source.name)}): [${updateTypeName(source.name)}!]!`,
    );
  if (fields.length === 0) {
    return '';
  }

  return `    extend schema {
      subscription: ${RootType.Subscription}
    }

    # Subscriptions: each source's current rows, then every change, as one
    # list of updates per timestamp
    type ${RootType.Subscription} {
${fields.join('\n')}
    }`;
}

/**
 * A source type's relationship fields: one to one row is the related
 * source's type, null when no row matches; then its lists of rows
 */
function buildRelationshipFields(source: SourceDefinition): string[] {
  return [
    ...[...(source.relationships ?? [])]
      .filter(([, { many }]) => !many)
      .map(([field, { source: related }]) => `      ${field}: ${related.name}`),
    ...buildListFields(source, (sourceName) => sourceName),
  ];
}

/**
 * A type's lists, one per relationship to many rows: each a list of the
 * given type of the related source, a row or an update, empty when there
 * are none, taking a selection of the related source's rows, applied per
 * row
 */
function buildListFields(
  source: SourceDefinition,
  typeName: (sourceName: string) => string,
): string[] {
  return [...(source.relationships ?? [])]
    .filter(([, { many }]) => many)
    .map(
      ([field, { source: related }]) =>
        `      ${field}(${selectionArguments(related.name)}): [${typeName(related.name)}!]!`,
    );
}

/**
 * The arguments of a selection of a source's rows: where, order_by, limit
 * and offset
 */
function selectionArguments(sourceName: string): string {
  return [
    `${SelectionArgument.Where}: ${boolExpTypeName(sourceName)}`,
    `${SelectionArgument.OrderBy}: [${orderByTypeName(sourceName)}!]`,
    `${SelectionArgument.Limit}: ${GraphQLInt.name}`,
    `${SelectionArgument.Offset}: ${GraphQLInt.name}`,
  ].join(', ');
}

/**
 * Builds each source's order_by input: each column, and the way it sorts
 */
function buildOrderByInputTypes(
  sources: Map<string, SourceDefinition>,
): string {
  return Array.from(sources.values())
    .map(
      (source) =>
        `    input ${orderByTypeName(source.name)} {\n` +
        source.fields
          .map((field) => `      ${field.name}: ${ORDER_DIRECTION_TYPE}`)
          .join('\n') +
        '\n    }',
    )
    .join('\n\n');
}

/**
 * Build expression input types for all sources
 * Creates expression input types for each source with field comparisons and logical operators
 * Used by subscriptions (where)
 */
function buildExpressionInputTypes(
  sources: Map<string, SourceDefinition>,
): string {
  const inputTypes: string[] = [];

  for (const [sourceName, sourceDefinition] of sources) {
    const fieldComparisons = sourceDefinition.fields
      .map((field) => {
        const comparisonType = getComparisonType(field);
        return `      ${field.name}: ${comparisonType}`;
      })
      .join('\n');

    inputTypes.push(`    # ${sourceName} filter, for its query and subscription
    input ${boolExpTypeName(sourceName)} {
${fieldComparisons}
      ${LogicalOperator.And}: [${boolExpTypeName(sourceName)}!]
      ${LogicalOperator.Or}: [${boolExpTypeName(sourceName)}!]
      ${LogicalOperator.Not}: ${boolExpTypeName(sourceName)}
    }`);
  }

  return inputTypes.join('\n\n');
}

/**
 * Get the appropriate comparison input type for a field
 */
function getComparisonType(field: SourceField): string {
  // Enums use their specific comparison type
  if (field.enumType) {
    return comparisonTypeName(field.enumType.name);
  }

  return comparisonTypeName(SCALARS[field.type]);
}

/**
 * Get the GraphQL type for a field: its enum, or its scalar
 */
function getFieldType(field: SourceField): string {
  return field.enumType ? field.enumType.name : SCALARS[field.type];
}

/**
 * Build field definitions for a source type
 * Maps source fields to GraphQL fields with appropriate types and nullability
 */
function buildFieldDefinitions(sourceDefinition: SourceDefinition): string {
  return sourceDefinition.fields
    .map((field) => {
      const graphqlTypeName = getFieldType(field);
      const nullable =
        field.name !== sourceDefinition.primaryKeyField ? '' : '!';
      return `      ${field.name}: ${graphqlTypeName}${nullable}`;
    })
    .join('\n');
}

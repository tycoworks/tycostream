import { registerAs } from '@nestjs/config';
import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import { Logger } from '@nestjs/common';
import type {
  Relationship,
  YamlSourceConfig,
  YamlSourcesFile,
  SourceDefinition,
  SourceField,
  EnumType,
  SourceConfiguration,
} from './source.types.js';
import { OperationType } from './source.types.js';
import {
  PostgresType,
  postgresTypeName,
  postgresTypeNamed,
} from '../common/types.js';

const logger = new Logger('SourcesConfig');

// A source as schema.yaml lists it: its primary key and its fields
interface ParsedSource {
  primaryKey: string;
  fields: SourceField[];
}

/**
 * Loads and validates source definitions from YAML schema file
 * Resolves all type information at config load time
 * Fails fast with clear error messages if schema is invalid or missing
 */
export default registerAs('sources', (): SourceConfiguration => {
  const sources = new Map<string, SourceDefinition>();
  const enumDefinitions = new Map<string, EnumType>();

  // Get schema file path from environment or use default
  const schemaPath = process.env.SCHEMA_PATH || './schema.yaml';

  try {
    logger.log(`Loading source definitions from: ${schemaPath}`);

    const yamlContent = readFileSync(schemaPath, 'utf-8');
    const yamlData = load(yamlContent) as YamlSourcesFile;

    if (!yamlData?.sources) {
      throw new Error('Invalid schema file: must contain a "sources" section');
    }

    if (!yamlData.api || Object.keys(yamlData.api).length === 0) {
      throw new Error(
        'Invalid schema file: must contain an "api" section naming at least one source to serve',
      );
    }

    // Parse enum definitions if present
    if (yamlData.enums) {
      for (const [enumName, values] of Object.entries(yamlData.enums)) {
        if (!Array.isArray(values) || values.length === 0) {
          throw new Error(`Enum '${enumName}' must have at least one value`);
        }
        enumDefinitions.set(enumName, {
          name: enumName,
          values,
        });
      }
    }

    // Parse each source, as the database has it
    const parsed = new Map<string, ParsedSource>();
    for (const [sourceName, sourceConfig] of Object.entries(yamlData.sources)) {
      if (!sourceConfig.primary_key) {
        throw new Error(
          `Source '${sourceName}' missing required 'primary_key' field`,
        );
      }

      if (
        !sourceConfig.columns ||
        Object.keys(sourceConfig.columns).length === 0
      ) {
        throw new Error(
          `Source '${sourceName}' must have at least one column defined`,
        );
      }

      // Verify primary key exists in columns
      if (!sourceConfig.columns[sourceConfig.primary_key]) {
        throw new Error(
          `Primary key '${sourceConfig.primary_key}' not found in columns for source '${sourceName}'`,
        );
      }

      // Verify each foreign key's column, and the source it references
      for (const [column, referenced] of Object.entries(
        sourceConfig.foreign_keys ?? {},
      )) {
        if (!sourceConfig.columns[column]) {
          throw new Error(
            `Foreign key '${column}' not found in columns for source '${sourceName}'`,
          );
        }
        if (!yamlData.sources[referenced]) {
          throw new Error(
            `Foreign key '${column}' of source '${sourceName}' references unknown source '${referenced}'`,
          );
        }
      }

      // Build field list with type resolution
      const fields: SourceField[] = Object.entries(sourceConfig.columns).map(
        ([name, typeString]) => {
          let field: SourceField;

          // First check if this references an enum
          const enumDef = enumDefinitions.get(typeString);
          if (enumDef) {
            // This is an enum field
            field = {
              name,
              column: name,
              type: PostgresType.Text, // Enums are text in the database
              enumType: enumDef,
            };
          } else {
            // Not an enum, so a Postgres type
            try {
              field = { name, column: name, type: readColumnType(typeString) };
            } catch (error) {
              // Provide better error context
              throw new Error(
                `Invalid type '${typeString}' for column '${name}' in source '${sourceName}': ${error.message}`,
                { cause: error },
              );
            }
          }

          return field;
        },
      );

      parsed.set(sourceName, {
        primaryKey: sourceConfig.primary_key,
        fields,
      });
    }

    // Each name the API serves, reading its source
    for (const [apiName, apiConfig] of Object.entries(yamlData.api)) {
      if (typeof apiConfig !== 'object' || apiConfig === null) {
        throw new Error(
          `API name '${apiName}' must have 'source' and 'serve' fields`,
        );
      }
      const { source: sourceName, serve } = apiConfig;
      if (!sourceName) {
        throw new Error(
          `API name '${apiName}' missing required 'source' field`,
        );
      }
      if (!Array.isArray(serve) || serve.length === 0) {
        throw new Error(
          `API name '${apiName}' must have a 'serve' list with at least one value`,
        );
      }
      const source = parsed.get(sourceName);
      if (!source) {
        throw new Error(
          `API name '${apiName}' reads unknown source '${sourceName}'`,
        );
      }
      const names = new Map(Object.entries(apiConfig.columns ?? {}));
      for (const [column, name] of names) {
        if (!source.fields.some((field) => field.column === column)) {
          throw new Error(
            `API name '${apiName}' renames unknown column '${column}' of source '${sourceName}'`,
          );
        }
        if (typeof name !== 'string' || name === '') {
          throw new Error(
            `API name '${apiName}' must give column '${column}' a non-empty name`,
          );
        }
      }
      // Each column under its name in the API, which only one may have
      const fields = source.fields.map((field) => ({
        ...field,
        name: names.get(field.column) ?? field.column,
      }));
      const byName = new Map<string, string>();
      for (const field of fields) {
        if (byName.has(field.name)) {
          throw new Error(
            `API name '${apiName}' would have two fields named '${field.name}': columns '${byName.get(field.name)}' and '${field.column}'`,
          );
        }
        byName.set(field.name, field.column);
      }
      sources.set(apiName, {
        name: apiName,
        view: sourceName,
        serve: serve.map((value) => readOperationType(apiName, value)),
        primaryKeyField: names.get(source.primaryKey) ?? source.primaryKey,
        fields,
        relationships: new Map(),
      });
    }

    // Relationships, between the names the API serves
    for (const source of sources.values()) {
      addRelationships(source, yamlData.sources[source.view], sources);
    }

    logger.log(
      `Loaded ${sources.size} source definitions: ${Array.from(sources.keys()).join(', ')}`,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      logger.error(`Schema file not found at ${schemaPath}`);
      throw new Error(
        `Schema file not found: ${schemaPath}. Please ensure the file exists or set SCHEMA_PATH environment variable.`,
        { cause: error },
      );
    } else {
      logger.error('Failed to load source definitions');
      throw error;
    }
  }

  return {
    sources,
    enums: enumDefinitions,
  };
});

/**
 * A column's Postgres type, from its name in schema.yaml, which is its name
 * in Postgres's catalog, such as int4 or timestamptz
 */
function readColumnType(typeName: string): PostgresType {
  const type = postgresTypeNamed(typeName);
  if (type === undefined) {
    const supported = Object.values(PostgresType).map(postgresTypeName);
    throw new Error(
      `Unsupported type in configuration: ${typeName}. Supported types are: ${supported.join(', ')}`,
    );
  }
  return type;
}

/**
 * An operation type, from its name in a serve list in schema.yaml, query or
 * subscription
 */
function readOperationType(apiName: string, value: string): OperationType {
  const supported = Object.values(OperationType);
  const operationType = supported.find((type: string) => type === value);
  if (operationType === undefined) {
    throw new Error(
      `API name '${apiName}' has unsupported serve value '${value}'. Supported values are: ${supported.join(', ')}`,
    );
  }
  return operationType;
}

/**
 * Adds both relationships each of a source's foreign keys gives, to each name
 * the API serves the referenced source under
 */
function addRelationships(
  source: SourceDefinition,
  sourceConfig: YamlSourceConfig,
  sources: Map<string, SourceDefinition>,
): void {
  for (const [column, referenced] of Object.entries(
    sourceConfig.foreign_keys ?? {},
  )) {
    for (const target of sources.values()) {
      if (target.view === referenced) {
        addForeignKey(source, column, target);
      }
    }
  }
}

/**
 * Adds both relationships a foreign key gives: to the source, the one row of
 * the target its column references, named after the target; to the target,
 * the source's many rows that reference it, named after the source
 */
export function addForeignKey(
  source: SourceDefinition,
  column: string,
  target: SourceDefinition,
): void {
  const key = target.fields.find(
    (field) => field.name === target.primaryKeyField,
  )!.column;
  relate(source, target.name, {
    source: target,
    column,
    relatedColumn: key,
    many: false,
  });
  relate(target, source.name, {
    source,
    column: key,
    relatedColumn: column,
    many: true,
  });
}

// Gives a source a relationship under a field's name, which only one may have
function relate(
  source: SourceDefinition,
  field: string,
  relationship: Relationship,
): void {
  if (source.relationships!.has(field)) {
    throw new Error(
      `Source '${source.name}' would have two relationships named '${field}': two foreign keys between the same sources, or one from a source to itself, need names of their own, which aren't supported yet`,
    );
  }
  source.relationships!.set(field, relationship);
}

import { describe, it, expect } from 'vitest';
import { bindNamedParams, buildMetabaseExport, toMetabaseSql, ParamBindError, type ParamDecl } from '../../src/services/dbx/sql-params';

const decl = (over: Partial<ParamDecl> & { name: string }): ParamDecl => ({
  value_type: 'text',
  required: false,
  default_value: null,
  options: null,
  ...over,
});

describe('bindNamedParams', () => {
  it('rewrites a single :name to $1', () => {
    const r = bindNamedParams(
      'SELECT * FROM t WHERE id = :id',
      [decl({ name: 'id', value_type: 'number', required: true })],
      { id: 42 },
    );
    expect(r.sql).toBe('SELECT * FROM t WHERE id = $1');
    expect(r.values).toEqual([42]);
    expect(r.usedParams).toEqual(['id']);
  });

  it('reuses the same $N for repeated tokens', () => {
    const r = bindNamedParams(
      'SELECT * FROM t WHERE a = :x OR b = :x',
      [decl({ name: 'x' })],
      { x: 'q' },
    );
    expect(r.sql).toBe('SELECT * FROM t WHERE a = $1 OR b = $1');
    expect(r.values).toEqual(['q']);
  });

  it('preserves the order of distinct tokens', () => {
    const r = bindNamedParams(
      'SELECT * WHERE a=:b AND c=:a AND d=:b',
      [decl({ name: 'a' }), decl({ name: 'b' })],
      { a: 'A', b: 'B' },
    );
    expect(r.sql).toBe('SELECT * WHERE a=$1 AND c=$2 AND d=$1');
    expect(r.values).toEqual(['B', 'A']);
  });

  it('skips :name inside single-quoted strings', () => {
    const r = bindNamedParams(
      "SELECT 'hello :name' AS greet, :name AS who",
      [decl({ name: 'name' })],
      { name: 'roger' },
    );
    expect(r.sql).toBe("SELECT 'hello :name' AS greet, $1 AS who");
    expect(r.values).toEqual(['roger']);
  });

  it('skips :name inside double-quoted identifiers', () => {
    const r = bindNamedParams(
      'SELECT "col:name", :real FROM t',
      [decl({ name: 'real' })],
      { real: 'ok' },
    );
    expect(r.sql).toBe('SELECT "col:name", $1 FROM t');
    expect(r.values).toEqual(['ok']);
  });

  it('skips :name inside line comments', () => {
    const r = bindNamedParams(
      '-- comment :ignored\nSELECT :x',
      [decl({ name: 'x', value_type: 'number' })],
      { x: 1 },
    );
    expect(r.sql).toBe('-- comment :ignored\nSELECT $1');
    expect(r.values).toEqual([1]);
  });

  it('skips :name inside block comments (with nesting)', () => {
    const r = bindNamedParams(
      '/* outer /* :ignored */ */ SELECT :x',
      [decl({ name: 'x', value_type: 'number' })],
      { x: 2 },
    );
    expect(r.sql).toBe('/* outer /* :ignored */ */ SELECT $1');
    expect(r.values).toEqual([2]);
  });

  it('does not treat :: cast as two parameters', () => {
    const r = bindNamedParams(
      "SELECT '5'::int + :n",
      [decl({ name: 'n', value_type: 'number' })],
      { n: 1 },
    );
    expect(r.sql).toBe("SELECT '5'::int + $1");
    expect(r.values).toEqual([1]);
  });

  it('skips :name inside dollar-quoted strings', () => {
    const r = bindNamedParams(
      "SELECT $tag$ has :inside $tag$, :outside",
      [decl({ name: 'outside' })],
      { outside: 'x' },
    );
    expect(r.sql).toBe('SELECT $tag$ has :inside $tag$, $1');
    expect(r.values).toEqual(['x']);
  });

  it('rejects undeclared tokens in SQL', () => {
    expect(() =>
      bindNamedParams('SELECT :x', [], {}),
    ).toThrow(/undeclared parameter :x/);
  });

  it('rejects unknown values supplied at run time', () => {
    expect(() =>
      bindNamedParams('SELECT 1', [decl({ name: 'a' })], { a: 1, bogus: 2 }),
    ).toThrow(/Unknown parameter "bogus"/);
  });

  it('errors when a required param is missing', () => {
    expect(() =>
      bindNamedParams(
        'SELECT :x',
        [decl({ name: 'x', required: true })],
        {},
      ),
    ).toThrow(/Missing required parameter :x/);
  });

  it('uses default_value when the param is not supplied', () => {
    const r = bindNamedParams(
      'SELECT :x',
      [decl({ name: 'x', default_value: 'fallback' })],
      {},
    );
    expect(r.values).toEqual(['fallback']);
  });

  it('coerces number values', () => {
    const r = bindNamedParams(
      'SELECT :n',
      [decl({ name: 'n', value_type: 'number' })],
      { n: '42' },
    );
    expect(r.values).toEqual([42]);
  });

  it('rejects non-numeric values for number params', () => {
    expect(() =>
      bindNamedParams(
        'SELECT :n',
        [decl({ name: 'n', value_type: 'number' })],
        { n: 'abc' },
      ),
    ).toThrow(/must be a number/);
  });

  it('coerces bool values from common encodings', () => {
    const cases: Array<[unknown, boolean]> = [
      [true, true], [false, false],
      ['true', true], ['false', false],
      [1, true], [0, false],
      ['1', true], ['0', false],
    ];
    for (const [raw, expected] of cases) {
      const r = bindNamedParams(
        'SELECT :b',
        [decl({ name: 'b', value_type: 'bool' })],
        { b: raw },
      );
      expect(r.values).toEqual([expected]);
    }
  });

  it('rejects enum values not in options', () => {
    expect(() =>
      bindNamedParams(
        'SELECT :m',
        [decl({ name: 'm', value_type: 'enum', options: ['a', 'b'] })],
        { m: 'c' },
      ),
    ).toThrow(/must be one of \[a, b\]/);
  });

  it('passes through enum values that are in options', () => {
    const r = bindNamedParams(
      'SELECT :m',
      [decl({ name: 'm', value_type: 'enum', options: ['exact', 'contains'] })],
      { m: 'contains' },
    );
    expect(r.values).toEqual(['contains']);
  });

  it('still validates required-but-never-referenced params', () => {
    expect(() =>
      bindNamedParams(
        'SELECT 1',
        [decl({ name: 'x', required: true })],
        {},
      ),
    ).toThrow(/Missing required parameter :x/);
  });

  it('attaches the field name to ParamBindError', () => {
    try {
      bindNamedParams(
        'SELECT :n',
        [decl({ name: 'n', value_type: 'number' })],
        { n: 'abc' },
      );
      expect.fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParamBindError);
      expect((err as ParamBindError).field).toBe('n');
    }
  });
});

describe('toMetabaseSql', () => {
  it('rewrites :name tokens to {{name}}', () => {
    expect(toMetabaseSql('SELECT * FROM t WHERE id = :id')).toBe(
      'SELECT * FROM t WHERE id = {{id}}'
    );
  });

  it('maps repeated tokens to the same variable', () => {
    expect(toMetabaseSql('WHERE a = :x OR b = :x')).toBe(
      'WHERE a = {{x}} OR b = {{x}}'
    );
  });

  it('leaves strings, comments, and casts untouched', () => {
    const sql = [
      "SELECT ':not_a_param', col::text -- :also_not",
      '/* :nor_this */ FROM t WHERE k = :real',
    ].join('\n');
    expect(toMetabaseSql(sql)).toBe(
      [
        "SELECT ':not_a_param', col::text -- :also_not",
        '/* :nor_this */ FROM t WHERE k = {{real}}',
      ].join('\n')
    );
  });

  it('keeps cast on a param: :p::text becomes {{p}}::text', () => {
    expect(toMetabaseSql('WHERE (:p::text IS NULL OR c = :p)')).toBe(
      'WHERE ({{p}}::text IS NULL OR c = {{p}})'
    );
  });

  it('ignores dollar-quoted bodies', () => {
    const sql = 'SELECT $tag$ :hidden $tag$ WHERE x = :seen';
    expect(toMetabaseSql(sql)).toBe('SELECT $tag$ :hidden $tag$ WHERE x = {{seen}}');
  });
});

describe('buildMetabaseExport', () => {
  const decls: ParamDecl[] = [
    { name: 'user_id', value_type: 'number', required: true, default_value: null, options: null },
    { name: 'status', value_type: 'enum', required: false, default_value: 'open', options: ['open', 'done'] },
    { name: 'strict', value_type: 'bool', required: false, default_value: null, options: null },
  ];

  it('emits a header documenting each param plus the rewritten SQL', () => {
    const out = buildMetabaseExport(
      'SELECT * FROM t WHERE u = :user_id AND s = :status',
      decls,
      { name: 'My query' }
    );
    expect(out).toContain('-- Exported from khef saved query "My query"');
    expect(out).toContain('--   {{user_id}} — Number, required');
    expect(out).toContain('--   {{status}} — Text, one of: open, done, optional, default: open');
    expect(out).toContain('--   {{strict}} — Text, true/false, optional');
    expect(out.endsWith('SELECT * FROM t WHERE u = {{user_id}} AND s = {{status}}')).toBe(true);
  });

  it('omits the variables section when there are no params', () => {
    const out = buildMetabaseExport('SELECT 1', [], {});
    expect(out).toBe('-- Exported from khef saved query\n\nSELECT 1');
  });
});

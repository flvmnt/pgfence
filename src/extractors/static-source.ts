/**
 * Shared helpers for reading SQL out of a TypeScript or JavaScript migration without running it.
 *
 * - unwrapTypeCasts: `(queryRunner as any).query(...)` and `false as const` mean the same without the cast.
 * - StaticStrings: the text of a literal, a template or a `+` concatenation whose parts are all
 *   literals or constants of the same file.
 * - findUninspectedUses: places where the database handle goes somewhere the extractor does not
 *   follow (a helper function, a method it does not know). SQL that runs there must be reported as
 *   not analyzed, never skipped silently.
 */

export interface SourceNode {
  type: string;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  range?: [number, number];
  [key: string]: unknown;
}

const TYPE_ONLY_WRAPPERS = new Set([
  'TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'ChainExpression',
]);

function isNode(value: unknown): value is SourceNode {
  return typeof value === 'object' && value !== null && typeof (value as SourceNode).type === 'string';
}

/** Child nodes with the property they sit in. */
function children(node: SourceNode): Array<{ child: SourceNode; key: string }> {
  const found: Array<{ child: SourceNode; key: string }> = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) found.push({ child, key });
    }
  }
  return found;
}

/** Replace every type-only wrapper in the tree by the expression inside it (in place). */
export function unwrapTypeCasts(root: SourceNode): void {
  const unwrap = (value: unknown): unknown => {
    let current = value;
    while (isNode(current) && TYPE_ONLY_WRAPPERS.has(current.type)) current = current.expression;
    return current;
  };
  const visit = (node: SourceNode): void => {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      node[key] = Array.isArray(value) ? value.map(unwrap) : unwrap(value);
    }
    for (const { child } of children(node)) visit(child);
  };
  visit(root);
}

/** Where an identifier stands for a value, not for a name (a parameter, a property, a callee). */
const VALUE_POSITIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  CallExpression: new Set(['arguments']),
  ArrayExpression: new Set(['elements']),
  Property: new Set(['value']),
};
const RESOLVABLE = new Set(['Identifier', 'TemplateLiteral', 'BinaryExpression']);

export interface StaticText {
  value: string;
  range: { startOffset: number; endOffset: number };
}

/** Text of literals and of constants declared exactly once in the file. */
export class StaticStrings {
  private readonly constants = new Map<string, SourceNode>();

  constructor(root: SourceNode) {
    const declared = new Map<string, number>();
    const declare = (pattern: unknown): void => {
      if (!isNode(pattern)) return;
      if (pattern.type === 'Identifier') {
        const name = pattern.name as string;
        declared.set(name, (declared.get(name) ?? 0) + 1);
        return;
      }
      if (pattern.type === 'Property') declare(pattern.value);
      else if (pattern.type === 'AssignmentPattern') declare(pattern.left);
      else if (pattern.type === 'RestElement') declare(pattern.argument);
      else if (pattern.type === 'TSParameterProperty') declare(pattern.parameter);
      else for (const { child } of children(pattern)) declare(child);
    };
    const visit = (node: SourceNode): void => {
      if (node.type === 'VariableDeclaration') {
        for (const declarator of node.declarations as SourceNode[]) {
          declare(declarator.id);
          const id = declarator.id as SourceNode;
          if (node.kind === 'const' && id.type === 'Identifier' && isNode(declarator.init)) {
            this.constants.set(id.name as string, declarator.init);
          }
        }
      }
      for (const param of (Array.isArray(node.params) ? node.params : []) as unknown[]) declare(param);
      if (node.type === 'CatchClause') declare(node.param);
      if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && isNode(node.id)) declare(node.id);
      if (node.type.startsWith('Import') && isNode(node.local)) declare(node.local);
      for (const { child } of children(node)) visit(child);
    };
    visit(root);
    // A name bound twice may be shadowed where it is used: do not guess which one is meant.
    for (const [name, count] of declared) {
      if (count > 1) this.constants.delete(name);
    }
  }

  /** The text of an expression, or null when any part of it is only known at run time. */
  text(node: unknown): StaticText | null {
    if (!isNode(node)) return null;
    const value = this.evaluate(node, new Set());
    if (value === null) return null;
    const [start, end] = node.range ?? [0, 0];
    const isQuoted = node.type === 'Literal' || node.type === 'TemplateLiteral';
    return {
      value,
      range: isQuoted
        ? { startOffset: start + 1, endOffset: Math.max(start + 1, end - 1) }
        : { startOffset: start, endOffset: end },
    };
  }

  /**
   * A copy of a builder call in which every value that is a constant of the same file is a plain
   * literal: `dropTable(TABLE)` reads like `dropTable('users')`. Values only known at run time stay
   * as they are, so the caller still reports them. The original tree is not changed.
   */
  withConstants<T extends SourceNode>(node: T): T {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      const isValue = VALUE_POSITIONS[node.type]?.has(key) === true;
      copy[key] = Array.isArray(value)
        ? value.map((item: unknown) => (isNode(item) ? this.literalOr(item, isValue) : item))
        : isNode(value) ? this.literalOr(value, isValue) : value;
    }
    return copy as T;
  }

  private literalOr(node: SourceNode, isValue: boolean): SourceNode {
    if (isValue && RESOLVABLE.has(node.type)) {
      const value = this.evaluate(node, new Set()) ?? this.numberOf(node, new Set());
      if (value !== null) return { type: 'Literal', value, loc: node.loc, range: node.range };
    }
    return this.withConstants(node);
  }

  private numberOf(node: SourceNode, resolving: ReadonlySet<string>): number | null {
    if (node.type === 'Literal') return typeof node.value === 'number' ? node.value : null;
    if (node.type !== 'Identifier') return null;
    const constant = this.constantOf(node, resolving);
    return constant ? this.numberOf(constant.init, constant.resolving) : null;
  }

  private evaluate(node: SourceNode, resolving: ReadonlySet<string>): string | null {
    switch (node.type) {
      case 'Literal':
        return typeof node.value === 'string' ? node.value : null;
      case 'TemplateLiteral': {
        const quasis = node.quasis as Array<{ value: { cooked: string | null } }>;
        const expressions = node.expressions as SourceNode[];
        let text = '';
        for (const [index, quasi] of quasis.entries()) {
          if (typeof quasi.value.cooked !== 'string') return null;
          text += quasi.value.cooked;
          if (index < expressions.length) {
            const part = this.evaluatePart(expressions[index], resolving);
            if (part === null) return null;
            text += part;
          }
        }
        return text;
      }
      case 'BinaryExpression': {
        if (node.operator !== '+') return null;
        // At least one side must be a string, or `+` would add numbers.
        const left = this.evaluate(node.left as SourceNode, resolving);
        const right = this.evaluate(node.right as SourceNode, resolving);
        if (left === null && right === null) return null;
        const leftPart = left ?? this.evaluatePart(node.left as SourceNode, resolving);
        const rightPart = right ?? this.evaluatePart(node.right as SourceNode, resolving);
        return leftPart === null || rightPart === null ? null : leftPart + rightPart;
      }
      case 'Identifier': {
        const constant = this.constantOf(node, resolving);
        return constant ? this.evaluate(constant.init, constant.resolving) : null;
      }
      default:
        return null;
    }
  }

  /** Like evaluate, but a number is text too: `LIMIT ${1000}`. */
  private evaluatePart(node: SourceNode, resolving: ReadonlySet<string>): string | null {
    if (node.type === 'Literal' && typeof node.value === 'number') return String(node.value);
    if (node.type === 'Identifier') {
      const constant = this.constantOf(node, resolving);
      return constant ? this.evaluatePart(constant.init, constant.resolving) : null;
    }
    return this.evaluate(node, resolving);
  }

  private constantOf(
    node: SourceNode,
    resolving: ReadonlySet<string>,
  ): { init: SourceNode; resolving: ReadonlySet<string> } | null {
    const name = node.name as string;
    const init = this.constants.get(name);
    if (!init || resolving.has(name)) return null;
    return { init, resolving: new Set([...resolving, name]) };
  }
}

export interface UninspectedUse {
  /** What happened to the handle, for the message: `passed to addIndexes()`. */
  description: string;
  line: number;
  column: number;
}

function calleeName(callee: SourceNode | undefined): string {
  if (callee?.type === 'Identifier') return callee.name as string;
  if (callee?.type === 'MemberExpression') {
    const property = callee.property as SourceNode;
    const object = callee.object as SourceNode;
    const owner = object.type === 'ThisExpression' ? 'this.' : object.type === 'Identifier' ? `${object.name as string}.` : '';
    if (property.type === 'Identifier') return owner + (property.name as string);
  }
  return 'a function';
}

/**
 * How the extractor deals with a member of the handle: `always` when it cannot change the database,
 * `called` when it is followed as a call, a chain or a tracked variable but not when it is passed on
 * as a value (`names.map(knex.raw)`), `never` when it is not followed at all.
 */
export type MemberInspection = 'always' | 'called' | 'never';

/** Adds every plain alias of a handle: `const db = knex`. */
export function collectAliases(fn: SourceNode, handles: Set<string>): void {
  const visit = (node: SourceNode): void => {
    if (node.type === 'VariableDeclarator') {
      const id = node.id as SourceNode;
      const init = node.init;
      if (id.type === 'Identifier' && isNode(init) && init.type === 'Identifier' && handles.has(init.name as string)) {
        handles.add(id.name as string);
      }
    }
    for (const { child } of children(node)) visit(child);
  };
  visit(fn);
}

/**
 * Uses of the database handle inside `fn` that the extractor does not follow.
 *
 * `handles` are the names bound to it (the parameter, its aliases, and variables holding a part of
 * it). `inspect` receives the first member read from the handle (`query`, `manager`, `schema`, or
 * `()` for a direct call), with the node that reads it and that node's parent.
 */
export function findUninspectedUses(
  fn: SourceNode,
  handles: ReadonlySet<string>,
  inspect: (member: string, access: SourceNode, parent: SourceNode | undefined) => MemberInspection,
  isInspectedArgument: (call: SourceNode) => boolean = () => false,
): UninspectedUse[] {
  const isFollowed = (member: string, access: SourceNode, parent: SourceNode | undefined): boolean => {
    const inspection = inspect(member, access, parent);
    if (inspection !== 'called') return inspection === 'always';
    if (parent?.type === 'CallExpression') return parent.callee === access;
    if (parent?.type === 'MemberExpression') return parent.object === access;
    if (parent?.type === 'VariableDeclarator') return bindsOnlyHandles(parent.id as SourceNode);
    return parent?.type === 'ExpressionStatement';
  };
  /** Whether every name a declaration introduces is one the extractor tracks. */
  const bindsOnlyHandles = (pattern: SourceNode): boolean => {
    if (pattern.type === 'Identifier') return handles.has(pattern.name as string);
    if (pattern.type !== 'ObjectPattern') return false;
    return (pattern.properties as SourceNode[]).every((property) => {
      const value = property.value;
      if (property.type !== 'Property' || !isNode(value)) return false;
      if (value.type === 'Identifier' && handles.has(value.name as string)) return true;
      const key = property.key as SourceNode;
      return key.type === 'Identifier' && inspect(key.name as string, property, undefined) === 'always';
    });
  };
  const uses: UninspectedUse[] = [];
  const report = (node: SourceNode, description: string): void => {
    const start = node.loc?.start ?? { line: 1, column: 0 };
    uses.push({ description, line: start.line, column: start.column });
  };

  const visit = (node: SourceNode, key: string, ancestors: SourceNode[]): void => {
    const parent = ancestors[ancestors.length - 1];
    if (node.type === 'Identifier' && handles.has(node.name as string) && parent) {
      checkReference(node, key, parent, ancestors[ancestors.length - 2]);
      return;
    }
    for (const { child, key: childKey } of children(node)) {
      if (childKey === 'typeAnnotation' || childKey === 'returnType') continue;
      visit(child, childKey, [...ancestors, node]);
    }
  };

  const checkReference = (node: SourceNode, key: string, parent: SourceNode, grandparent: SourceNode | undefined): void => {
    const name = node.name as string;
    switch (parent.type) {
      case 'MemberExpression': {
        if (key === 'property' && parent.computed !== true) return;
        if (key !== 'object') break;
        const property = parent.property as SourceNode;
        if (parent.computed === true || property.type !== 'Identifier') {
          report(parent, `${name}[...] is used`);
        } else if (!isFollowed(property.name as string, parent, grandparent)) {
          report(parent, `${name}.${property.name as string} is used`);
        }
        return;
      }
      case 'Property':
        // A key, or a binding in a destructuring pattern, is not a use.
        if (grandparent?.type === 'ObjectPattern' || (key === 'key' && parent.shorthand !== true)) return;
        // `{ x: handle }` is seen once as the value; `{ handle }` is one node seen as key and value.
        if (key === 'key') return;
        break;
      case 'VariableDeclarator':
        if (key === 'id' || bindsOnlyHandles(parent.id as SourceNode)) return;
        break;
      case 'CallExpression':
      case 'NewExpression':
        if (key === 'callee') {
          if (inspect('()', parent, grandparent) === 'never') report(parent, `${name}() is called`);
          return;
        }
        if (!isInspectedArgument(parent)) report(parent, `${name} is passed to ${calleeName(parent.callee as SourceNode)}()`);
        return;
      default:
        if (key === 'params' || parent.type === 'AssignmentPattern' || parent.type.startsWith('TS')) return;
    }
    report(node, `${name} is handed over`);
  };

  visit(fn, '', []);
  return uses;
}

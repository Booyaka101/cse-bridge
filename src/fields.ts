/**
 * Google API `?fields=` partial-response parser, validator, and projector.
 *
 * Supports Google's documented partial-response grammar:
 *   fieldMask  := selector (',' selector)*
 *   selector   := segment ('/' segment)* subselect?
 *   segment    := '*' | identifier
 *   subselect  := '(' fieldMask ')'
 *
 * Examples:
 *   - `kind,items`
 *   - `searchInformation/totalResults,queries/request/searchTerms`
 *   - `items(title,link,image(width,height))`
 *   - `*` or `items(*)`
 *
 * Malformed masks (unbalanced parentheses, empty/trailing commas or slashes,
 * illegal characters) fail fast with Google's 400 `INVALID_ARGUMENT` envelope.
 */

import { invalidArgument } from './errors.ts';

/**
 * Recursive field-selection tree node.
 *
 * - `wildcard: true` with `wildcardChild: null` selects all properties verbatim.
 * - `wildcard: true` with `wildcardChild: FieldNode` applies `wildcardChild` to every property.
 * - `fields.get(k) === null` selects property `k` verbatim (leaf).
 * - `fields.get(k) === FieldNode` projects property `k` recursively.
 */
export interface FieldNode {
  wildcard: boolean;
  wildcardChild: FieldNode | null;
  fields: Map<string, FieldNode | null>;
}

export type FieldMask = FieldNode;

const MAX_NESTING_DEPTH = 32;
const IDENT_START = /^[A-Za-z0-9_]$/;
const IDENT_CHAR = /^[A-Za-z0-9_:-]$/;

const OMIT = Symbol('omit');

function createNode(): FieldNode {
  return { wildcard: false, wildcardChild: null, fields: new Map() };
}

function mergeNodeInto(target: FieldNode, source: FieldNode): void {
  if (source.wildcard) {
    if (source.wildcardChild === null) {
      target.wildcard = true;
      target.wildcardChild = null;
    } else if (!target.wildcard) {
      target.wildcard = true;
      target.wildcardChild = cloneNode(source.wildcardChild);
    } else if (target.wildcardChild !== null) {
      mergeNodeInto(target.wildcardChild, source.wildcardChild);
    }
  }
  for (const [key, child] of source.fields) {
    if (child === null) {
      target.fields.set(key, null);
    } else {
      const existing = target.fields.get(key);
      if (existing === undefined) {
        target.fields.set(key, cloneNode(child));
      } else if (existing !== null) {
        mergeNodeInto(existing, child);
      }
      // If existing === null, the whole key is already selected.
    }
  }
}

function cloneNode(node: FieldNode): FieldNode {
  const out = createNode();
  out.wildcard = node.wildcard;
  out.wildcardChild = node.wildcardChild === null ? null : cloneNode(node.wildcardChild);
  for (const [key, child] of node.fields) {
    out.fields.set(key, child === null ? null : cloneNode(child));
  }
  return out;
}

function addPath(root: FieldNode, segments: string[], tail: FieldNode | null): void {
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;

    if (seg === '*') {
      if (isLast) {
        if (tail === null) {
          current.wildcard = true;
          current.wildcardChild = null;
        } else if (!current.wildcard) {
          current.wildcard = true;
          current.wildcardChild = cloneNode(tail);
        } else if (current.wildcardChild !== null) {
          mergeNodeInto(current.wildcardChild, tail);
        }
        return;
      }
      if (!current.wildcard) {
        current.wildcard = true;
        current.wildcardChild = createNode();
      } else if (current.wildcardChild === null) {
        // Whole level is already selected by a bare `*`.
        return;
      }
      current = current.wildcardChild;
      continue;
    }

    if (isLast) {
      if (tail === null) {
        current.fields.set(seg, null);
      } else {
        const existing = current.fields.get(seg);
        if (existing === undefined) {
          current.fields.set(seg, cloneNode(tail));
        } else if (existing !== null) {
          mergeNodeInto(existing, tail);
        }
      }
      return;
    }

    const existing = current.fields.get(seg);
    if (existing === null) {
      // Whole ancestor is already selected; narrower subpath is redundant.
      return;
    }
    if (existing !== undefined) {
      current = existing;
    } else {
      const next = createNode();
      current.fields.set(seg, next);
      current = next;
    }
  }
}

function badFields(raw: string, reason: string): never {
  throw invalidArgument(`Invalid value for parameter 'fields': ${raw}. ${reason}`, 'fields');
}

/**
 * Parse and validate a Google `?fields=` partial-response mask.
 * Throws Google's 400 `INVALID_ARGUMENT` envelope (`invalidArgument`) on malformed input.
 */
export function parseFields(raw: string): FieldMask {
  const input = raw.trim();
  if (input.length === 0) {
    badFields(raw, 'Field mask must not be empty.');
  }

  let pos = 0;
  const len = input.length;

  const skipSpaces = (): void => {
    while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos++;
  };

  const readSegment = (): string => {
    if (pos >= len) badFields(raw, 'Expected a field name.');
    const ch = input[pos]!;
    if (ch === '*') {
      pos++;
      if (pos < len && IDENT_CHAR.test(input[pos]!)) {
        badFields(raw, `Wildcard '*' cannot be combined with '${input[pos]}'.`);
      }
      return '*';
    }
    if (!IDENT_START.test(ch)) {
      badFields(raw, `Unexpected token '${ch}' at position ${pos}.`);
    }
    const start = pos;
    pos++;
    while (pos < len && IDENT_CHAR.test(input[pos]!)) pos++;
    if (pos < len && input[pos] === '*') {
      badFields(raw, `Wildcard '*' cannot be combined with identifier '${input.slice(start, pos)}'.`);
    }
    return input.slice(start, pos);
  };

  const parseList = (depth: number): FieldNode => {
    if (depth > MAX_NESTING_DEPTH) {
      badFields(raw, `Nesting depth exceeds maximum of ${MAX_NESTING_DEPTH}.`);
    }
    const node = createNode();

    while (true) {
      skipSpaces();
      if (pos >= len) badFields(raw, 'Unexpected end of field mask.');

      const segments: string[] = [readSegment()];
      while (pos < len && input[pos] === '/') {
        pos++; // consume '/'
        if (pos >= len) badFields(raw, "Trailing '/' in field mask.");
        segments.push(readSegment());
      }

      let sub: FieldNode | null = null;
      if (pos < len && input[pos] === '(') {
        pos++; // consume '('
        skipSpaces();
        if (pos < len && input[pos] === ')') {
          badFields(raw, "Empty sub-selection '()' is not allowed.");
        }
        sub = parseList(depth + 1);
        skipSpaces();
        if (pos >= len || input[pos] !== ')') {
          badFields(raw, "Unbalanced parentheses: missing ')'.");
        }
        pos++; // consume ')'
      }

      addPath(node, segments, sub);

      skipSpaces();
      if (pos >= len) break;
      const next = input[pos]!;
      if (next === ',') {
        pos++; // consume ','
        skipSpaces();
        if (pos >= len) badFields(raw, "Trailing ',' in field mask.");
        if (input[pos] === ')') badFields(raw, "Trailing ',' before ')'.");
        continue;
      }
      if (next === ')') {
        if (depth === 0) badFields(raw, "Unbalanced parentheses: unexpected ')'.");
        break;
      }
      badFields(raw, `Unexpected token '${next}' at position ${pos}.`);
    }

    return node;
  };

  const mask = parseList(0);
  skipSpaces();
  if (pos !== len) {
    badFields(raw, `Unexpected token '${input[pos]}' at position ${pos}.`);
  }
  return mask;
}

/**
 * Return true if the parsed `?fields=` mask could include `items[].pagemap`
 * (or any nested field inside it). When false, `handleSearch` skips outbound
 * pagemap page fetches completely.
 */
export function fieldsNeedsPagemap(mask: FieldMask): boolean {
  const itemSelectsPagemap = (node: FieldNode | null): boolean => {
    if (node === null) return true;
    if (node.wildcard) return true;
    return node.fields.has('pagemap');
  };

  if (mask.wildcard) {
    if (itemSelectsPagemap(mask.wildcardChild)) return true;
  }
  if (mask.fields.has('items')) {
    return itemSelectsPagemap(mask.fields.get('items') ?? null);
  }
  return false;
}

function effectiveChildMask(mask: FieldNode, key: string): { selected: boolean; child: FieldNode | null } {
  const hasExplicit = mask.fields.has(key);
  const explicit = hasExplicit ? mask.fields.get(key)! : undefined;

  if (hasExplicit && explicit === null) {
    return { selected: true, child: null };
  }
  if (mask.wildcard && mask.wildcardChild === null) {
    return { selected: true, child: null };
  }
  if (hasExplicit && explicit !== undefined && mask.wildcard && mask.wildcardChild !== null) {
    const merged = cloneNode(explicit);
    mergeNodeInto(merged, mask.wildcardChild);
    return { selected: true, child: merged };
  }
  if (hasExplicit && explicit !== undefined) {
    return { selected: true, child: explicit };
  }
  if (mask.wildcard && mask.wildcardChild !== null) {
    return { selected: true, child: mask.wildcardChild };
  }
  return { selected: false, child: null };
}

function projectValue(value: unknown, mask: FieldNode): unknown {
  if (value === undefined || value === null) return OMIT;

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const projected = projectValue(item, mask);
        if (projected !== OMIT) out.push(projected);
      } else if (mask.wildcard && mask.wildcardChild === null) {
        out.push(item);
      }
    }
    return out.length > 0 ? out : OMIT;
  }

  if (typeof value !== 'object') {
    // Primitives cannot be sub-selected by a non-leaf FieldNode.
    return OMIT;
  }

  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;

  for (const key of Object.keys(record)) {
    const prop = record[key];
    if (prop === undefined) continue;
    const { selected, child } = effectiveChildMask(mask, key);
    if (!selected) continue;

    if (child === null) {
      out[key] = prop;
      count++;
    } else {
      const projected = projectValue(prop, child);
      if (projected !== OMIT) {
        out[key] = projected;
        count++;
      }
    }
  }

  return count > 0 ? out : OMIT;
}

/**
 * Recursively project a JSON-serializable response object with a parsed field mask.
 *
 * - Keys absent in the source are omitted (never replaced with `null`).
 * - Arrays apply sub-selections to each element, dropping elements that project empty.
 * - Nested objects or arrays that project empty are omitted; at the root level an
 *   empty match returns `{}`.
 */
export function projectFields<T extends object>(value: T, mask: FieldMask): Partial<T> {
  const projected = projectValue(value, mask);
  if (projected === OMIT || typeof projected !== 'object' || projected === null || Array.isArray(projected)) {
    return {};
  }
  return projected as Partial<T>;
}

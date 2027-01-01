/**
 * Tool JSON Schema sanitization for TRAE SOLO (`llm_utils_chat`):
 * 1. Wraps DSH raw shorthand parameter maps (`{}` or `{ field: schema }`) into `{ type: 'object', properties }`.
 * 2. Lifts draft-3 property-level `required: true` booleans into parent `required: string[]`.
 * 3. Strips DSH's `type: 'json'` placeholder so strict JSON Schema validators accept any JSON value.
 * 4. Inlines all local `$ref` JSON Pointers with cycle-breaking and bounded expansion (0 `$ref` left).
 * @module dsh-llm-trae/schema
 */
const INLINE_BUDGET = 4096;
const SCHEMA_CONTAINER_KEYS = new Set(['properties', 'parameters']);
const SCHEMA_LIKE_KEYS = ['properties', 'items', 'enum', 'oneOf', 'anyOf', 'allOf'];
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isSchemaLike(value) {
    if (!isPlainObject(value))
        return false;
    if (typeof value.type === 'string')
        return true;
    return SCHEMA_LIKE_KEYS.some(key => Object.hasOwn(value, key));
}
function looksLikePropertyMap(source) {
    const keys = Object.keys(source);
    if (keys.length === 0)
        return true;
    for (const key of keys) {
        if (SCHEMA_CONTAINER_KEYS.has(key))
            return false;
    }
    return keys.every(key => isSchemaLike(source[key]));
}
function localRefPointer(ref) {
    const trimmed = ref.trim();
    if (!trimmed.startsWith('#'))
        return { isLocal: false, pointer: '' };
    const ptr = trimmed.slice(1);
    if (ptr === '')
        return { isLocal: true, pointer: '' };
    if (!ptr.startsWith('/'))
        return { isLocal: false, pointer: '' };
    return { isLocal: true, pointer: ptr };
}
function resolveLocalRef(root, pointer) {
    let cur = root;
    const segments = pointer.slice(1).split('/');
    for (const rawSeg of segments) {
        const seg = rawSeg.replaceAll('~1', '/').replaceAll('~0', '~');
        if (Array.isArray(cur)) {
            if (!/^\d+$/.test(seg))
                return undefined;
            const idx = Number(seg);
            if (idx < 0 || idx >= cur.length)
                return undefined;
            cur = cur[idx];
        }
        else if (isPlainObject(cur)) {
            if (!Object.hasOwn(cur, seg))
                return undefined;
            cur = cur[seg];
        }
        else {
            return undefined;
        }
    }
    return cur;
}
function inlineRefs(node, root, chain, budget) {
    if (Array.isArray(node)) {
        return node.map(item => inlineRefs(item, root, chain, budget));
    }
    if (!isPlainObject(node))
        return node;
    if (typeof node.$ref === 'string') {
        const { isLocal, pointer } = localRefPointer(node.$ref);
        if (isLocal && pointer !== '' && !chain.has(pointer) && budget.left > 0) {
            const target = resolveLocalRef(root, pointer);
            if (target !== undefined) {
                budget.left -= 1;
                const nextChain = new Set(chain);
                nextChain.add(pointer);
                return inlineRefs(target, root, nextChain, budget);
            }
        }
        return {};
    }
    const out = {};
    for (const [key, val] of Object.entries(node)) {
        out[key] = inlineRefs(val, root, chain, budget);
    }
    return out;
}
function normalizeNode(node) {
    if (Array.isArray(node))
        return node.map(normalizeNode);
    if (!isPlainObject(node))
        return node;
    const out = {};
    for (const [key, val] of Object.entries(node)) {
        if (key === 'type' && val === 'json')
            continue;
        if (key === 'properties' || key === 'required')
            continue;
        out[key] = normalizeNode(val);
    }
    const liftedRequired = [];
    if (Array.isArray(node.required)) {
        for (const item of node.required) {
            if (typeof item === 'string' && !liftedRequired.includes(item))
                liftedRequired.push(item);
        }
    }
    if (isPlainObject(node.properties)) {
        const nextProps = {};
        for (const [propName, propVal] of Object.entries(node.properties)) {
            if (isPlainObject(propVal)) {
                if (propVal.required === true && !liftedRequired.includes(propName)) {
                    liftedRequired.push(propName);
                }
                const cleaned = normalizeNode(propVal);
                if (isPlainObject(cleaned) && typeof cleaned.required === 'boolean') {
                    delete cleaned.required;
                }
                nextProps[propName] = cleaned;
            }
            else {
                nextProps[propName] = normalizeNode(propVal);
            }
        }
        out.properties = nextProps;
    }
    if (liftedRequired.length > 0) {
        out.required = liftedRequired;
    }
    return out;
}
/**
 * Sanitize one tool's `parameters` JSON Schema for TRAE SOLO backends.
 * @param raw - raw tool parameters schema from DSH or plugin DSL.
 * @returns draft-4/7 compatible `type: "object"` schema with zero `$ref` nodes.
 */
export function sanitizeToolSchema(raw) {
    if (!isPlainObject(raw))
        return { type: 'object', properties: {} };
    const inlined = inlineRefs(raw, raw, new Set(), { left: INLINE_BUDGET });
    const base = isPlainObject(inlined) ? inlined : {};
    if (looksLikePropertyMap(base)) {
        const properties = {};
        const required = [];
        for (const [propName, propVal] of Object.entries(base)) {
            if (isPlainObject(propVal)) {
                if (propVal.required === true && !required.includes(propName)) {
                    required.push(propName);
                }
                const cleaned = normalizeNode(propVal);
                if (isPlainObject(cleaned) && typeof cleaned.required === 'boolean') {
                    delete cleaned.required;
                }
                properties[propName] = cleaned;
            }
            else {
                properties[propName] = normalizeNode(propVal);
            }
        }
        return {
            type: 'object',
            properties,
            ...(required.length > 0 ? { required } : {}),
        };
    }
    const normalized = normalizeNode(base);
    const root = isPlainObject(normalized) ? normalized : {};
    if (typeof root.type !== 'string')
        root.type = 'object';
    if (root.type === 'object' && !isPlainObject(root.properties)) {
        root.properties = {};
    }
    return root;
}

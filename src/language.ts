/**
 * Map label language.
 *
 * The Map Chief basemap tiles carry `name` (local/native) plus a fixed set of
 * `name:<lang>` fields. We rewrite each name-based label `text-field` to prefer
 * the requested language, falling back to the local name — the same in-place
 * rewrite the MapTiler / Mapbox SDKs use. `null` / `'local'` = native names.
 * Maps default to {@link DEFAULT_LANGUAGE} (English), the hosted styles' own
 * default; static maps default to native names.
 *
 * Pure: no `maplibre-gl` import, so the Node-safe `staticMapUrl` helper can use
 * it too.
 */

/** Languages carried by the basemap tiles (`name:<lang>`). */
export const SUPPORTED_LANGUAGES = [
    'ar', 'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fa', 'fi', 'fr',
    'ga', 'he', 'hi', 'hr', 'hu', 'id', 'it', 'ja', 'ko', 'lt', 'lv', 'mr',
    'mt', 'ne', 'nl', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'tr',
    'uk', 'ur', 'vi', 'zh-Hans', 'zh-Hant',
] as const;

export type Language = (typeof SUPPORTED_LANGUAGES)[number];

/** The label language a map shows when none is set: English, falling back to
 *  the local name. Matches the hosted style JSONs and mapchief-gl. */
export const DEFAULT_LANGUAGE = 'en';

/** A language for the map: a supported code, or `'local'` for native names. */
export type MapLanguage = Language | 'local';

/** `'local'` / `'native'` / empty / nullish → `null` (native); else the code. */
export function normalizeLanguage(lang: string | null | undefined): string | null {
    if (lang == null) return null;
    const trimmed = lang.trim();
    const lower = trimmed.toLowerCase();
    if (trimmed === '' || lower === 'local' || lower === 'native') return null;
    return trimmed;
}

/** The font Devanagari labels need: the tiles carry them pre-shaped
 *  (`pgf:name…`) for this font only; in the layer's own font they draw as
 *  missing glyphs. */
const DEVANAGARI_FONT = ['literal', ['Noto Sans Devanagari Regular v1']];
/** Languages written in Devanagari (their `name:<lang>` needs that font). */
const DEVANAGARI_LANGUAGES = new Set(['hi', 'mr', 'ne']);

/**
 * The local name, drawn so it renders: Devanagari in its own font, a script
 * the map can draw as-is, and otherwise (e.g. Arabic or Hebrew without the
 * right-to-left plugin, which would come out as loose letters in the wrong
 * order) the English name instead. Same rules as `protomaps-themes-base`.
 */
function localNameField(): unknown {
    return [
        'case',
        ['==', ['get', 'script'], 'Devanagari'],
        ['format', ['coalesce', ['get', 'pgf:name'], ['get', 'name']], { 'text-font': DEVANAGARI_FONT }],
        ['is-supported-script', ['coalesce', ['get', 'name'], '']],
        ['coalesce', ['get', 'name'], ''],
        ['coalesce', ['get', 'name:en'], ''],
    ];
}

/**
 * Label `text-field` for a language: `name:<lang>` where the feature has it,
 * else the local name (see `localNameField`). `null` → local/native names.
 * The hosted styles and static maps use the same expression.
 */
export function langTextField(lang: string | null): unknown {
    if (!lang) return localNameField();
    if (DEVANAGARI_LANGUAGES.has(lang)) {
        return [
            'case',
            ['any', ['has', `pgf:name:${lang}`], ['has', `name:${lang}`]],
            ['format', ['coalesce', ['get', `pgf:name:${lang}`], ['get', `name:${lang}`]], { 'text-font': DEVANAGARI_FONT }],
            localNameField(),
        ];
    }
    return ['case', ['has', `name:${lang}`], ['get', `name:${lang}`], localNameField()];
}

/** True when a `text-field` is a name-based label (vs e.g. a house number). */
export function isNameTextField(field: unknown): boolean {
    if (field === undefined || field === null) return false;
    return JSON.stringify(field).includes('"name"');
}

type LayerLike = { type?: string; layout?: Record<string, unknown> };
type StyleLike = { layers?: LayerLike[] };

/**
 * Rewrite a style object's name labels to `lang`, in place (load-time). A
 * `null` language writes local/native names (the hosted styles are English).
 */
export function applyLanguageToStyle<T extends StyleLike>(style: T, lang: string | null): T {
    const tf = langTextField(lang);
    for (const layer of style.layers ?? []) {
        const layout = layer.layout;
        const field = layout?.['text-field'];
        if (isNameTextField(field)) layout!['text-field'] = tf;
    }
    return style;
}

import { describe, expect, test } from 'vitest';

import {
    applyLanguageToStyle,
    isNameTextField,
    langTextField,
    normalizeLanguage,
    SUPPORTED_LANGUAGES,
} from './language.js';

describe('normalizeLanguage', () => {
    test('maps local/native/empty/nullish to null, trims, keeps codes', () => {
        expect(normalizeLanguage('en')).toBe('en');
        expect(normalizeLanguage('  fr ')).toBe('fr');
        expect(normalizeLanguage('zh-Hant')).toBe('zh-Hant');
        expect(normalizeLanguage('local')).toBeNull();
        expect(normalizeLanguage('native')).toBeNull();
        expect(normalizeLanguage('')).toBeNull();
        expect(normalizeLanguage(null)).toBeNull();
        expect(normalizeLanguage(undefined)).toBeNull();
    });
});

describe('langTextField', () => {
    const local = langTextField(null) as unknown[];

    test('null → the local name, drawn so it renders', () => {
        expect(local[0]).toBe('case');
        // Devanagari: pre-shaped name in the Devanagari font
        expect(local[1]).toEqual(['==', ['get', 'script'], 'Devanagari']);
        expect(local[2]).toEqual([
            'format',
            ['coalesce', ['get', 'pgf:name'], ['get', 'name']],
            { 'text-font': ['literal', ['Noto Sans Devanagari Regular v1']] },
        ]);
        // a script the map can draw: the name itself; otherwise English
        expect(local[3]).toEqual(['is-supported-script', ['coalesce', ['get', 'name'], '']]);
        expect(local[4]).toEqual(['coalesce', ['get', 'name'], '']);
        expect(local[5]).toEqual(['coalesce', ['get', 'name:en'], '']);
    });

    test('a code → name:<lang> where the feature has it, else the local name', () => {
        expect(langTextField('de')).toEqual(['case', ['has', 'name:de'], ['get', 'name:de'], local]);
        expect(langTextField('en')).toEqual(['case', ['has', 'name:en'], ['get', 'name:en'], local]);
    });

    test('a Devanagari language uses its pre-shaped name and font', () => {
        expect(langTextField('hi')).toEqual([
            'case',
            ['any', ['has', 'pgf:name:hi'], ['has', 'name:hi']],
            [
                'format',
                ['coalesce', ['get', 'pgf:name:hi'], ['get', 'name:hi']],
                { 'text-font': ['literal', ['Noto Sans Devanagari Regular v1']] },
            ],
            local,
        ]);
    });

    test('every field is still recognised as a name label (so it can be rewritten again)', () => {
        for (const lang of [null, 'en', 'hi', 'ar']) expect(isNameTextField(langTextField(lang))).toBe(true);
    });
});

describe('isNameTextField', () => {
    test('true for name labels, false for house numbers / nullish', () => {
        expect(isNameTextField(['coalesce', ['get', 'pgf:name'], ['get', 'name']])).toBe(true);
        expect(isNameTextField(['get', 'addr_housenumber'])).toBe(false);
        expect(isNameTextField(undefined)).toBe(false);
    });
});

describe('applyLanguageToStyle', () => {
    test('rewrites name labels, leaves others; null writes local names', () => {
        const style = {
            layers: [
                { type: 'symbol', layout: { 'text-field': ['coalesce', ['get', 'pgf:name'], ['get', 'name']] } },
                { type: 'symbol', layout: { 'text-field': ['get', 'addr_housenumber'] } },
            ],
        };
        applyLanguageToStyle(style, 'fr');
        expect(style.layers[0]!.layout['text-field']).toEqual(langTextField('fr'));
        expect(style.layers[1]!.layout['text-field']).toEqual(['get', 'addr_housenumber']);

        const hosted = { layers: [{ type: 'symbol', layout: { 'text-field': langTextField('en') } }] };
        applyLanguageToStyle(hosted, null);
        expect(hosted.layers[0]!.layout['text-field']).toEqual(langTextField(null));
    });
});

describe('SUPPORTED_LANGUAGES', () => {
    test('unique, includes common codes', () => {
        expect(new Set(SUPPORTED_LANGUAGES).size).toBe(SUPPORTED_LANGUAGES.length);
        expect(SUPPORTED_LANGUAGES).toContain('en');
        expect(SUPPORTED_LANGUAGES).toContain('nl');
        expect(SUPPORTED_LANGUAGES).toContain('zh-Hant');
    });
});

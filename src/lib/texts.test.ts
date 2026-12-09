import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LANGUAGES, TEXTS, languageOf, text } from './texts';

const PAIR = 'Pair with hub';
const PAIR_HINT =
    'Press "Pair with hub", then press the action button on the underside of the hub within 60 seconds. Save the settings afterwards.';

function i18n(lang: string): Record<string, string> {
    return JSON.parse(fs.readFileSync(path.join(__dirname, `../../admin/i18n/${lang}.json`), 'utf8'));
}

function placeholders(value: string): string[] {
    return (value.match(/\{\d+\}/g) ?? []).sort();
}

describe('admin texts', () => {
    it('covers every admin language for every text, translated and with the same placeholders', () => {
        for (const [key, byLang] of Object.entries(TEXTS)) {
            expect(Object.keys(byLang).sort(), key).to.deep.equal([...LANGUAGES].sort());
            for (const lang of LANGUAGES) {
                const value: string = byLang[lang];
                expect(value.trim(), `${key}.${lang}`).to.not.equal('');
                expect(placeholders(value), `${key}.${lang}`).to.deep.equal(placeholders(byLang.en));
                if (lang !== 'en') {
                    expect(value, `${key}.${lang}`).to.not.equal(byLang.en);
                }
            }
        }
    });

    it('quotes the pairing button exactly as the admin page labels it', () => {
        for (const lang of LANGUAGES) {
            const labels = i18n(lang);
            const button = labels[PAIR];
            expect(button, lang).to.be.a('string').and.not.equal('');
            expect(TEXTS.found[lang], `found.${lang}`).to.include(button);
            expect(TEXTS.pairFailed[lang], `pairFailed.${lang}`).to.include(button);
            expect(labels[PAIR_HINT], `pairHint.${lang}`).to.include(button);
        }
    });

    it('takes the system language only when admin supports it', () => {
        expect(languageOf('de')).to.equal('de');
        expect(languageOf('zh-cn')).to.equal('zh-cn');
        expect(languageOf('uk')).to.equal('uk');
        for (const value of [undefined, null, '', 'DE', 'zh', 'xx', ' de', 42, {}, ['de']]) {
            expect(languageOf(value), JSON.stringify(value)).to.equal('en');
        }
    });

    it('inserts placeholder values as plain text', () => {
        expect(text('fr', 'found', '10.0.0.2')).to.include('10.0.0.2');
        expect(text('en', 'pairFailed', '$& $1 {0}')).to.match(/^Pairing failed: \$& \$1 \{0\}\. /);
        expect(text('de', 'notConnected')).to.equal('Keine Verbindung zum Hub.');
    });
});

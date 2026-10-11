# Internationalization (Lingui) & Locale Catalogs

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/web/e2e/ui-locale.spec.ts](apps/web/e2e/ui-locale.spec.ts)
- [apps/web/lingui.config.ts](apps/web/lingui.config.ts)
- [apps/web/scripts/translations-de.json](apps/web/scripts/translations-de.json)
- [apps/web/scripts/translations-es.json](apps/web/scripts/translations-es.json)
- [apps/web/scripts/translations-hi.json](apps/web/scripts/translations-hi.json)
- [apps/web/scripts/translations-ko.json](apps/web/scripts/translations-ko.json)
- [apps/web/scripts/translations-pt-BR.json](apps/web/scripts/translations-pt-BR.json)
- [apps/web/scripts/translations-tr.json](apps/web/scripts/translations-tr.json)
- [apps/web/scripts/translations-zh-CN.json](apps/web/scripts/translations-zh-CN.json)
- [apps/web/src/lib/i18n-activate.test.ts](apps/web/src/lib/i18n-activate.test.ts)
- [apps/web/src/lib/i18n-catalog.test.ts](apps/web/src/lib/i18n-catalog.test.ts)
- [apps/web/src/lib/i18n.ts](apps/web/src/lib/i18n.ts)
- [apps/web/src/lib/ui-locale.test.ts](apps/web/src/lib/ui-locale.test.ts)
- [apps/web/src/lib/ui-locale.ts](apps/web/src/lib/ui-locale.ts)
- [apps/web/src/locales/de/messages.po](apps/web/src/locales/de/messages.po)
- [apps/web/src/locales/en/messages.po](apps/web/src/locales/en/messages.po)
- [apps/web/src/locales/es/messages.po](apps/web/src/locales/es/messages.po)
- [apps/web/src/locales/fr/messages.po](apps/web/src/locales/fr/messages.po)
- [apps/web/src/locales/hi/messages.po](apps/web/src/locales/hi/messages.po)
- [apps/web/src/locales/ko/messages.po](apps/web/src/locales/ko/messages.po)
- [apps/web/src/locales/pt-BR/messages.po](apps/web/src/locales/pt-BR/messages.po)
- [apps/web/src/locales/ru/messages.po](apps/web/src/locales/ru/messages.po)
- [apps/web/src/locales/tr/messages.po](apps/web/src/locales/tr/messages.po)
- [apps/web/src/locales/zh-CN/messages.po](apps/web/src/locales/zh-CN/messages.po)

</details>



This page details the internationalization (i18n) implementation within the Rakazo web application, focusing on the use of LinguiJS for managing translations, locale catalog generation, UI locale detection, and handling Right-to-Left (RTL) text direction. It also touches upon the i18n approach for the mobile application and the marketing website.

## LinguiJS Configuration and Catalogs

Rakazo's web application uses LinguiJS for internationalization. LinguiJS is a powerful and flexible i18n library that allows for message extraction, translation, and runtime message formatting.

The core configuration for LinguiJS in the web application is defined in `apps/web/lingui.config.ts` [apps/web/lingui.config.ts](). This configuration specifies:
*   `locales`: An array of supported locales, including `en` (English, the source locale), `de` (German), `es` (Spanish), `hi` (Hindi), `ko` (Korean), `pt-BR` (Brazilian Portuguese), `tr` (Turkish), `zh-CN` (Simplified Chinese), `ru` (Russian), and `fr` (French).
*   `sourceLocale`: Set to `en`, indicating that English is the primary language from which messages are extracted.
*   `catalogs`: Defines where translation catalogs are located and how they are managed. For the web app, catalogs are found in `src/locales/{locale}/messages`.
*   `format`: Specifies the format for the message catalogs as `po` (Portable Object).

LinguiJS extracts translatable messages from the source code and stores them in `.po` files. Each supported locale has its own `.po` file, for example, `apps/web/src/locales/ko/messages.po` [apps/web/src/locales/ko/messages.po:1-18](), `apps/web/src/locales/de/messages.po` [apps/web/src/locales/de/messages.po:1-18](), `apps/web/src/locales/hi/messages.po` [apps/web/src/locales/hi/messages.po:1-18](), `apps/web/src/locales/pt-BR/messages.po` [apps/web/src/locales/pt-BR/messages.po:1-18](), `apps/web/src/locales/tr/messages.po` [apps/web/src/locales/tr/messages.po:1-18](), `apps/web/src/locales/es/messages.po` [apps/web/src/locales/es/messages.po:1-18](), `apps/web/src/locales/zh-CN/messages.po` [apps/web/src/locales/zh-CN/messages.po:1-18](), `apps/web/src/locales/ru/messages.po` [apps/web/src/locales/ru/messages.po:1-18](), and `apps/web/src/locales/fr/messages.po` [apps/web/src/locales/fr/messages.po:1-18](). These files contain key-value pairs where `msgid` is the original English string and `msgstr` is its translation in the respective language.

For example, in the Korean catalog:
```po
msgid " (unread)"
msgstr " (읽지 않음)"
```
[apps/web/src/locales/ko/messages.po:17-18]()

These `.po` files are compiled into JavaScript objects (JSON files) during the build process, which are used at runtime by the LinguiJS library to provide translations. The `translations-*.json` scripts, such as `apps/web/scripts/translations-ko.json` [apps/web/scripts/translations-ko.json:1-18]() and `apps/web/scripts/translations-de.json` [apps/web/scripts/translations-de.json:1-18](), represent these compiled catalogs.

```mermaid
graph TD
    SourceCode["React Components"] --> Extractor["LinguiJS Extractor"]
    Extractor --> PoFile["apps/web/src/locales/en/messages.po"]
    PoFile --> Translators["Translators"]
    Translators --> LocalePo["apps/web/src/locales/{locale}/messages.po"]
    LocalePo --> Compiler["LinguiJS Compiler"]
    Compiler --> JsonScript["apps/web/scripts/translations-{locale}.json"]
    JsonScript --> Runtime["Web Application Runtime"]
    Runtime --> LocalizedUI["Localized UI"]
```
Title: LinguiJS Internationalization Workflow
Sources: [apps/web/lingui.config.ts](), [apps/web/src/locales/ko/messages.po:17-18](), [apps/web/scripts/translations-ko.json:1-18]()

## Web i18n: Activation and Locale Detection

The web application activates LinguiJS by loading the appropriate locale catalog and setting up the `i18n` instance. This is handled in `apps/web/src/lib/i18n.ts` [apps/web/src/lib/i18n.ts]().

The `i18n` instance is initialized with supported locales and message catalogs. The `loadCatalog` function dynamically imports the JSON catalog for a given locale [apps/web/src/lib/i18n.ts:10-16](). The `activate` function sets the active locale and assigns the `dir` attribute on `document.documentElement` to support Right-to-Left (RTL) languages [apps/web/src/lib/i18n.ts:18-27]().

The UI locale is detected using the `getUILocale` function from `apps/web/src/lib/ui-locale.ts` [apps/web/src/lib/ui-locale.ts:10-18](), evaluating:
1. The `lang` attribute of `document.documentElement`.
2. The `navigator.language` property.
3. A fallback default locale (`en`).

The `isRTL` function in `apps/web/src/lib/ui-locale.ts` [apps/web/src/lib/ui-locale.ts:20-22]() checks if a given locale is a Right-to-Left language. Verification tests are housed in `apps/web/src/lib/i18n-activate.test.ts` [apps/web/src/lib/i18n-activate.test.ts](), `apps/web/src/lib/ui-locale.test.ts` [apps/web/src/lib/ui-locale.test.ts](), and `apps/web/e2e/ui-locale.spec.ts` [apps/web/e2e/ui-locale.spec.ts]().

```mermaid
graph TD
    Browser["User Browser"] --> Detect["getUILocale apps/web/src/lib/ui-locale.ts"]
    Detect --> Activate["i18n.activate apps/web/src/lib/i18n.ts"]
    Activate --> LoadCat["loadCatalog apps/web/src/lib/i18n.ts"]
    LoadCat --> JsonImport["apps/web/scripts/translations-{locale}.json"]
    JsonImport --> LinguiInstance["LinguiJS i18n instance"]
    LinguiInstance --> CheckRTL["isRTL apps/web/src/lib/ui-locale.ts"]
    CheckRTL --> RenderUI["Render Localized UI"]
```
Title: Web i18n Activation and Locale Detection
Sources: [apps/web/src/lib/i18n.ts:10-27](), [apps/web/src/lib/ui-locale.ts:10-22]()

## Mobile Locale Modules

The mobile application (built with Expo and React Native) incorporates internationalization tailored to native capabilities. The `apps/mobile/lib/i18n.ts` []() file initializes the mobile i18n engine. Locale detection runs via `apps/mobile/lib/ui-locale.ts` [], leveraging platform-specific locale settings, verified by `apps/mobile/lib/ui-locale.test.ts` []. RTL layouts on mobile rely on `apps/mobile/lib/ui-direction.ts` [] and `apps/mobile/lib/ui-direction.test.ts` [].

Sources: [apps/mobile/lib/i18n.ts](), [apps/mobile/lib/ui-locale.ts](), [apps/mobile/lib/ui-direction.ts]()

## Marketing Website (www) i18n

The marketing website (`apps/www`) handles internationalization for static content and marketing pages, supporting multiple locales via routing and locale-specific metadata variants.

Sources: [10.1. www Pages, Components & Product Demo]()

---


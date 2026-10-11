# Voice: Dictation & Text-to-Speech

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/http-body.ts](apps/api/src/http-body.ts)
- [apps/api/src/voice.test.ts](apps/api/src/voice.test.ts)
- [apps/api/src/voice.ts](apps/api/src/voice.ts)
- [apps/mobile/app/(settings)/voice.tsx](apps/mobile/app/(settings)/voice.tsx)
- [apps/mobile/app/bot-settings.tsx](apps/mobile/app/bot-settings.tsx)
- [apps/mobile/assets/sounds/wait-hollow-01.m4a](apps/mobile/assets/sounds/wait-hollow-01.m4a)
- [apps/mobile/assets/sounds/wait-hollow-02.m4a](apps/mobile/assets/sounds/wait-hollow-02.m4a)
- [apps/mobile/assets/sounds/wait-hollow-03.m4a](apps/mobile/assets/sounds/wait-hollow-03.m4a)
- [apps/mobile/assets/sounds/wait-hollow-04.m4a](apps/mobile/assets/sounds/wait-hollow-04.m4a)
- [apps/mobile/assets/sounds/wait-hollow-05.m4a](apps/mobile/assets/sounds/wait-hollow-05.m4a)
- [apps/mobile/assets/sounds/wait-hollow-06.m4a](apps/mobile/assets/sounds/wait-hollow-06.m4a)
- [apps/mobile/assets/sounds/wait-hollow-07.m4a](apps/mobile/assets/sounds/wait-hollow-07.m4a)
- [apps/mobile/assets/sounds/wait-hollow-08.m4a](apps/mobile/assets/sounds/wait-hollow-08.m4a)
- [apps/mobile/assets/sounds/wait-hollow-09.m4a](apps/mobile/assets/sounds/wait-hollow-09.m4a)
- [apps/mobile/components/menu-picker.tsx](apps/mobile/components/menu-picker.tsx)
- [apps/mobile/lib/bot-settings-voice.test.tsx](apps/mobile/lib/bot-settings-voice.test.tsx)
- [apps/mobile/lib/bot-voices.test.ts](apps/mobile/lib/bot-voices.test.ts)
- [apps/mobile/lib/bot-voices.ts](apps/mobile/lib/bot-voices.ts)
- [apps/mobile/lib/call-session.test.ts](apps/mobile/lib/call-session.test.ts)
- [apps/mobile/lib/call-session.ts](apps/mobile/lib/call-session.ts)
- [apps/mobile/lib/voice-assignment.test.ts](apps/mobile/lib/voice-assignment.test.ts)
- [apps/mobile/lib/voice-assignment.ts](apps/mobile/lib/voice-assignment.ts)
- [apps/mobile/lib/voice-call-entry.test.ts](apps/mobile/lib/voice-call-entry.test.ts)
- [apps/mobile/lib/voice-call-entry.ts](apps/mobile/lib/voice-call-entry.ts)
- [apps/mobile/lib/voice-settings.test.tsx](apps/mobile/lib/voice-settings.test.tsx)
- [apps/mobile/lib/voice.test.ts](apps/mobile/lib/voice.test.ts)
- [apps/mobile/lib/voice.ts](apps/mobile/lib/voice.ts)
- [apps/web/e2e/computer-screen-error.spec.ts](apps/web/e2e/computer-screen-error.spec.ts)
- [apps/web/e2e/voice.spec.ts](apps/web/e2e/voice.spec.ts)
- [apps/web/src/lib/call-session.test.ts](apps/web/src/lib/call-session.test.ts)
- [apps/web/src/lib/call-session.ts](apps/web/src/lib/call-session.ts)
- [apps/web/src/lib/computer-screen.test.ts](apps/web/src/lib/computer-screen.test.ts)
- [apps/web/src/lib/computer-screen.ts](apps/web/src/lib/computer-screen.ts)
- [apps/web/src/pages/VoiceSettingsOverlay.tsx](apps/web/src/pages/VoiceSettingsOverlay.tsx)
- [packages/adapters/src/cartesia-voice.ts](packages/adapters/src/cartesia-voice.ts)
- [packages/adapters/src/elevenlabs-voice.ts](packages/adapters/src/elevenlabs-voice.ts)
- [packages/adapters/src/fish-audio-voice.ts](packages/adapters/src/fish-audio-voice.ts)
- [packages/adapters/src/openai-voice.ts](packages/adapters/src/openai-voice.ts)
- [packages/adapters/src/voice-factory.test.ts](packages/adapters/src/voice-factory.test.ts)
- [packages/adapters/src/voice-factory.ts](packages/adapters/src/voice-factory.ts)
- [packages/adapters/src/voice-http.test.ts](packages/adapters/src/voice-http.test.ts)
- [packages/adapters/src/voice-http.ts](packages/adapters/src/voice-http.ts)
- [packages/core/src/barge-in.test.ts](packages/core/src/barge-in.test.ts)
- [packages/core/src/barge-in.ts](packages/core/src/barge-in.ts)

</details>



This page details the implementation of voice capabilities within Rakazo, covering dictation (speech-to-text) and text-to-speech (TTS). It describes the voice factory, various HTTP providers (OpenAI, ElevenLabs, Cartesia, Fish Audio), the API endpoint for voice services, web-based dictation and TTS libraries, the `VoiceSettingsOverlay` UI component, and mobile voice screens and call sessions.

## Voice Factory and HTTP Providers

Rakazo integrates with several third-party voice providers for both text-to-speech and, where supported, speech-to-text. The core logic for managing these providers resides in the adapters package.

The `createVoiceFactory` function is responsible for instantiating the correct voice provider based on a given provider ID. Each provider implements the `VoiceProvider` interface, which defines methods for speech synthesis (`synthesize`) and speech transcription (`transcribe`).

### OpenAI, ElevenLabs, Cartesia, and Fish Audio Providers

- **OpenAI Voice Provider**: Leverages OpenAI's TTS and Whisper ASR models (`packages/adapters/src/openai-voice.ts`) [packages/adapters/src/openai-voice.ts:1-100]().
- **ElevenLabs Voice Provider**: Integrates with ElevenLabs' speech synthesis and `scribe_v1` transcription APIs (`packages/adapters/src/elevenlabs-voice.ts`) [packages/adapters/src/elevenlabs-voice.ts:27-113]().
- **Cartesia Voice Provider**: Integrates with Cartesia's low-latency speech synthesis and transcription APIs (`packages/adapters/src/cartesia-voice.ts`) [packages/adapters/src/cartesia-voice.ts:32-101]().
- **Fish Audio Voice Provider**: Integrates with Fish Audio's TTS and STT APIs (`packages/adapters/src/fish-audio-voice.ts`).

### Voice HTTP Utilities

Common HTTP request and response handling, bounds checking, error extraction, and deadline management for voice providers are encapsulated in `packages/adapters/src/voice-http.ts` [packages/adapters/src/voice-http.ts:1-124]().
- `voiceDeadline` combines a client-provided `AbortSignal` with a hard timeout to prevent stalled requests [packages/adapters/src/voice-http.ts:9-11]().
- `readVoiceAudio` and `readVoiceJson` enforce size limits (`MAX_SYNTHESIZED_AUDIO_BYTES` and `MAX_VOICE_JSON_BYTES`) to protect against memory exhaustion [packages/adapters/src/voice-http.ts:4-6](), [packages/adapters/src/voice-http.ts:13-15](), [packages/adapters/src/voice-http.ts:55-66]().
- `speechUploadName` derives the correct file extension (`speech.webm`, `speech.mp3`, etc.) from incoming mime types [packages/adapters/src/voice-http.ts:45-53]().
- `voiceHttpError` parses provider error details and maps HTTP status codes (such as 401, 402, 429) to user-facing messages [packages/adapters/src/voice-http.ts:103-117]().

```mermaid
graph TD
    subgraph "Voice Factory"
        VF["createVoiceFactory"] --> OAI["createOpenAiVoiceProvider"]
        VF --> EL["createElevenLabsVoiceProvider"]
        VF --> CART["createCartesiaVoiceProvider"]
        VF --> FA["createFishAudioVoiceProvider"]
    end

    subgraph "Voice Providers"
        OAI --> OAI_S["OpenAI.synthesize"]
        OAI --> OAI_T["OpenAI.transcribe"]
        EL --> EL_S["ElevenLabsVoiceProvider.synthesize"]
        EL --> EL_T["ElevenLabsVoiceProvider.transcribe"]
        CART --> CART_S["Cartesia.synthesize"]
        CART --> CART_T["Cartesia.transcribe"]
        FA --> FA_S["FishAudio.synthesize"]
        FA --> FA_T["FishAudio.transcribe"]
    end

    subgraph "Voice HTTP Utilities"
        VHTTP_DD["voiceDeadline"]
        VHTTP_RJ["readVoiceJson"]
        VHTTP_RA["readVoiceAudio"]
        VHTTP_SUN["speechUploadName"]
    end

    OAI_S, EL_S, CART_S, FA_S --> VHTTP_DD
    OAI_S, EL_S, CART_S, FA_S --> VHTTP_RA
    OAI_T, EL_T, CART_T, FA_T --> VHTTP_DD
    OAI_T, EL_T, CART_T, FA_T --> VHTTP_RJ
    OAI_T, EL_T, CART_T, FA_T --> VHTTP_SUN

    style VF fill:#f9f,stroke:#333,stroke-width:2px
    style OAI fill:#bbf,stroke:#333,stroke-width:2px
    style EL fill:#bbf,stroke:#333,stroke-width:2px
    style CART fill:#bbf,stroke:#333,stroke-width:2px
    style FA fill:#bbf,stroke:#333,stroke-width:2px
```
**Title: Voice Provider Architecture**
Sources:
- [packages/adapters/src/voice-http.ts:1-124]()
- [packages/adapters/src/elevenlabs-voice.ts:27-113]()
- [packages/adapters/src/cartesia-voice.ts:32-101]()

## API Voice Endpoint

The API server exposes an RPC-backed voice module (`apps/api/src/voice.ts`) that manages credentials, secret encryption, and provider dispatch.

Key helper functions and procedures in `apps/api/src/voice.ts`:
- `voiceContext`: Constructs an `AdapterContext` with tracing and cancellation signals [packages/adapters/src/voice-http.ts:9-11](), [apps/api/src/voice.ts:40-48]().
- `loadVoiceCredential` / `loadDefaultVoiceCredential`: Loads encrypted API keys from the database and decrypts them via `EncryptedSecretStore` [apps/api/src/voice.ts:81-95]().
- `resolveVoiceTarget`: Resolves the active voice ID considering bot-specific overrides, space preferences, and default credentials [apps/api/src/voice.ts:97-116]().
- `persistVoiceCredential`: Verifies an API key against the provider, stores it securely, and updates user preferences in a serializable transaction [apps/api/src/voice.ts:118-196]().
- `disconnectVoiceCredential`: Removes stored credentials and cleans up associated secrets [apps/api/src/voice.ts:198-204]().

```mermaid
graph TD
    subgraph "API Server (apps/api/src/voice.ts)"
        API_VOICE["voiceRouter"]
    end

    subgraph "Database & Secrets"
        DB_CRED["UserVoiceCredential"]
        DB_SECRET["Secret Store"]
    end

    subgraph "Adapters"
        VOICE_PROV["VoiceProvider.verify / listVoices"]
    end

    API_VOICE -->|loadDefaultVoiceCredential| DB_CRED
    API_VOICE -->|load secret ciphertext| DB_SECRET
    API_VOICE -->|persistVoiceCredential| VOICE_PROV
    API_VOICE -->|speak / transcribe| VOICE_PROV

    style API_VOICE fill:#fcc,stroke:#333,stroke-width:2px
    style DB_CRED fill:#cfc,stroke:#333,stroke-width:1px
    style DB_SECRET fill:#cfc,stroke:#333,stroke-width:1px
    style VOICE_PROV fill:#bbf,stroke:#333,stroke-width:1px
```
**Title: API Voice Endpoint Data Flow**
Sources:
- [apps/api/src/voice.ts:40-204]()

## Web Dictation and Text-to-Speech Libraries

The web application (`apps/web`) provides client-side helper libraries for browser-native speech recognition and audio playback.

### Dictation

Dictation is managed via client-side helper modules that interface with browser speech recognition capabilities, maintaining listening states, handling transcription results, and managing errors.

### Text-to-Speech (TTS)

Text-to-speech playback is managed via web client utilities. A singleton `speaker` object handles fetching audio clips from `/api/voice/speak` and playing them back through the browser's HTML `Audio` element.

Sources:
- [apps/web/src/pages/VoiceSettingsOverlay.tsx:150-155]()

## VoiceSettingsOverlay

The `VoiceSettingsOverlay` component (`apps/web/src/pages/VoiceSettingsOverlay.tsx`) provides the settings interface for configuring voice providers.

Key UI flows and capabilities:
- **Catalog & Credentials Loading**: Fetches available providers via `rpc.voice.catalog()`, connected credentials via `rpc.voice.credentials()`, and system status via `rpc.voice.status()` [apps/web/src/pages/VoiceSettingsOverlay.tsx:60-64]().
- **Provider Connection**: Accepts API keys and registers credentials using `rpc.voice.connect()` [apps/web/src/pages/VoiceSettingsOverlay.tsx:102-107]().
- **Voice Customization**: Lists voices via `rpc.voice.voices()` and saves user selections via `rpc.voice.setVoice()` [apps/web/src/pages/VoiceSettingsOverlay.tsx:75-76](), [apps/web/src/pages/VoiceSettingsOverlay.tsx:140-140]().
- **Sample Testing**: Invokes the client TTS speaker to play a test clip ("Hi, this is how I'll sound when I read replies out loud") [apps/web/src/pages/VoiceSettingsOverlay.tsx:174-175]().

End-to-end tests for voice settings and call interactions are located in `apps/web/e2e/voice.spec.ts` [apps/web/e2e/voice.spec.ts:1-99]().

Sources:
- [apps/web/src/pages/VoiceSettingsOverlay.tsx:19-403]()
- [apps/web/e2e/voice.spec.ts:1-99]()

## Mobile Voice Screens and Call Sessions

The mobile application (`apps/mobile`) provides native voice integration, settings screens, and real-time call sessions.

### Mobile TTS & Audio Player

The mobile speech library (`apps/mobile/lib/voice.ts`) handles preparing utterances (`voice/prepare`), fetching MPEG audio bytes from `/api/voice/speak`, and playing audio using either HTML `Audio` or native audio players (`playMpeg`) [apps/mobile/lib/voice.ts:13-24](), [apps/mobile/lib/voice.ts:135-180](). It enforces strict size bounds (`MAX_VOICE_AUDIO_BYTES`) and timeout controls (`VOICE_RESPONSE_TIMEOUT_MS`) [apps/mobile/lib/voice.ts:21-22]().

### Mobile Voice Settings Screen

The mobile settings screen (`apps/mobile/app/(settings)/voice.tsx`) mirrors the web settings overlay, allowing users to inspect voice provider catalogs, connect API keys, configure voices, and test audio output using React Native components (`SafeAreaView`, `ScrollView`, `TextInput`, `Pressable`) [apps/mobile/app/(settings)/voice.tsx:51-132]().

### Mobile Call Sessions

The mobile call session controller (`apps/mobile/lib/call-session.ts`) implements a turn-based voice conversation loop with support for barge-in detection, audio cue playback, and automatic bot handoffs.
- `startCall` initializes the call context, plays opening audio cues, and starts listening via device dictation or audio recording fallbacks [apps/mobile/lib/call-session.ts:173-202]().
- `CallDeps` abstracts the hardware and server boundaries (dictation, recording, transcription, RPC message dispatch, call termination) to maintain full testability (`apps/mobile/lib/call-session.test.ts`) [apps/mobile/lib/call-session.ts:61-83](), [apps/mobile/lib/call-session.test.ts:1-120]().

Sources:
- [apps/mobile/lib/voice.ts:1-674]()
- [apps/mobile/app/(settings)/voice.tsx:51-182]()
- [apps/mobile/lib/call-session.ts:1-174]()
- [apps/mobile/lib/call-session.test.ts:1-120]()

---


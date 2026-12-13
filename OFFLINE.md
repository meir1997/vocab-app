# Offline use

Open the app's full `/vocab-app/` address online first. Wait for the Hebrew "ready for offline practice on this device" message before airplane mode. Keep/open the same full address, or add that page to the iPhone Home Screen. Home Screen installation is convenient, not required by the implementation. A first-ever offline visit cannot install the app. Clearing Safari website data or storage eviction removes offline readiness; reopen online to prepare again. A successful Chromium check does not replace a real iPhone Safari test.

The service worker atomically caches the app shell, vocabulary, and pinned Firebase SDK scripts. Offline navigation falls back only to an app HTML document, never HTML for a missing JS/JSON request. Progress stays in localStorage, including a pending flag and revision. On reconnect or foregrounding, sync reads the server record, merges it with local state, and retries delivery. Changes made during an upload remain pending until a subsequent upload completes. Firebase IndexedDB persistence is enabled where supported; the app queue also survives reload without it. Switching accounts saves/loads separate local snapshots rather than uploading one account's work to another. Initial sign-in adopts guest work.

Tests: `node scripts/offline-browser.test.cjs` checks the actual service worker, cached Firebase scripts, closing/reopening offline, vocabulary/practice, pending persistence, and reconnect. `node scripts/reconnect-browser.test.cjs` tests app-level merge/queue/ack/account handling with an explicitly mocked transport. These do not claim an authenticated production Firestore write or iPhone Safari end-to-end test.

## Word audio on iPhone and iPad

The speaker and Settings word test play locally generated US English MP3 clips through the test tone's AudioContext. The voice is synthetic (CMU Flite SLT). The first tap for a group of up to 200 ranks needs a connection. The initial library has 11,125 clips in 56 packs (28.35 MB of MP3 data, 37.94 MB as JSON before HTTP compression). The service worker keeps downloaded groups for repeat and offline use while the app cache is retained. Offline readiness of the quiz does not imply all audio is downloaded. Sentences, missing clips and other platforms with speech support use device speech.

To rebuild from the two checked-in word lists, run `python3 scripts/build-pronunciation.py` on Linux with libflite1, libmp3lame0 and NumPy. Pack files are keyed by exact word, grouped by floor((rank - 1) / 200). Bump the version directory in the generator, app and service worker when replacing published packs.

For a device check, open the updated version online, tap השמעת הקלטה in Settings for the word phoenix, then try the tone, then try a quiz word twice. Reopen offline and repeat the same word. A successful browser test verifies decoding and scheduling, not the physical speaker.

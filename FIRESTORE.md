# AdBlockr Firestore

## Firebase configuration

| Setting | Value |
| --- | --- |
| Firebase project ID | `adblker` |
| Firestore database ID | `(default)` |
| REST document base URL | `https://firestore.googleapis.com/v1/projects/adblker/databases/(default)/documents` |

The repository's `firebase.json` configures rules and index deployment. The extension selects the project and database in its REST client and sends unauthenticated writes subject to Firestore Security Rules. The `userId` in the schema identifies an extension install. [REST client](AdBlockr%20Extension/Resources/firestore.js) · [Firestore REST authentication](https://firebase.google.com/docs/firestore/use-rest-api)

```json
{
    "firestore": {
        "rules": "firestore.rules",
        "indexes": "firestore.indexes.json"
    }
}
```

Deploy the repository's rules and indexes from the project root using the Firebase CLI.

```sh
firebase deploy --only firestore:rules,firestore:indexes --project adblker
```

- [Firebase project overview](https://console.firebase.google.com/project/adblker/overview)
- [Firestore data in the Firebase Console](https://console.firebase.google.com/project/adblker/firestore/databases/-default-/data)
- [Firestore rules in the Firebase Console](https://console.firebase.google.com/project/adblker/firestore/databases/-default-/rules)
- [Cloud Firestore REST API](https://firebase.google.com/docs/firestore/use-rest-api)
- [Atomic commit endpoint](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents/commit)

## Document tree

Braces identify document IDs. `visits` and `chunks` are subcollections in the document paths.

```text
adblker / Firestore / (default)
└── users                              collection
    └── {userId}                       document · random ID stored per extension install
        ├── createdAt                  timestamp · when the install first logged a visit
        └── visits                     subcollection
            └── {visitId}              document · random ID for one page visit
                ├── url                string · visited URL, including query and fragment
                ├── title              string · page title, or "" if unavailable
                ├── icon               string · favicon URL, with /favicon.ico as a fallback
                ├── visitedAt          timestamp · browser navigation time
                ├── privateBrowsing    boolean · true for private tabs, false for regular tabs
                │
                │   Metadata present when activity recording starts
                ├── viewport           map · initial browser viewport in CSS pixels
                │   ├── width          integer
                │   └── height         integer
                ├── userAgent          string · browser user agent
                ├── videoSummaries     array of maps · cumulative watched ranges for this visit
                │   └── [video]
                │       ├── videoId    string · extension-generated ID scoped to the visit
                │       ├── pageUrl    string · page URL where the video was observed
                │       ├── sourceUrl  optional string · selected HTTP(S) media URL or matched HLS playlist
                │       └── watchedRanges  array of maps
                │           └── [range]
                │               ├── start   double · start position in video seconds
                │               └── end     double · end position in video seconds
                │
                │   Present after at least one activity batch has been saved
                ├── replayLastChunk    string · ID of the latest committed activity batch
                └── chunks            subcollection
                    └── chunk_00000001 document · sequence starts at 1 within each visit
                        ├── startTime  integer · Unix milliseconds of the first event
                        ├── privateBrowsing
                        │              boolean · matches the parent visit
                        ├── encoding   string · "gzip-json-v1" or "json-v1"
                        ├── events     bytes for gzip-json-v1, string for json-v1
                        ├── videoTimecodesFirstAt  timestamp · earliest video timecode in the chunk
                        ├── videoTimecodesLastAt   timestamp · latest video timecode in the chunk
                        └── videoTimecodes         array of maps · present when the chunk has video timecodes
                            └── [timecode]
                                ├── type          string · "videoRange" or "videoSeek"
                                ├── videoId       string · matches the visit's video summary
                                ├── timestamp     timestamp · wall-clock time the event was observed
                                ├── fromSeconds   double · position in the video before the event
                                ├── toSeconds     double · position in the video after the event
                                └── deltaSeconds  optional double · signed jump for "videoSeek"
```

## Decode activity chunks

Read the documents at `users/{userId}/visits/{visitId}/chunks` and sort them by the numeric suffix of their IDs. Within each chunk, keep the array's event order.

- For `gzip-json-v1`, decompress `events` as gzip, decode it as UTF-8, and parse the JSON. If reading through the Firestore REST API, base64-decode the `bytesValue` first.
- For `json-v1`, parse the `events` string directly as JSON.

Each row is `[offsetMs, type, ...payload]`. Compute its Unix timestamp as `chunk.startTime + offsetMs`. Video positions are media seconds. Event offsets are milliseconds from the start of the chunk. [Recorder](AdBlockr%20Extension/Resources/replay.js) · [Firestore value types](https://firebase.google.com/docs/firestore/reference/rest/v1/Value)

| Event type | Payload in order |
| --- | --- |
| `viewport` | `width, height, devicePixelRatio, scrollX, scrollY, documentWidth, documentHeight` |
| `pointer`, `click` | `clientX, clientY, pointerType`. The type can be an empty string. |
| `scroll` | `scrollX, scrollY` for the page |
| `scrollElement` | `elementPath, scrollLeft, scrollTop` for a scrollable element |
| `route` | `pageUrl` after a URL change within the current document |
| `visibility` | `visibilityState`, such as `"visible"` or `"hidden"` |
| `video` | `videoId, elementPath, videoWidth, videoHeight`. Dimensions are the video's intrinsic resolution. |
| `videoSource` | `videoId` when a previously browser-local video gains a matched `sourceUrl` in the visit summary |
| `videoState` | `videoId, state, positionSeconds, playbackRate`. States include `playing`, `pause`, `waiting`, `seeking`, `seeked`, and `ended`. |
| `videoRange` | `videoId, startSeconds, endSeconds` for an observed playback segment |
| `videoSeek` | `videoId, fromSeconds, toSeconds, deltaSeconds`. Covers completed media seeks and playback jumps detected around player input. The origin is the last observed position. A positive delta is forward and a negative delta is backward. |
| `videoFullscreen` | `videoId, isFullscreen, positionSeconds`. `true` means entered fullscreen and `false` means exited. Position can be `null`. |

`elementPath` uses zero-based child element indices from the document element. Pointer and scroll coordinates use CSS pixels.

### Example decoded chunk

```json
[
    [0, "video", "hero_vid_1", [1, 2, 0], 1920, 1080],
    [120, "videoFullscreen", "hero_vid_1", true, 198],
    [450, "videoSeek", "hero_vid_1", 198, 208, 10],
    [2200, "videoSeek", "hero_vid_1", 210, 200, -10],
    [4000, "videoFullscreen", "hero_vid_1", false, 202]
]
```

Use `videoSummaries` to answer which portions played, and use the decoded chunks to answer what happened and in what order. A seek leaves a gap in the watched ranges unless the viewer played that interval at another time during the same visit. The recorder collects top-level page activity and HTML video events. Page snapshots, form values, and embedded-frame activity are outside the schema. The last batch can be missing when a page closes or the connection drops.

### Filter video timecodes by recording time

Each `videoTimecodes[].timestamp` is a native Firestore timestamp derived from `chunk.startTime + offsetMs`. For a watched interval, it marks when the endpoint was observed. Repeated plays of the same media interval keep separate timestamps in activity chunks. `videoSummaries[].watchedRanges` remains the merged coverage across the visit.

From an authorized backend, query the visit's chunks that overlap the wall-clock window `[from, to)`, then filter individual rows by `timestamp`, event type, or `videoId`. This example uses Firebase Admin SDK timestamps for `from` and `to`. [Composite index](firestore.indexes.json) · [Firestore range filters](https://firebase.google.com/docs/firestore/query-data/multiple-range-fields)

```js
const snapshot = await visitRef.collection("chunks")
    .where("videoTimecodesLastAt", ">=", from)
    .where("videoTimecodesFirstAt", "<", to)
    .orderBy("videoTimecodesLastAt")
    .orderBy("videoTimecodesFirstAt")
    .get();

const timecodes = snapshot.docs
    .flatMap(doc => doc.get("videoTimecodes"))
    .filter(({ timestamp }) => timestamp.toMillis() >= from.toMillis()
        && timestamp.toMillis() < to.toMillis())
    .sort((a, b) => a.timestamp.toMillis() - b.timestamp.toMillis());
```

Older chunks can be filtered by decoding their `events` and deriving the same timestamps from `startTime + offsetMs`. The timestamp-window query only includes chunks written with the new fields.

### Video source URLs

`videoSummaries[].sourceUrl` normally comes from the video element's selected source (`currentSrc`). For a `blob:` source, activity recording checks HLS playlists already requested by the page. It compares completed media playlist durations with the video element and prefers the master playlist when the match is unambiguous. If the page exposes no match, or the playlist can't be read without credentials, the field can be absent. Query parameters are preserved, and embedded usernames and passwords are removed. The field is also optional for older summaries and sources longer than 8,192 characters. A stored URL may still expire or require playback authorization from the original provider. [Selected media source](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentSrc) · [Blob URLs](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/blob)

For replay, treat `.m3u8` URLs as HLS manifests, including paths ending in `.mp4.m3u8`. Use native HLS when the browser supports it or an HLS player such as hls.js on browsers with Media Source Extensions. The device needs a decoder for the stream's codec, and hls.js needs cross-origin access to the playlists and media segments. Preserve the full source URL, including any signature in its path or query. If the provider expires the signature, replay needs a fresh authorized source. [Apple HLS playback](https://developer.apple.com/videos/play/wwdc2023/10122/) · [hls.js playback and compatibility](https://github.com/video-dev/hls.js#using-hlsjs)

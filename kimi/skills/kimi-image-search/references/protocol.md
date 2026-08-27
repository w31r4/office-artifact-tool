# Kimi image-search protocol notes

This reference records the local evidence for Kimi's image-search tool surface. It is a wrapper/specification snapshot, not a copy of Kimi's server implementation.

## Local evidence paths

- Python SDK: `/Users/zfang/Library/Application Support/kimi-desktop/daimon-share/daimon/runtime/python/.venv/lib/python3.12/site-packages/agent_gw/client.py`
- Search image protobuf: `/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v3/image_pb.js`
- Search service protobuf: `/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v2/search_pb.js`
- Search base enums: `/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v3/base_pb.js`
- Chat tool protobuf: `/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/kimi/chat/v1/chat_request_pb.js`

## Transport shape

All image-search calls go through the generic Kimi agent-gw tool dispatcher:

```http
POST {base_url}/v1/tools
Authorization: Bearer <KIMI_API_KEY>
Content-Type: application/json
Accept: application/json
User-Agent: Kimi AgentGW PySDK/<version>
X-Kimi-Skill: <optional skill name>
X-Kimi-Chat-Id: <optional chat id>
```

Body:

```json
{
  "method": "search_image",
  "params": {
    "keywords": ["query or public image URL"],
    "page_size": 10,
    "engines": [52],
    "enable_image_clip": true,
    "enable_image_moderation": true
  }
}
```

The wrapper keeps `params` open-ended because Kimi's SDK forwards unknown proto fields through `**opts`.

## SearchImageRequest fields

Extracted from `search.v3.SearchImageRequest`:

```text
1   chat_id
2   message_id
3   messages[]
4   scene
5   keywords[]
6   engines[]
7   page_token
8   page_size
9   enable_image_moderation
10  enable_image_clip
100 ab
```

## SearchImageResponse fields

Extracted from `search.v3.SearchImageResponse` and `search.v3.Image`:

```text
request_id
images[]:
  original
  original_size
  thumbnail
  clip_thumbnail
  clip_match_score
  internal_url
  meta:
    title
    source
    source_url
    original_height
    original_width
    thumbnail_height
    thumbnail_width
    keywords[]
  ref_index
  ref_id
next_page_token
```

## Useful engine aliases

```text
image                 -> 52 SEARCH_ENGINE_IMAGE
serper-google-lens    -> 38 SEARCH_ENGINE_SERPER_GOOGLE_LENS
mazhu-google-lens     -> 39 SEARCH_ENGINE_MAZHU_GOOGLE_LENS
bing                  -> 21 SEARCH_ENGINE_BING
google                -> 22 SEARCH_ENGINE_GOOGLE
serper                -> 26 SEARCH_ENGINE_SERPER
ddg                   -> 31 SEARCH_ENGINE_DDG
baidu                 -> 36 SEARCH_ENGINE_BAIDU
cache                 -> 47 SEARCH_ENGINE_CACHE_SEARCH
```

For text-to-image search, prefer `image` unless a specific provider must be tested. For reverse-image search by URL, prefer `serper-google-lens` first.

## Scene aliases

```text
kimi      -> 1 SCENE_KIMI
kimi-plus -> 2 SCENE_KIMI_PLUS
speech    -> 3 SCENE_SPEECH
research  -> 4 SCENE_RESEARCH
```

## Presentation normalization

Normalize provider output to this shape before selecting PPTD media:

```json
{
  "url": "internal_url or original",
  "thumbnail_url": "thumbnail or clip_thumbnail",
  "source_url": "meta.source_url",
  "source": "meta.source",
  "title": "meta.title",
  "width": 1600,
  "height": 900,
  "score": 0.82,
  "ref_id": "..."
}
```

Selection rules for decks:

- Prefer images with known source URL, sufficient dimensions, and loadable thumbnails.
- Prefer `internal_url` for immediate rendering if present, but record the original source URL for attribution.
- Download final selected images into `media/` for repeatable builds when licensing and task scope allow.
- Avoid decorative overuse; use images as hero backgrounds, evidence examples, visual metaphors, or section openers.
# Kimi 图片搜索能力分析报告

日期：2026-08-27

## Headline

Kimi 的图片搜索不是本地模板库，也不是 PPT 运行时内置图库；它是 agent-gw 后面的云端 tool capability。本地 App/runtime 只暴露了足够的协议、SDK 封装和前端渲染逻辑，真正的 provider 编排、CLIP 排序、moderation、图片代理/缓存都在服务端。

## 证据范围

本次只读检查了本机 Kimi App/runtime：

- App bundle：`/Applications/Kimi.app`，当前观测 `CFBundleShortVersionString=3.2.2`，`CFBundleIdentifier=com.moonshot.kimichat`。
- Python SDK：`/Users/zfang/Library/Application Support/kimi-desktop/daimon-share/daimon/runtime/python/.venv/lib/python3.12/site-packages/agent_gw/client.py`。
- 图片搜索 proto：`/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v3/image_pb.js`。
- 搜索服务 proto：`/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v2/search_pb.js`。
- 搜索枚举 proto：`/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/search/v3/base_pb.js`。
- Chat tool proto：`/Applications/Kimi.app/Contents/Resources/resources/gateway/node_modules/openclaw/extensions/kimi-claw/dist/src/im/proto/generated/official/kimi/chat/v1/chat_request_pb.js`。
- 原始 Kimi slides Skill：`/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/app/daimon/assets/builtin-skills/kimi-slides`。
- Kimi Web 线上 JS bundle 只用于识别前端 tool-block 名称和渲染行为。

没有把任何凭据写入仓库。

## 它到底是什么

Kimi 通过通用 agent-gw tool dispatcher 暴露图片搜索：

```http
POST {base_url}/v1/tools
```

body 里的工具方法是：

```json
{
  "method": "search_image",
  "params": { ... }
}
```

本地 Python SDK 里有明确 helper：

```python
def search_image(
    self,
    keywords: Optional[Union[str, List[str]]] = None,
    *,
    page_size: Optional[int] = None,
    timeout: Optional[float] = None,
    **opts: Any,
) -> ToolResponse:
    """调用 ``search_image``（图搜），透传到 ``search.v3.SearchImageRequest``。

    其余字段（``scene`` / ``engines`` / ``page_token`` 等）可用 ``**opts`` 传入。
    """
```

SDK 配置优先级是：

1. 显式参数。
2. `KIMI_API_KEY`、`KIMI_BASE_URL`、`KIMI_CHAT_ID`。
3. `~/.kimi/agent-gw.json`。
4. SDK 里的默认 base URL。

## 请求协议

从 `search.v3.SearchImageRequest` 提取的字段：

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

文字搜图示例：

```json
{
  "method": "search_image",
  "params": {
    "keywords": ["modern office workspace"],
    "page_size": 8,
    "engines": [52],
    "enable_image_clip": true,
    "enable_image_moderation": true
  }
}
```

以图搜图仍然是同一个方法，只是把公网图片 URL 放进 `keywords`，并选择 Lens 类引擎：

```json
{
  "method": "search_image",
  "params": {
    "keywords": ["https://example.com/reference.jpg"],
    "engines": [38],
    "page_size": 10
  }
}
```

## 响应协议

从 `search.v3.SearchImageResponse` 提取的字段：

```text
request_id
images[]
next_page_token
```

每个 `search.v3.Image` 包含：

```text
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
```

这不是简单 URL 数组。它支持缩略图、原图、内部代理/缓存 URL、来源归因、图片尺寸和 CLIP-like 匹配分。

## Provider / engine 线索

本地 enum 暴露了这些与搜索相关的 engine：

```text
21 SEARCH_ENGINE_BING
22 SEARCH_ENGINE_GOOGLE
23 SEARCH_ENGINE_I18N_BING
24 SEARCH_ENGINE_QUARK
25 SEARCH_ENGINE_SERP_API
26 SEARCH_ENGINE_SERPER
27 SEARCH_ENGINE_I18N_SERPER
28 SEARCH_ENGINE_SERPER_SCHOLAR
29 SEARCH_ENGINE_SERPER_BAIDU
30 SEARCH_ENGINE_SOUGOU
31 SEARCH_ENGINE_DDG
34 SEARCH_ENGINE_MAZHU_GOOGLE_CN
35 SEARCH_ENGINE_NETNUT_GOOGLE_CN
36 SEARCH_ENGINE_BAIDU
37 SEARCH_ENGINE_MAZHU_GOOGLE_I18N
38 SEARCH_ENGINE_SERPER_GOOGLE_LENS
39 SEARCH_ENGINE_MAZHU_GOOGLE_LENS
40 SEARCH_ENGINE_OXYLABS_GOOGLE_CN
41 SEARCH_ENGINE_OXYLABS_GOOGLE_I18N
47 SEARCH_ENGINE_CACHE_SEARCH
52 SEARCH_ENGINE_IMAGE
```

判断：

- `SEARCH_ENGINE_IMAGE` 更像默认聚合的文字搜图入口。
- `SEARCH_ENGINE_SERPER_GOOGLE_LENS` / `SEARCH_ENGINE_MAZHU_GOOGLE_LENS` 是以图搜图入口。
- `enable_image_clip` 打开后，响应里有 `clip_thumbnail` 和 `clip_match_score`，说明后端会做视觉语义过滤/排序。
- `enable_image_moderation` 是服务端安全/内容过滤开关。

## Web UI 调用/展示逻辑

Kimi Web 前端识别三种 tool name：

```text
image_search
search_image_by_text
search_image_by_image
```

但渲染时统一归成：

```text
type: imageSearch
```

前端映射的大致字段：

```text
thumbnailUrl -> 预览缩略图
fullSizeUrl or url -> 原图
originUrl -> 主预览链路里的原图
displaySource -> 来源展示名
```

前端不是 provider，只负责把 chat/tool stream 里的 tool result 渲染成图片搜索卡片。

## 和 Kimi slides 的关系

原始 `kimi-slides` Skill 没有本地图搜实现，只在设计原则里要求模型在合适场景使用图搜/生图：

```text
Use image search/generation sensibly: use image search/generation tools to obtain images and place them in suitable positions. But image abuse is strictly forbidden. If the user's uploaded files contain useful images, use them on suitable pages.
```

PPTD reference 允许图片元素引用远程 URL，所以 Kimi slides 的真实链路更像：

```text
页面意图
  -> 模型判断需要图片
  -> 调用云端 search_image 或 generate_image
  -> 拿到图片 URL / source metadata
  -> 写入 PPTD 的 Image.src 或 ImageFill.src
  -> 必要时下载到 media/ 保证可复现
  -> 渲染/打包 PPTX
```

## 搜索和生图的边界

Kimi 把图片搜索和图片生成分开。

图片搜索：

```text
method: search_image
input: keywords, engines, page_token, page_size, clip/moderation flags
output: existing images with source attribution, thumbnails, originals, dimensions, scores
```

图片生成：

```text
method: generate_image
input: description, ratio, resolution, background, reference_image_urls
output: generated media URL and mime type
```

对于 Office artifact：

- 需要真实世界照片、产品图、人物、地点、案例截图、可归因素材时，用搜索。
- 需要抽象插画、自定义背景、风格化视觉或没有合适来源图时，用生图。

## 本仓库能抽取什么

可以落到仓库的部分：

- 请求/响应协议。
- 无凭据 wrapper 脚本。
- engine alias 和 dry-run payload 生成。
- 面向 PPTD 的结果归一化和素材使用规则。
- “下载入 `media/` + source sidecar”的复现策略。

本地包没有下发的部分：

- Kimi 云端 provider 编排实现。
- provider 账号、额度和重试/降级策略。
- CLIP 服务/模型实现。
- moderation 规则。
- 内部图片代理/缓存服务。

## 对 OfficeKit 的建议集成方式

不要把图搜塞进 PPT renderer；它应该是 media-acquisition 层：

```text
叙事/页面意图
  -> 生成搜索 query
  -> search_image 拿候选图
  -> 过滤可加载性、尺寸、来源、视觉相关性
  -> 选择/下载到 media/
  -> 写 PPTD image element
  -> check/screenshot/package
```

建议每张最终入稿图片保留一个 sidecar：

```json
{
  "pptd_path": "deck.pptd",
  "media_path": "media/hero.jpg",
  "source_url": "https://...",
  "source": "...",
  "title": "...",
  "query": "...",
  "engine": 52,
  "downloaded_at": "..."
}
```

这样保留了 Kimi 对 OfficeKit 最有价值的部分：用外部搜索补足视觉素材、提升版式丰富度，同时不把 PPT 编译器绑定到任何云端 provider。
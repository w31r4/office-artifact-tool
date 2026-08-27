#!/usr/bin/env python3
"""Kimi agent-gw image search wrapper.

This script intentionally has no third-party dependency. Use --dry-run to inspect
payloads without making network calls or requiring credentials.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://agent-gw-dev.dev.kimi.team/coding"
CONFIG_FILE = Path("~/.kimi/agent-gw.json").expanduser()

ENGINE_ALIASES = {
    "bing": 21,
    "google": 22,
    "i18n-bing": 23,
    "quark": 24,
    "serp-api": 25,
    "serper": 26,
    "i18n-serper": 27,
    "serper-scholar": 28,
    "serper-baidu": 29,
    "sogou": 30,
    "ddg": 31,
    "mazhu-google-cn": 34,
    "netnut-google-cn": 35,
    "baidu": 36,
    "mazhu-google-i18n": 37,
    "serper-google-lens": 38,
    "google-lens": 38,
    "mazhu-google-lens": 39,
    "oxylabs-google-cn": 40,
    "oxylabs-google-i18n": 41,
    "cache": 47,
    "image": 52,
}

SCENE_ALIASES = {
    "kimi": 1,
    "kimi-plus": 2,
    "speech": 3,
    "research": 4,
}


def load_config() -> dict[str, Any]:
    if not CONFIG_FILE.is_file():
        return {}
    data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise SystemExit(f"{CONFIG_FILE} must contain a JSON object")
    return data


def first_str(*values: Any) -> str | None:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def strip_tool_suffix(url: str) -> str:
    url = url.rstrip("/")
    for suffix in ("/v1/tools", "/v1"):
        if url.endswith(suffix):
            return url[: -len(suffix)]
    return url


def parse_bool_pair(enable: bool, disable: bool, flag_name: str) -> bool | None:
    if enable and disable:
        raise SystemExit(f"pass only one of --enable-{flag_name} or --disable-{flag_name}")
    if enable:
        return True
    if disable:
        return False
    return None


def parse_key_value(items: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in items:
        if "=" not in item:
            raise SystemExit(f"--ab expects KEY=VALUE, got: {item}")
        key, value = item.split("=", 1)
        key = key.strip()
        if not key:
            raise SystemExit(f"--ab key must be non-empty: {item}")
        out[key] = value
    return out


def parse_engine(value: str) -> int:
    raw = value.strip()
    if raw.isdigit():
        return int(raw)
    key = raw.lower().replace("_", "-")
    if key not in ENGINE_ALIASES:
        known = ", ".join(sorted(ENGINE_ALIASES))
        raise SystemExit(f"unknown engine {value!r}; known aliases: {known}; or pass a numeric engine id")
    return ENGINE_ALIASES[key]


def parse_scene(value: str | None) -> int | None:
    if value is None:
        return None
    raw = value.strip()
    if raw.isdigit():
        return int(raw)
    key = raw.lower().replace("_", "-")
    if key not in SCENE_ALIASES:
        known = ", ".join(sorted(SCENE_ALIASES))
        raise SystemExit(f"unknown scene {value!r}; known aliases: {known}; or pass a numeric scene id")
    return SCENE_ALIASES[key]


def build_params(args: argparse.Namespace) -> dict[str, Any]:
    params: dict[str, Any] = {}

    keywords: list[str] = []
    keywords.extend(args.keyword or [])
    if args.image_url:
        keywords.extend(args.image_url)
    keywords.extend(args.query or [])
    if keywords:
        params["keywords"] = keywords

    if args.chat_id:
        params["chat_id"] = args.chat_id
    if args.message_id:
        params["message_id"] = args.message_id
    if args.page_token:
        params["page_token"] = args.page_token
    if args.page_size is not None:
        params["page_size"] = args.page_size

    scene = parse_scene(args.scene)
    if scene is not None:
        params["scene"] = scene

    engines = [parse_engine(engine) for engine in (args.engine or [])]
    if not engines and args.image_url:
        engines = [ENGINE_ALIASES["serper-google-lens"]]
    elif not engines and keywords:
        engines = [ENGINE_ALIASES["image"]]
    if engines:
        params["engines"] = engines

    moderation = parse_bool_pair(args.enable_image_moderation, args.disable_image_moderation, "image-moderation")
    if moderation is not None:
        params["enable_image_moderation"] = moderation

    clip = parse_bool_pair(args.enable_image_clip, args.disable_image_clip, "image-clip")
    if clip is not None:
        params["enable_image_clip"] = clip

    ab = parse_key_value(args.ab or [])
    if ab:
        params["ab"] = ab

    if args.extra_json:
        extra = json.loads(args.extra_json)
        if not isinstance(extra, dict):
            raise SystemExit("--extra-json must decode to a JSON object")
        params.update(extra)

    return params


def normalize_url(base_url: str) -> str:
    return f"{strip_tool_suffix(base_url)}/v1/tools"


def redact_headers(headers: dict[str, str]) -> dict[str, str]:
    return {key: ("<redacted>" if key.lower() == "authorization" else value) for key, value in headers.items()}


def invoke(url: str, api_key: str, payload: dict[str, Any], *, timeout: float, skill: str | None, chat_id: str | None) -> Any:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "office-artifact-tool-kimi-search/0.1",
    }
    if skill:
        headers["X-Kimi-Skill"] = skill
    if chat_id:
        headers["X-Kimi-Chat-Id"] = chat_id

    request = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        raise SystemExit(json.dumps({"status": error.code, "reason": error.reason, "body": body}, ensure_ascii=False, indent=2))
    return json.loads(body) if body else None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Call or dry-run Kimi agent-gw search_image.")
    parser.add_argument("query", nargs="*", help="Text query terms. Public image URLs are also accepted.")
    parser.add_argument("--keyword", action="append", help="Add a keyword/query item. Repeatable.")
    parser.add_argument("--image-url", action="append", help="Add a public image URL for reverse-image search. Repeatable.")
    parser.add_argument("--engine", action="append", help="Engine alias or numeric SearchEngine id. Repeatable.")
    parser.add_argument("--scene", help="Scene alias or numeric Scene id.")
    parser.add_argument("--page-token", help="Pagination token from a previous response.")
    parser.add_argument("--page-size", type=int, help="Requested number of image results.")
    parser.add_argument("--message-id", help="Optional Kimi message id for request context.")
    parser.add_argument("--chat-id", help="Optional request chat_id field and X-Kimi-Chat-Id fallback.")
    parser.add_argument("--skill", default="kimi-image-search", help="Optional X-Kimi-Skill header value.")
    parser.add_argument("--enable-image-moderation", action="store_true", help="Set enable_image_moderation=true.")
    parser.add_argument("--disable-image-moderation", action="store_true", help="Set enable_image_moderation=false.")
    parser.add_argument("--enable-image-clip", action="store_true", help="Set enable_image_clip=true.")
    parser.add_argument("--disable-image-clip", action="store_true", help="Set enable_image_clip=false.")
    parser.add_argument("--ab", action="append", help="Add an AB option as KEY=VALUE. Repeatable.")
    parser.add_argument("--extra-json", help="Merge an arbitrary JSON object into params.")
    parser.add_argument("--method", default="search_image", help="Tool method name. Defaults to search_image.")
    parser.add_argument("--base-url", help="Kimi agent-gw base URL. Defaults to KIMI_BASE_URL/config/extracted SDK default.")
    parser.add_argument("--api-key", help="Kimi agent-gw API key. Prefer KIMI_API_KEY or config for real calls.")
    parser.add_argument("--timeout", type=float, default=120.0, help="HTTP timeout in seconds for live calls.")
    parser.add_argument("--dry-run", action="store_true", help="Print request payload and do not call the network.")
    args = parser.parse_args(argv)

    cfg = load_config()
    base_url = first_str(args.base_url, os.environ.get("KIMI_BASE_URL"), cfg.get("base_url"), DEFAULT_BASE_URL)
    api_key = first_str(args.api_key, os.environ.get("KIMI_API_KEY"), cfg.get("api_key"))
    header_chat_id = first_str(args.chat_id, os.environ.get("KIMI_CHAT_ID"), cfg.get("kimi_chat_id"))
    endpoint = normalize_url(base_url or DEFAULT_BASE_URL)
    params = build_params(args)
    payload = {"method": args.method, "params": params}

    if args.dry_run:
        dry_headers = {
            "Authorization": "Bearer <KIMI_API_KEY>",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "office-artifact-tool-kimi-search/0.1",
        }
        if args.skill:
            dry_headers["X-Kimi-Skill"] = args.skill
        if header_chat_id:
            dry_headers["X-Kimi-Chat-Id"] = header_chat_id
        print(json.dumps({"url": endpoint, "headers": redact_headers(dry_headers), "body": payload}, ensure_ascii=False, indent=2))
        return 0

    if not api_key:
        raise SystemExit("Missing Kimi API key. Set KIMI_API_KEY, pass --api-key, or configure ~/.kimi/agent-gw.json.")

    result = invoke(endpoint, api_key, payload, timeout=args.timeout, skill=args.skill, chat_id=header_chat_id)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""
title: CLI Gateway Raw File Passthrough
author: cli-gateway
version: 0.1.0
description: Forwards non-image attachments (PDF, audio, binary, etc.) uploaded in Open WebUI (including -slim images without local pypdf/Tika) directly to cli-gateway as OpenAI `type: "file"` base64 content parts.
"""

import base64
import mimetypes
import os
from typing import Any, Optional
from pydantic import BaseModel, Field


class Filter:
    class Valves(BaseModel):
        priority: int = Field(
            default=0,
            description="Run before Open WebUI's RAG/file handler.",
        )
        max_file_bytes: int = Field(
            default=10 * 1024 * 1024,
            description="Maximum single file size in bytes to forward inline (default 10 MiB).",
        )
        forward_text_files: bool = Field(
            default=False,
            description="If false, let Open WebUI handle plain text/code files via BYPASS_EMBEDDING_AND_RETRIEVAL and only forward binary/PDF/media files natively.",
        )

    def __init__(self):
        self.valves = self.Valves()

    def _is_plain_text(self, mime: str, filename: str) -> bool:
        m = (mime or "").lower()
        if m.startswith("text/") or m in ("application/json", "application/xml", "application/yaml"):
            return True
        ext = os.path.splitext(filename)[1].lower()
        return ext in {
            ".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml",
            ".xml", ".html", ".htm", ".py", ".js", ".ts", ".go", ".rs", ".sh",
            ".sql", ".log", ".ini", ".toml", ".env",
        }

    def inlet(
        self,
        body: dict[str, Any],
        __user__: Optional[dict[str, Any]] = None,
        __files__: Optional[list[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        meta = body.get("metadata") or {}
        files = list(meta.get("files") or __files__ or [])
        if not files:
            return body

        try:
            from open_webui.models.files import Files
            from open_webui.storage.provider import Storage
        except Exception:
            return body

        kept_files = []
        file_parts: list[dict[str, Any]] = []

        for item in files:
            if not isinstance(item, dict) or item.get("type") != "file":
                kept_files.append(item)
                continue

            file_id = item.get("id")
            if not file_id:
                kept_files.append(item)
                continue

            file_obj = Files.get_file_by_id(file_id)
            if not file_obj or not getattr(file_obj, "path", None):
                kept_files.append(item)
                continue

            filename = getattr(file_obj, "filename", None) or item.get("name") or "attachment.bin"
            mime = (
                (getattr(file_obj, "meta", None) or {}).get("content_type")
                or mimetypes.guess_type(filename)[0]
                or "application/octet-stream"
            )

            # Images are already forwarded natively by Open WebUI as image_url;
            # plain text files can stay on Open WebUI's full-context text path unless opted in.
            if mime.startswith("image/") or (
                not self.valves.forward_text_files and self._is_plain_text(mime, filename)
            ):
                kept_files.append(item)
                continue

            try:
                local_path = Storage.get_file(file_obj.path)
                if not os.path.isfile(local_path):
                    kept_files.append(item)
                    continue
                if os.path.getsize(local_path) > self.valves.max_file_bytes:
                    kept_files.append(item)
                    continue
                with open(local_path, "rb") as fh:
                    raw = fh.read()
            except Exception:
                kept_files.append(item)
                continue

            b64 = base64.b64encode(raw).decode("ascii")
            file_parts.append(
                {
                    "type": "file",
                    "file": {
                        "filename": filename,
                        "file_data": f"data:{mime};base64,{b64}",
                    },
                }
            )

        if not file_parts:
            return body

        # Attach to the last user message as OpenAI Chat Completions `type: "file"` parts
        messages = body.get("messages") or []
        for msg in reversed(messages):
            if msg.get("role") == "user":
                content = msg.get("content")
                if isinstance(content, str):
                    msg["content"] = [{"type": "text", "text": content}, *file_parts]
                elif isinstance(content, list):
                    msg["content"] = [*content, *file_parts]
                else:
                    msg["content"] = file_parts
                break

        # Remove forwarded binary files from metadata.files so Open WebUI doesn't attempt RAG/pypdf on them
        if isinstance(body.get("metadata"), dict):
            body["metadata"]["files"] = kept_files

        return body

#!/usr/bin/env python3
"""
register_configs.py — Safely register or unregister gemini-task-bridge in:
  - T3 Code Local ACP provider (~/.t3/userdata/settings.json)
  - Gemini Desktop Worker MCP (~/.gemini/config/mcp_config.json)
  - Claude Code Client MCP (~/.claude.json)
  - Codex Client MCP (~/.codex/config.toml)
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import shutil
import time
import tomllib
import zipfile


def _backup(path: pathlib.Path, ts: str) -> pathlib.Path | None:
    if path.exists():
        bak = path.with_name(f"{path.name}.bak-gtb-{ts}")
        shutil.copy2(path, bak)
        return bak
    return None


def _load_json(path: pathlib.Path) -> dict:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _save_json(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    rendered = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    json.loads(rendered)  # Validate JSON before writing
    path.write_text(rendered, encoding="utf-8")


def build_skill_zip(skill_md: pathlib.Path, outputs: list[pathlib.Path]) -> None:
    for out in outputs:
        out.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.write(skill_md, arcname="SKILL.md")
        print(f"[OK] Built skill zip: {out}")


def register(args: argparse.Namespace) -> int:
    install_dir = pathlib.Path(args.install_dir).resolve()
    python_exe = str(pathlib.Path(args.python_exe).resolve())
    cli_py = str(install_dir / "cli.py")
    db_path = str(install_dir / "state.db")
    home = pathlib.Path(args.home).resolve()
    ts = time.strftime("%Y%m%d-%H%M%S")

    if args.build_zip:
        skill_md = install_dir / "gemini-worker-skill" / "SKILL.md"
        zips = [install_dir / "gemini-t3-worker-skill.zip"]
        if args.source_dir:
            zips.append(pathlib.Path(args.source_dir).resolve() / "gemini-t3-worker-skill.zip")
        build_skill_zip(skill_md, zips)

    if not args.skip_t3:
        t3_settings = home / ".t3" / "userdata" / "settings.json"
        _backup(t3_settings, ts)
        data = _load_json(t3_settings)
        pi = data.setdefault("providerInstances", {})
        pi["gemini-task-mode"] = {
            "driver": "acpRegistry",
            "displayName": "Gemini Task Mode",
            "enabled": True,
            "config": {
                "source": "local",
                "commandPath": python_exe,
                "commandArgs": ["-u", cli_py, "acp"],
            },
        }
        _save_json(t3_settings, data)
        print(f"[OK] Registered T3 Code Local ACP provider in {t3_settings}")

    if not args.skip_gemini:
        gemini_mcp = home / ".gemini" / "config" / "mcp_config.json"
        _backup(gemini_mcp, ts)
        data = _load_json(gemini_mcp)
        servers = data.setdefault("mcpServers", {})
        servers["gemini-task-bridge"] = {
            "command": python_exe,
            "args": ["-u", cli_py, "worker-mcp"],
            "env": {
                "PYTHONUTF8": "1",
                "PYTHONIOENCODING": "utf-8",
                "GEMINI_TASK_BRIDGE_DB": db_path,
            },
        }
        _save_json(gemini_mcp, data)
        print(f"[OK] Registered Gemini Desktop Worker MCP in {gemini_mcp}")

    if not args.skip_claude:
        claude_json = home / ".claude.json"
        if claude_json.exists():
            _backup(claude_json, ts)
            data = _load_json(claude_json)
            servers = data.setdefault("mcpServers", {})
            servers["gemini-task-bridge"] = {
                "type": "stdio",
                "command": python_exe,
                "args": ["-u", cli_py, "client-mcp"],
                "env": {
                    "PYTHONUTF8": "1",
                    "PYTHONIOENCODING": "utf-8",
                    "GEMINI_TASK_BRIDGE_DB": db_path,
                },
            }
            _save_json(claude_json, data)
            print(f"[OK] Registered Claude Code Client MCP in {claude_json}")
        else:
            print(f"[SKIP] {claude_json} not found")

    if not args.skip_codex:
        codex_toml = home / ".codex" / "config.toml"
        if codex_toml.exists():
            text = codex_toml.read_text(encoding="utf-8")
            if "[mcp_servers.gemini_task_bridge]" not in text:
                _backup(codex_toml, ts)
                args_toml = ", ".join(json.dumps(x) for x in ["-u", cli_py, "client-mcp"])
                block = (
                    "\n\n[mcp_servers.gemini_task_bridge]\n"
                    f"command = {json.dumps(python_exe)}\n"
                    f"args = [{args_toml}]\n"
                    "\n[mcp_servers.gemini_task_bridge.env]\n"
                    'PYTHONUTF8 = "1"\n'
                    'PYTHONIOENCODING = "utf-8"\n'
                    f"GEMINI_TASK_BRIDGE_DB = {json.dumps(db_path)}\n"
                )
                new_text = text.rstrip() + block
                tomllib.loads(new_text)  # Validate TOML strictly before writing
                codex_toml.write_text(new_text, encoding="utf-8")
                print(f"[OK] Registered Codex Client MCP in {codex_toml}")
            else:
                print(f"[OK] Codex Client MCP already registered in {codex_toml}")
        else:
            print(f"[SKIP] {codex_toml} not found")

    return 0


def unregister(args: argparse.Namespace) -> int:
    home = pathlib.Path(args.home).resolve()

    def remove_json_key(path: pathlib.Path, parent: str, key: str) -> None:
        if not path.exists():
            return
        data = _load_json(path)
        if isinstance(data.get(parent), dict) and key in data[parent]:
            del data[parent][key]
            _save_json(path, data)
            print(f"[REMOVED] {parent}.{key} from {path}")

    remove_json_key(home / ".t3" / "userdata" / "settings.json", "providerInstances", "gemini-task-mode")
    remove_json_key(home / ".gemini" / "config" / "mcp_config.json", "mcpServers", "gemini-task-bridge")
    remove_json_key(home / ".claude.json", "mcpServers", "gemini-task-bridge")

    codex_toml = home / ".codex" / "config.toml"
    if codex_toml.exists():
        text = codex_toml.read_text(encoding="utf-8")
        new_text = re.sub(
            r"\n*\[mcp_servers\.gemini[_-]task[_-]bridge\][\s\S]*?(?=\n\[(?!mcp_servers\.gemini[_-]task[_-]bridge\.)|\Z)",
            "",
            text,
        )
        if new_text != text:
            tomllib.loads(new_text.rstrip() + "\n")
            codex_toml.write_text(new_text.rstrip() + "\n", encoding="utf-8")
            print(f"[REMOVED] [mcp_servers.gemini_task_bridge] from {codex_toml}")

    return 0


def main() -> int:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="action", required=True)

    reg = sub.add_parser("register")
    reg.add_argument("--install-dir", required=True)
    reg.add_argument("--source-dir")
    reg.add_argument("--python-exe", required=True)
    reg.add_argument("--home", required=True)
    reg.add_argument("--build-zip", action="store_true")
    reg.add_argument("--skip-t3", action="store_true")
    reg.add_argument("--skip-gemini", action="store_true")
    reg.add_argument("--skip-claude", action="store_true")
    reg.add_argument("--skip-codex", action="store_true")

    unreg = sub.add_parser("unregister")
    unreg.add_argument("--home", required=True)

    args = p.parse_args()
    if args.action == "register":
        return register(args)
    return unregister(args)


if __name__ == "__main__":
    raise SystemExit(main())

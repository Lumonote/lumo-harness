#!/usr/bin/env python3
"""Print declared health probes using host ports from `docker compose config` JSON."""

from __future__ import annotations

import json
import re
import sys


LABEL = "lumo.probe.targets"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


def fail(message: str) -> int:
    print(f"probe-targets: {message}", file=sys.stderr)
    return 2


def labels_as_dict(labels: object) -> dict[str, str]:
    if isinstance(labels, dict):
        return {str(key): str(value) for key, value in labels.items()}
    if isinstance(labels, list):
        result: dict[str, str] = {}
        for item in labels:
            key, separator, value = str(item).partition("=")
            if separator:
                result[key] = value
        return result
    return {}


def parse_targets(raw: str, service: str) -> list[tuple[str, int]]:
    targets: list[tuple[str, int]] = []
    for entry in raw.split(","):
        name, separator, port_text = entry.strip().partition(":")
        if not separator or not NAME_RE.fullmatch(name) or not port_text.isdecimal():
            raise ValueError(f"invalid probe target {entry!r} on service {service}")
        port = int(port_text)
        if not 1 <= port <= 65535:
            raise ValueError(f"invalid probe target {entry!r} on service {service}")
        targets.append((name, port))
    if len({name for name, _ in targets}) != len(targets):
        raise ValueError(f"duplicate probe target name on service {service}")
    return targets


def rendered_targets(model: object) -> list[str]:
    if not isinstance(model, dict) or not isinstance(model.get("services"), dict):
        raise ValueError("rendered Compose JSON must contain a services object")

    rows: dict[str, str] = {}
    for service, config in model["services"].items():
        if not isinstance(config, dict):
            continue
        raw = labels_as_dict(config.get("labels")).get(LABEL, "")
        if not raw:
            continue
        for name, target in parse_targets(raw, str(service)):
            matching = []
            for mapping in config.get("ports", []) or []:
                if not isinstance(mapping, dict):
                    continue
                if str(mapping.get("protocol", "tcp")) != "tcp":
                    continue
                try:
                    mapped_target = int(mapping.get("target", 0))
                except (TypeError, ValueError):
                    continue
                if mapped_target == target:
                    matching.append(mapping)

            host_ports = {
                str(mapping["published"])
                for mapping in matching
                if str(mapping.get("published", "")).isdecimal()
                and int(mapping["published"]) > 0
            }
            if len(host_ports) > 1:
                raise ValueError(
                    f"probe target {name}:{target} on service {service} maps to multiple host ports"
                )
            host = next(iter(host_ports), "")
            if name in rows:
                raise ValueError(f"duplicate probe target name across services: {name}")
            rows[name] = f"{name}\t{host}\t{target}"

    if not rows:
        raise ValueError(f"no {LABEL} declarations found in rendered Compose model")
    return [rows[name] for name in sorted(rows)]


def main() -> int:
    try:
        model = json.load(sys.stdin)
        lines = rendered_targets(model)
    except (json.JSONDecodeError, ValueError) as error:
        return fail(str(error))
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

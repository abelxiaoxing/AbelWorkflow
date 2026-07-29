#!/usr/bin/env python3
"""Time CLI - Standalone time and timezone utilities."""

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones


def load_timezone(tz_name: str) -> ZoneInfo:
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError as error:
        try:
            ZoneInfo("UTC")
        except ZoneInfoNotFoundError:
            raise ValueError(
                "IANA timezone data is unavailable; on Windows install it with: "
                "python -m pip install tzdata"
            ) from error
        raise ValueError(f"Unknown IANA timezone: {tz_name}") from error


def localize_time(source: ZoneInfo, year: int, month: int, day: int, hour: int, minute: int) -> datetime:
    naive = datetime(year, month, day, hour, minute)
    candidates = []
    for fold in (0, 1):
        candidate = naive.replace(tzinfo=source, fold=fold)
        round_trip = candidate.astimezone(timezone.utc).astimezone(source)
        if round_trip.replace(tzinfo=None) == naive:
            candidates.append(candidate)

    if not candidates:
        raise ValueError("local time is nonexistent because of a DST transition")
    if len({candidate.utcoffset() for candidate in candidates}) > 1:
        raise ValueError("local time is ambiguous because of a DST transition")
    return candidates[0]


def get_current_time(tz_name: str) -> dict:
    """Get current time in specified timezone."""
    try:
        tz = load_timezone(tz_name)
        now = datetime.now(tz)
        return {
            "timezone": tz_name,
            "datetime": now.isoformat(),
            "is_dst": bool(now.dst()) if hasattr(now, 'dst') and now.dst() else False
        }
    except Exception as e:
        return {"error": str(e)}


def convert_time(source_tz: str, time_str: str, target_tz: str) -> dict:
    """Convert time between timezones."""
    try:
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", time_str):
            raise ValueError("time must use 24-hour HH:MM format")
        hour, minute = map(int, time_str.split(':'))
        source = load_timezone(source_tz)
        target = load_timezone(target_tz)

        today = datetime.now(source).date()
        source_dt = localize_time(source, today.year, today.month, today.day, hour, minute)
        target_dt = source_dt.astimezone(target)

        source_offset = source_dt.utcoffset().total_seconds() / 3600
        target_offset = target_dt.utcoffset().total_seconds() / 3600
        diff = target_offset - source_offset

        return {
            "source": {
                "timezone": source_tz,
                "datetime": source_dt.isoformat(),
                "is_dst": bool(source_dt.dst()) if hasattr(source_dt, 'dst') and source_dt.dst() else False
            },
            "target": {
                "timezone": target_tz,
                "datetime": target_dt.isoformat(),
                "is_dst": bool(target_dt.dst()) if hasattr(target_dt, 'dst') and target_dt.dst() else False
            },
            "time_difference": f"{diff:+.1f}h"
        }
    except Exception as e:
        return {"error": str(e)}


def list_timezones(filter_str: str = None) -> list:
    """List available timezones."""
    zones = sorted(available_timezones())
    if not zones:
        load_timezone("UTC")
    if filter_str:
        zones = [z for z in zones if filter_str.lower() in z.lower()]
    return zones


def print_result(result: dict) -> int:
    if "error" in result:
        print(json.dumps(result, indent=2), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Time and timezone utilities")
    subparsers = parser.add_subparsers(dest="command", required=True)

    # get command
    get_parser = subparsers.add_parser("get", help="Get current time")
    get_parser.add_argument("--timezone", "-tz", default="UTC", help="IANA timezone name")

    # convert command
    convert_parser = subparsers.add_parser("convert", help="Convert time between timezones")
    convert_parser.add_argument("--time", "-t", required=True, help="Time in HH:MM format")
    convert_parser.add_argument("--from", "-f", dest="source", required=True, help="Source timezone")
    convert_parser.add_argument("--to", "-o", dest="target", required=True, help="Target timezone")

    # list command
    list_parser = subparsers.add_parser("list", help="List available timezones")
    list_parser.add_argument("--filter", "-f", help="Filter timezones by substring")

    args = parser.parse_args()

    if args.command == "get":
        return print_result(get_current_time(args.timezone))
    if args.command == "convert":
        return print_result(convert_time(args.source, args.time, args.target))
    if args.command == "list":
        try:
            for z in list_timezones(args.filter):
                print(z)
            return 0
        except Exception as error:
            return print_result({"error": str(error)})
    return 1


if __name__ == "__main__":
    sys.exit(main())

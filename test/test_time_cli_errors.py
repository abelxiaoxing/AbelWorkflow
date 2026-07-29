import json
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock
from zoneinfo import TZPATH


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills" / "time" / "scripts" / "time_cli.py"


def load_time_module():
    spec = importlib.util.spec_from_file_location("time_cli_test", SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fixed_datetime(year: int, month: int, day: int):
    class FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(year, month, day, 12, 0, tzinfo=tz)

    return FixedDateTime


class TimeCliErrorTests(unittest.TestCase):
    def run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_invalid_inputs_are_json_errors_on_stderr(self) -> None:
        cases = (
            ("get", "--timezone", "Not/A_Zone"),
            ("convert", "--time", "09:30", "--from", "Not/A_Zone", "--to", "UTC"),
            ("convert", "--time", "9:30", "--from", "UTC", "--to", "Asia/Shanghai"),
            ("convert", "--time", "24:00", "--from", "UTC", "--to", "Asia/Shanghai"),
            ("convert", "--time", "23:60", "--from", "UTC", "--to", "Asia/Shanghai"),
        )
        for args in cases:
            with self.subTest(args=args):
                result = self.run_cli(*args)

                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("error", json.loads(result.stderr))

    def test_success_and_list_exit_zero(self) -> None:
        get_result = self.run_cli("get", "--timezone", "UTC")
        convert_result = self.run_cli(
            "convert",
            "--time",
            "09:30",
            "--from",
            "UTC",
            "--to",
            "Asia/Shanghai",
        )
        list_result = self.run_cli("list", "--filter", "UTC")

        self.assertEqual(get_result.returncode, 0)
        self.assertEqual(convert_result.returncode, 0)
        self.assertEqual(list_result.returncode, 0)
        self.assertEqual(get_result.stderr, "")
        self.assertEqual(convert_result.stderr, "")
        self.assertEqual(list_result.stderr, "")

    def test_get_defaults_to_utc(self) -> None:
        result = self.run_cli("get")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stderr, "")
        payload = json.loads(result.stdout)
        self.assertEqual(payload["timezone"], "UTC")
        self.assertEqual(payload["datetime"][-6:], "+00:00")

    def test_requires_stdlib_zoneinfo_without_pytz_fallback(self) -> None:
        self.assertNotIn("pytz", SCRIPT.read_text())

    def test_missing_windows_timezone_data_has_actionable_failure(self) -> None:
        with tempfile.TemporaryDirectory() as empty_tz_path:
            result = subprocess.run(
                [sys.executable, "-S", str(SCRIPT), "get", "--timezone", "America/New_York"],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "PYTHONTZPATH": empty_tz_path},
            )

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        error = json.loads(result.stderr)["error"]
        self.assertIn("Windows", error)
        self.assertIn("tzdata", error)

    def test_windows_style_tzdata_package_resolves_iana_timezone(self) -> None:
        source = next(
            (Path(root) / "America" / "New_York" for root in TZPATH
             if (Path(root) / "America" / "New_York").is_file()),
            None,
        )
        if source is None:
            self.skipTest("local system timezone database unavailable")

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "tzdata" / "zoneinfo" / "America"
            empty_tz_path = root / "empty"
            package.mkdir(parents=True)
            empty_tz_path.mkdir()
            for parent in (root / "tzdata", root / "tzdata" / "zoneinfo", package):
                (parent / "__init__.py").write_text("", encoding="utf-8")
            shutil.copyfile(source, package / "New_York")

            result = subprocess.run(
                [sys.executable, "-S", str(SCRIPT), "get", "--timezone", "America/New_York"],
                capture_output=True,
                text=True,
                check=False,
                env={
                    **os.environ,
                    "PYTHONPATH": directory,
                    "PYTHONTZPATH": str(empty_tz_path),
                },
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["timezone"], "America/New_York")

    def test_dst_gap_and_fold_fail_closed(self) -> None:
        module = load_time_module()
        cases = (
            ((2026, 3, 8), "02:30", "nonexistent"),
            ((2026, 11, 1), "01:30", "ambiguous"),
        )

        for date, local_time, message in cases:
            with self.subTest(date=date, local_time=local_time):
                with mock.patch.object(module, "datetime", fixed_datetime(*date)):
                    result = module.convert_time("America/New_York", local_time, "UTC")
                self.assertIn("error", result)
                self.assertIn(message, result["error"])

    def test_time_skill_documents_python_and_windows_timezone_data(self) -> None:
        skill = (ROOT / "skills" / "time" / "SKILL.md").read_text(encoding="utf-8")

        self.assertIn("Python 3.9+", skill)
        self.assertIn("Windows", skill)
        self.assertIn("tzdata", skill)


if __name__ == "__main__":
    unittest.main()

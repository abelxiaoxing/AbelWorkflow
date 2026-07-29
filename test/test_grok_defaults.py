import importlib.util
import asyncio
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
GROK_ROOT = ROOT / "skills" / "grok-search"
GROK_ENV = {
    "GROK_API_URL": "https://api.example.com",
    "GROK_API_KEY": "test-secret",
}


def load_grok_module() -> types.ModuleType:
    httpx = types.ModuleType("httpx")
    for name in ("TimeoutException", "NetworkError", "ConnectError", "RemoteProtocolError", "HTTPError", "HTTPStatusError"):
        setattr(httpx, name, type(name, (Exception,), {}))
    httpx.Response = type("Response", (), {})
    httpx.AsyncClient = type("AsyncClient", (), {})
    httpx.Timeout = lambda **kwargs: kwargs
    httpx.Limits = lambda **kwargs: kwargs

    tenacity = types.ModuleType("tenacity")
    tenacity.AsyncRetrying = type("AsyncRetrying", (), {})
    tenacity.retry_if_exception = lambda value: value
    tenacity.stop_after_attempt = lambda value: value
    tenacity.wait_random_exponential = lambda **kwargs: lambda state: 0
    tenacity_wait = types.ModuleType("tenacity.wait")
    tenacity_wait.wait_base = type("wait_base", (), {})
    dotenv = types.ModuleType("_dotenv")
    dotenv.load_dotenv = mock.Mock(side_effect=AssertionError("dotenv loaded during module import"))

    script = GROK_ROOT / "scripts" / "groksearch_cli.py"
    spec = importlib.util.spec_from_file_location("groksearch_cli_defaults_test", script)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {script}")
    module = importlib.util.module_from_spec(spec)
    original_path = list(sys.path)
    try:
        sys.path.insert(0, str(script.parent))
        with mock.patch.dict(
            sys.modules,
            {
                "_dotenv": dotenv,
                "httpx": httpx,
                "tenacity": tenacity,
                "tenacity.wait": tenacity_wait,
            },
        ):
            spec.loader.exec_module(module)
    finally:
        sys.path[:] = original_path
    return module


def load_dotenv_module() -> types.ModuleType:
    script = GROK_ROOT / "scripts" / "_dotenv.py"
    spec = importlib.util.spec_from_file_location("grok_dotenv_defaults_test", script)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {script}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GrokDefaultsTests(unittest.TestCase):
    def test_direct_cli_keeps_the_installed_skill_bytecode_free(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            skill_root = Path(directory) / "grok-search"
            scripts_dir = skill_root / "scripts"
            scripts_dir.mkdir(parents=True)
            shutil.copy2(GROK_ROOT / "defaults.json", skill_root / "defaults.json")
            for name in ("_dotenv.py", "groksearch_cli.py"):
                shutil.copy2(GROK_ROOT / "scripts" / name, scripts_dir / name)
            environment = os.environ.copy()
            environment.pop("PYTHONDONTWRITEBYTECODE", None)
            environment.pop("PYTHONPYCACHEPREFIX", None)

            subprocess.run(
                [sys.executable, str(scripts_dir / "groksearch_cli.py"), "--help"],
                capture_output=True,
                check=False,
                env=environment,
                text=True,
            )

            self.assertFalse((scripts_dir / "__pycache__").exists())

    def test_skill_documents_explicit_runtime_setup(self) -> None:
        skill = (GROK_ROOT / "SKILL.md").read_text(encoding="utf-8")
        env_example = (GROK_ROOT / ".env.example").read_text(encoding="utf-8")

        self.assertIn("python -m pip install -r", skill)
        self.assertIn("scripts/groksearch_cli.py", skill)
        self.assertIn("external environment", skill)
        self.assertIn("restricted installed config", skill)
        self.assertNotIn("复制为 .env", env_example)
        self.assertIn("不要在源码目录创建 .env", env_example)

    def test_module_import_does_not_load_dotenv(self) -> None:
        load_grok_module()

    def test_cli_runtime_loads_dotenv(self) -> None:
        module = load_grok_module()
        loader = mock.Mock()

        with mock.patch.object(module, "load_dotenv", loader), mock.patch.object(
            sys,
            "argv",
            ["groksearch_cli", "get_config_info", "--no-test"],
        ), mock.patch.dict(
            os.environ,
            {"GROK_API_URL": "https://api.example.com", "GROK_API_KEY": "secret"},
            clear=True,
        ), redirect_stdout(io.StringIO()):
            module.main()

        loader.assert_called_once_with()

    def test_runtime_dotenv_loader_keeps_first_empty_and_external_env(self) -> None:
        module = load_dotenv_module()

        with tempfile.TemporaryDirectory() as directory:
            scripts_dir = Path(directory) / "scripts"
            scripts_dir.mkdir()
            (Path(directory) / ".env").write_text(
                "GROK_API_KEY=\nGROK_API_KEY=stale-secret\n",
                encoding="utf-8",
            )
            with mock.patch.dict(
                module.load_dotenv.__globals__,
                {"__file__": str(scripts_dir / "groksearch_cli.py")},
            ):
                with mock.patch.dict(os.environ, {}, clear=True):
                    self.assertTrue(module.load_dotenv())
                    self.assertEqual(os.environ.get("GROK_API_KEY"), "")

                with mock.patch.dict(
                    os.environ,
                    {"GROK_API_KEY": "external-secret"},
                    clear=True,
                ):
                    self.assertTrue(module.load_dotenv())
                    self.assertEqual(os.environ.get("GROK_API_KEY"), "external-secret")

                (Path(directory) / ".env").write_text(
                    "GROK_API_KEY=file-secret\n",
                    encoding="utf-8",
                )
                with mock.patch.dict(os.environ, {"GROK_API_KEY": ""}, clear=True):
                    self.assertTrue(module.load_dotenv())
                    self.assertEqual(os.environ.get("GROK_API_KEY"), "")

    def test_runtime_reads_default_model_from_defaults_json(self) -> None:
        defaults = json.loads((GROK_ROOT / "defaults.json").read_text(encoding="utf-8"))
        module = load_grok_module()
        module.Config._instance = None

        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(module.Config().grok_model, defaults["model"])

        self.assertEqual(defaults["model"], "grok-4.20-non-reasoning")

    def test_configured_model_is_used_exactly(self) -> None:
        module = load_grok_module()
        module.Config._instance = None

        with mock.patch.dict(
            os.environ,
            {
                "GROK_API_URL": "https://openrouter.example.com/v1",
                "GROK_MODEL": "vendor/model",
            },
            clear=True,
        ):
            self.assertEqual(module.Config().grok_model, "vendor/model")

    def test_web_search_rejects_non_array_responses(self) -> None:
        module = load_grok_module()

        class Provider:
            def __init__(self, response: str) -> None:
                self.response = response

            async def search(self, *args) -> str:
                return self.response

        args = SimpleNamespace(
            model="",
            query="query",
            platform="",
            min_results=1,
            max_results=3,
            raw=False,
            extra_sources=0,
        )
        for response in ("not json", '{"error":"upstream failure"}', '{"results":[]}'):
            with self.subTest(response=response):
                stdout = io.StringIO()
                stderr = io.StringIO()
                with mock.patch.object(
                    module,
                    "GrokSearchProvider",
                    return_value=Provider(response),
                ), mock.patch.dict(os.environ, GROK_ENV, clear=True), redirect_stdout(
                    stdout
                ), redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as raised:
                        asyncio.run(module.cmd_web_search(args))

                self.assertNotEqual(raised.exception.code, 0)
                self.assertEqual(stdout.getvalue(), "")
                self.assertIn("error", json.loads(stderr.getvalue()))

    def test_web_search_array_and_raw_responses_succeed(self) -> None:
        module = load_grok_module()

        class Provider:
            def __init__(self, response: str) -> None:
                self.response = response

            async def search(self, *args) -> str:
                return self.response

        args = SimpleNamespace(
            model="",
            query="query",
            platform="",
            min_results=1,
            max_results=3,
            raw=False,
            extra_sources=0,
        )
        valid_result = {
            "title": "result",
            "url": "https://example.com/page",
            "description": "description",
        }
        for response, raw in ((json.dumps([valid_result]), False), ("not json", True)):
            with self.subTest(raw=raw):
                args.raw = raw
                stdout = io.StringIO()
                stderr = io.StringIO()
                with mock.patch.object(
                    module,
                    "GrokSearchProvider",
                    return_value=Provider(response),
                ), mock.patch.dict(os.environ, GROK_ENV, clear=True), redirect_stdout(
                    stdout
                ), redirect_stderr(stderr):
                    asyncio.run(module.cmd_web_search(args))

                self.assertEqual(stderr.getvalue(), "")
                self.assertEqual(
                    stdout.getvalue().strip() if raw else json.loads(stdout.getvalue()),
                    response if raw else [valid_result],
                )

    def test_web_search_rejects_malformed_result_entries(self) -> None:
        module = load_grok_module()

        class Provider:
            def __init__(self, response: str) -> None:
                self.response = response

            async def search(self, *args) -> str:
                return self.response

        invalid_results = (
            ["not-an-object"],
            [{"title": "", "url": "https://example.com", "description": "summary"}],
            [{"title": "title", "url": "ftp://example.com", "description": "summary"}],
            [{"title": "title", "url": "https:///missing-host", "description": "summary"}],
            [{"title": "title", "url": "https://trusted.example@evil.example", "description": "summary"}],
            [{"title": "title", "url": "https://example.com", "description": ""}],
        )
        args = SimpleNamespace(
            model="",
            query="query",
            platform="",
            min_results=1,
            max_results=3,
            raw=False,
            extra_sources=0,
        )

        for results in invalid_results:
            with self.subTest(results=results):
                stdout = io.StringIO()
                stderr = io.StringIO()
                with mock.patch.object(
                    module,
                    "GrokSearchProvider",
                    return_value=Provider(json.dumps(results)),
                ), mock.patch.dict(os.environ, GROK_ENV, clear=True), redirect_stdout(
                    stdout
                ), redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as raised:
                        asyncio.run(module.cmd_web_search(args))

                self.assertNotEqual(raised.exception.code, 0)
                self.assertEqual(stdout.getvalue(), "")
                self.assertIn("error", json.loads(stderr.getvalue()))

    def test_malformed_optional_tavily_results_do_not_discard_grok_results(self) -> None:
        module = load_grok_module()

        class Provider:
            def __init__(self, *args) -> None:
                pass

            async def search(self, *args) -> str:
                return json.dumps(
                    [
                        {
                            "title": "grok",
                            "url": "https://example.com/grok",
                            "description": "primary result",
                        }
                    ]
                )

        args = SimpleNamespace(
            model="",
            query="query",
            platform="",
            min_results=1,
            max_results=3,
            raw=False,
            extra_sources=3,
        )
        extras = [
            "not-an-object",
            {"title": "empty", "url": "https://example.com/empty", "description": ""},
            {
                "title": "deceptive",
                "url": "https://trusted.example@evil.example",
                "description": "userinfo URL",
            },
        ]
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(module, "GrokSearchProvider", Provider), mock.patch.object(
            module,
            "_call_tavily_search",
            new=mock.AsyncMock(return_value=(extras, None)),
        ), mock.patch.dict(
            os.environ,
            {**GROK_ENV, "TAVILY_API_KEY": "tavily-secret"},
            clear=True,
        ), redirect_stdout(stdout), redirect_stderr(stderr):
            asyncio.run(module.cmd_web_search(args))

        self.assertEqual(
            json.loads(stdout.getvalue()),
            [
                {
                    "title": "grok",
                    "url": "https://example.com/grok",
                    "description": "primary result",
                }
            ],
        )
        self.assertIn("忽略", stderr.getvalue())

    def test_all_grok_and_tavily_responses_use_bounded_streaming(self) -> None:
        source = (GROK_ROOT / "scripts" / "groksearch_cli.py").read_text(encoding="utf-8")

        self.assertNotIn("response.json()", source)
        self.assertNotIn("client.post(", source)
        self.assertNotIn("client.get(", source)
        self.assertGreaterEqual(source.count("client.stream("), 6)

    def test_response_byte_reader_rejects_oversized_payloads(self) -> None:
        module = load_grok_module()

        class Response:
            async def aiter_bytes(self):
                yield b"123"
                yield b"45"

        self.assertEqual(module.MAX_RESPONSE_BYTES, 10 * 1024 * 1024)
        with self.assertRaises(module.ResponseTooLargeError):
            asyncio.run(module._read_response_bytes(Response(), max_bytes=4))

    def test_sse_parser_counts_bytes_without_retaining_full_body_copy(self) -> None:
        module = load_grok_module()

        class Response:
            async def aiter_bytes(self):
                yield b'data: {"choices":[{"delta":{"content":"hel'
                yield b'lo"}}]}\n\ndata: [DONE]\n'

        provider = module.GrokSearchProvider("https://api.example.com", "secret", "model")
        self.assertEqual(
            asyncio.run(provider._parse_streaming_response(Response())),
            "hello",
        )
        source = (GROK_ROOT / "scripts" / "groksearch_cli.py").read_text(encoding="utf-8")
        self.assertNotIn("full_body_buffer", source)
        self.assertNotIn("content +=", source)

    def test_sse_parser_accepts_cr_and_chunk_split_crlf_line_endings(self) -> None:
        module = load_grok_module()
        provider = module.GrokSearchProvider("https://api.example.com", "secret", "model")

        class Response:
            def __init__(self, chunks: list[bytes]) -> None:
                self.chunks = chunks

            async def aiter_bytes(self):
                for chunk in self.chunks:
                    yield chunk

        streams = (
            (
                "cr",
                [b'data: {"choices":[{"delta":{"content":"cr"}}]}\r\rdata: [DONE]\r'],
                "cr",
            ),
            (
                "split-crlf",
                [
                    b'data: {"choices":[{"delta":{"content":"split"}}]}\r',
                    b'\n\r',
                    b'\ndata: [DONE]\r',
                    b'\n',
                ],
                "split",
            ),
        )

        for name, chunks, expected in streams:
            with self.subTest(name=name):
                self.assertEqual(
                    asyncio.run(provider._parse_streaming_response(Response(chunks))),
                    expected,
                )

    def test_sse_parser_rejects_responses_above_byte_limit(self) -> None:
        module = load_grok_module()

        class Response:
            async def aiter_bytes(self):
                yield b"123"
                yield b"45"

        provider = module.GrokSearchProvider("https://api.example.com", "secret", "model")
        with mock.patch.object(module, "MAX_RESPONSE_BYTES", 4), self.assertRaises(
            module.ResponseTooLargeError
        ):
            asyncio.run(provider._parse_streaming_response(Response()))

    def test_malformed_chat_response_shapes_fail_cleanly(self) -> None:
        module = load_grok_module()
        provider = module.GrokSearchProvider("https://api.example.com", "secret", "model")

        class Attempt:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

        async def attempts():
            yield Attempt()

        class Response:
            def __init__(self, body: bytes) -> None:
                self.body = body

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            def raise_for_status(self):
                return None

            async def aiter_bytes(self):
                yield self.body

        class Client:
            def __init__(self, body: bytes) -> None:
                self.body = body

            def stream(self, *args, **kwargs):
                return Response(self.body)

        for body in (
            b"[]",
            b"1",
            b'{"choices":{}}',
            b'{"choices":[1]}',
            b'{"choices":[{"message":1}]}',
        ):
            with self.subTest(non_stream=body), mock.patch.object(
                module,
                "AsyncRetrying",
                return_value=attempts(),
            ), mock.patch.object(
                module,
                "get_http_client",
                new=mock.AsyncMock(return_value=Client(body)),
            ):
                self.assertEqual(asyncio.run(provider._execute_non_stream({})), "")

        for body in (b"data: []\n", b'data: {"choices":[1]}\n'):
            with self.subTest(sse=body):
                with self.assertRaises(module.EmptyStreamError):
                    asyncio.run(provider._parse_streaming_response(Response(body)))

    def test_explicit_search_model_is_used_exactly(self) -> None:
        module = load_grok_module()
        captured = {}

        class Provider:
            def __init__(self, api_url: str, api_key: str, model: str) -> None:
                captured["model"] = model

            async def search(self, *args) -> str:
                return json.dumps(
                    [
                        {
                            "title": "result",
                            "url": "https://example.com",
                            "description": "description",
                        }
                    ]
                )

        args = SimpleNamespace(
            model="vendor/explicit-model",
            query="query",
            platform="",
            min_results=1,
            max_results=3,
            raw=False,
            extra_sources=0,
        )
        with mock.patch.object(module, "GrokSearchProvider", Provider), mock.patch.dict(
            os.environ,
            {**GROK_ENV, "GROK_API_URL": "https://openrouter.example.com/v1"},
            clear=True,
        ), redirect_stdout(io.StringIO()):
            asyncio.run(module.cmd_web_search(args))

        self.assertEqual(captured["model"], "vendor/explicit-model")

    def test_retry_after_is_clamped_to_max_wait(self) -> None:
        module = load_grok_module()
        response = SimpleNamespace(headers={"Retry-After": "999"})

        self.assertEqual(module._WaitWithRetryAfter(1, 7)._parse_retry_after(response), 7)

    def test_get_config_info_missing_config_uses_stderr_and_nonzero_exit(self) -> None:
        module = load_grok_module()
        module.Config._instance = None
        module.config = module.Config()
        stdout = io.StringIO()
        stderr = io.StringIO()

        with mock.patch.dict(os.environ, {}, clear=True), redirect_stdout(stdout), redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                asyncio.run(module.cmd_get_config_info(SimpleNamespace(no_test=True)))

        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("❌", stderr.getvalue())

    def test_get_config_info_failed_connection_uses_stderr_and_nonzero_exit(self) -> None:
        module = load_grok_module()
        module.config = SimpleNamespace(
            grok_api_url="https://api.example.com",
            grok_api_key="secret",
            get_config_info=lambda: {"config_status": "✅ 配置完成"},
        )

        class Client:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            def stream(self, *args, **kwargs):
                class Response:
                    status_code = 503

                    async def __aenter__(self):
                        return self

                    async def __aexit__(self, *args):
                        return None

                return Response()

        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(module.httpx, "AsyncClient", return_value=Client()), redirect_stdout(
            stdout
        ), redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                asyncio.run(module.cmd_get_config_info(SimpleNamespace(no_test=False)))

        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("HTTP 503", stderr.getvalue())

    def test_web_fetch_rejects_invalid_urls_before_provider_call(self) -> None:
        module = load_grok_module()

        for url in (
            "https://trusted.example@evil.example/path",
            "https://user:secret@example.com/path",
            "//trusted.example@evil.example/path",
            "user:secret@example.com/path",
            "http://",
            "https:///path",
            "http://:80",
            "https://example.com:bad",
            "https://example.com:65536",
        ):
            with self.subTest(url=url), mock.patch.object(
                module,
                "_call_tavily_extract",
                new=mock.AsyncMock(side_effect=AssertionError("provider must not run")),
            ), mock.patch.dict(
                os.environ,
                {"TAVILY_API_KEY": "tavily-secret"},
                clear=True,
            ), redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    asyncio.run(
                        module.cmd_web_fetch(
                            SimpleNamespace(url=url, fallback_grok=False, out=None)
                        )
                    )

                self.assertNotEqual(raised.exception.code, 0)

    def test_web_map_rejects_userinfo_urls_before_provider_call(self) -> None:
        module = load_grok_module()

        for url in (
            "https://trusted.example@evil.example/path",
            "https://user:secret@example.com/path",
            "//trusted.example@evil.example/path",
            "user:secret@example.com/path",
        ):
            args = SimpleNamespace(
                url=url,
                instructions="",
                max_depth=1,
                max_breadth=2,
                limit=3,
                timeout=5,
            )
            with self.subTest(url=url), mock.patch.object(
                module,
                "_call_tavily_map",
                new=mock.AsyncMock(side_effect=AssertionError("provider must not run")),
            ), redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    asyncio.run(module.cmd_web_map(args))

                self.assertNotEqual(raised.exception.code, 0)

    def test_normalize_url_allows_at_sign_outside_authority(self) -> None:
        module = load_grok_module()

        self.assertEqual(
            module.normalize_url("https://example.com/path@name?query=a@b#part@c"),
            "https://example.com/path@name?query=a@b#part@c",
        )
        self.assertEqual(
            module.normalize_url("//example.com/path@name"),
            "https://example.com/path@name",
        )
        self.assertEqual(
            module.normalize_url("example.com/path@name"),
            "https://example.com/path@name",
        )

    def test_normalize_url_rejects_invalid_explicit_authorities_and_ports(self) -> None:
        module = load_grok_module()

        for url in (
            "http://",
            "https:///path",
            "http://:80",
            "https://example.com:",
            "https://example.com:bad",
            "https://example.com:65536",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                module.normalize_url(url)

        self.assertEqual(
            module.normalize_url("http://[::1]:8080/path@name?query=a@b#part@c"),
            "http://[::1]:8080/path@name?query=a@b#part@c",
        )

    def test_normalize_url_validates_ports_in_all_input_forms(self) -> None:
        module = load_grok_module()

        for url in (
            "example.com:bad",
            "//example.com:65536",
            "[::1]:bad",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                module.normalize_url(url)

        for url, expected in (
            ("//[::1]:8080/path@name", "http://[::1]:8080/path@name"),
            ("[::1]:8080/path@name", "http://[::1]:8080/path@name"),
        ):
            with self.subTest(url=url):
                self.assertEqual(module.normalize_url(url), expected)

    def test_tavily_map_rejects_malformed_success_responses(self) -> None:
        module = load_grok_module()

        class Response:
            def __init__(self, data) -> None:
                self.body = json.dumps(data).encode()

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            def raise_for_status(self):
                return None

            async def aiter_bytes(self):
                yield self.body

        class Client:
            def __init__(self, data) -> None:
                self.response = Response(data)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            def stream(self, *args, **kwargs):
                return self.response

        invalid_responses = (
            [],
            None,
            {},
            {"base_url": 1, "results": [], "response_time": 0},
            {"base_url": "https://example.com", "results": {}, "response_time": 0},
            {"base_url": "https://example.com", "results": [1], "response_time": 0},
            {"base_url": "https://example.com", "results": [], "response_time": "1"},
        )
        with mock.patch.dict(
            os.environ,
            {"TAVILY_API_KEY": "tavily-secret"},
            clear=True,
        ):
            for data in invalid_responses:
                with self.subTest(data=data), mock.patch.object(
                    module.httpx,
                    "AsyncClient",
                    return_value=Client(data),
                ):
                    result = asyncio.run(module._call_tavily_map("https://example.com"))
                    self.assertIsInstance(result.get("error"), str)

            with mock.patch.object(
                module.httpx,
                "AsyncClient",
                return_value=Client({"error": "upstream failure"}),
            ):
                self.assertEqual(
                    asyncio.run(module._call_tavily_map("https://example.com")),
                    {"error": "upstream failure"},
                )

            valid = {
                "base_url": "https://example.com",
                "results": ["https://example.com/page"],
                "response_time": 0.5,
            }
            with mock.patch.object(
                module.httpx,
                "AsyncClient",
                return_value=Client(valid),
            ):
                self.assertEqual(
                    asyncio.run(module._call_tavily_map("https://example.com")),
                    valid,
                )

    def test_web_map_errors_use_stderr_and_nonzero_exit(self) -> None:
        module = load_grok_module()
        args = SimpleNamespace(
            url="https://example.com",
            instructions="",
            max_depth=1,
            max_breadth=2,
            limit=3,
            timeout=5,
        )
        stdout = io.StringIO()
        stderr = io.StringIO()

        with mock.patch.object(
            module,
            "_call_tavily_map",
            new=mock.AsyncMock(return_value={"error": "upstream failure"}),
        ), redirect_stdout(stdout), redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                asyncio.run(module.cmd_web_map(args))

        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(json.loads(stderr.getvalue()), {"error": "upstream failure"})


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""
Persistent Python wrapper for Promptfoo.

This wrapper loads a user script once and handles multiple requests
via a simple control protocol over stdin/stdout.

Protocol:
  - Node writes {"functionName": ..., "args": [...]} to a private JSON file.
  - Node sends "CALL_FILE|<base64 of UTF-8 path>\n".
  - Worker reads the request, then overwrites the file with the response.
  - Worker sends "\nDONE|<same base64 path>\n".
  - Node sends: "SHUTDOWN\n" to exit

Legacy callers can send "CALL|[<function_name>|]<request_file>|<response_file>\n"
with an argument array in the request file. DONE echoes the response path.

Control messages (READY, DONE|) are matched line-anchored by Node, so they are
emitted with a leading newline: user code may leave stdout mid-line (a write
without a trailing newline), and a control marker glued onto that partial line
would never match.

"""

import asyncio
import base64
import concurrent.futures
import contextlib
import contextvars
import importlib.util
import inspect
import json
import os
import queue
import sys
import threading
import time
import traceback
import warnings
import weakref
from collections import deque
from collections.abc import MutableMapping


class _WeakIdentityDictionary(MutableMapping):
    """Weakly key callback ownership without invoking handle value comparisons."""

    def __init__(self):
        self._data = {}

    def __getitem__(self, key):
        reference, value = self._data[id(key)]
        if reference() is not key:
            raise KeyError(key)
        return value

    def __setitem__(self, key, value):
        identity = id(key)

        def remove(reference):
            with _request_callbacks_lock:
                current = self._data.get(identity)
                if current is not None and current[0] is reference:
                    del self._data[identity]

        self._data[identity] = (weakref.ref(key, remove), value)

    def __delitem__(self, key):
        self[key]
        del self._data[id(key)]

    def __iter__(self):
        for reference, _value in list(self._data.values()):
            key = reference()
            if key is not None:
                yield key

    def __len__(self):
        return len(self._data)

    def clear(self):
        self._data.clear()


# ============================================================================
# OpenTelemetry Tracing Support (Optional)
# ============================================================================
# When PROMPTFOO_ENABLE_OTEL=true, automatically instruments Python provider
# calls with OpenTelemetry spans that link to the parent trace from Promptfoo.
#
# Requirements (optional):
#   pip install opentelemetry-api opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
# ============================================================================

_tracer = None
_tracing_enabled = False
_worker_mode = False
_main_thread_signal_removals = queue.SimpleQueue()
_main_thread_signal_lock = threading.RLock()
_main_thread_signal_bridge_active = False
_worker_loop = None
_owns_worker_loop = False
_retired_worker_loops = []
_provider_loop = None
_request_scope = contextvars.ContextVar("promptfoo_request_scope", default=False)
_request_context_probe = contextvars.ContextVar("promptfoo_request_context_probe")
_request_finalizer_submit = contextvars.ContextVar(
    "promptfoo_request_finalizer_submit", default=False
)
_request_tasks = set()
_request_task_creation = threading.local()
_provider_tasks = weakref.WeakSet()
_request_finalizer_tasks = set()
_request_executor_futures = {}
_executor_bridge_lock = threading.Lock()
_executor_bridge_state = None
_wrap_executor_future = asyncio.wrap_future
_request_asyncgens = weakref.WeakKeyDictionary()
_request_loop_observers = {}
_request_callbacks = _WeakIdentityDictionary()
_request_event_handles = weakref.WeakKeyDictionary()
_transport_request_owners = _WeakIdentityDictionary()
_request_callbacks_lock = threading.RLock()
_native_asyncgen_finalizer_code = getattr(
    getattr(asyncio.BaseEventLoop, "_asyncgen_finalizer_hook", None), "__code__", None
)
_native_create_task = asyncio.BaseEventLoop.create_task
_native_get_task_factory = asyncio.BaseEventLoop.get_task_factory
_native_check_closed = asyncio.BaseEventLoop._check_closed
_native_task_type = asyncio.Task
_task_types = (asyncio.Task, getattr(asyncio.tasks, "_PyTask", asyncio.Task))
_native_loop_types = tuple(
    loop_type
    for loop_type in (
        asyncio.SelectorEventLoop,
        getattr(asyncio, "ProactorEventLoop", None),
    )
    if loop_type is not None
)


def _init_tracing():
    """Initialize OpenTelemetry tracing if enabled and packages are available."""
    global _tracer, _tracing_enabled

    if os.getenv("PROMPTFOO_ENABLE_OTEL", "").lower() not in ("true", "1", "yes"):
        return

    try:
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter,
        )
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import SimpleSpanProcessor

        # Get endpoint from environment or use default Promptfoo OTLP receiver
        base_endpoint = os.getenv(
            "OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318"
        )
        endpoint = f"{base_endpoint.rstrip('/')}/v1/traces"

        provider = TracerProvider()
        exporter = OTLPSpanExporter(endpoint=endpoint)
        provider.add_span_processor(SimpleSpanProcessor(exporter))
        trace.set_tracer_provider(provider)

        _tracer = trace.get_tracer("promptfoo.python.provider")
        _tracing_enabled = True

    except ImportError:
        print(
            "[PythonProvider] OpenTelemetry packages not installed, tracing disabled. "
            "Install with: pip install opentelemetry-api opentelemetry-sdk opentelemetry-exporter-otlp-proto-http",
            file=sys.stderr,
            flush=True,
        )
    except Exception as e:
        print(
            f"[PythonProvider] Failed to initialize tracing: {e}",
            file=sys.stderr,
            flush=True,
        )


# Initialize tracing at module load
_init_tracing()


def load_user_module(script_path):
    """Load and return the user's Python module."""
    script_dir = os.path.dirname(os.path.abspath(script_path))
    module_name = os.path.basename(script_path).rsplit(".", 1)[0]

    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)

    spec = importlib.util.spec_from_file_location(module_name, script_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module from {script_path}")

    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    return module


def get_callable(module, method_name):
    """Get the callable method from module, supporting 'Class.method' syntax."""
    try:
        if "." in method_name:
            class_name, classmethod_name = method_name.split(".", 1)
            cls = getattr(module, class_name)
            return getattr(cls, classmethod_name)
        else:
            return getattr(module, method_name)
    except AttributeError as e:
        # Provide helpful error message when function not found
        available_funcs = [
            name
            for name in dir(module)
            if callable(getattr(module, name, None)) and not name.startswith("_")
        ]

        error_lines = [
            f"Function '{method_name}' not found in module '{module.__name__}'",
            "",
            f"Available functions in your module: {', '.join(available_funcs) if available_funcs else '(none)'}",
            "",
            "Expected function names for promptfoo:",
            "  • call_api(prompt, options, context) - for chat/completions",
            "  • call_embedding_api(prompt, options) - for embeddings",
            "  • call_classification_api(prompt, options) - for classification",
            "",
        ]

        # Fuzzy match suggestion
        if available_funcs:
            # Check for common mistakes
            method_lower = method_name.lower()
            for func in available_funcs:
                func_lower = func.lower()
                # Check if user used 'get_' instead of 'call_'
                if method_lower.replace("call_", "") == func_lower.replace("get_", ""):
                    error_lines.append(
                        f"💡 Did you mean to rename '{func}' to '{method_name}'?"
                    )
                    break
                # Check if function name is similar (missing 'call_' prefix)
                elif method_lower.replace("call_", "") == func_lower:
                    error_lines.append(
                        f"💡 Did you mean to rename '{func}' to '{method_name}'?"
                    )
                    break
                # Check if it's just a typo (Levenshtein-like)
                elif (
                    len(set(method_lower) & set(func_lower)) > len(method_lower) * 0.6
                    and abs(len(method_lower) - len(func_lower)) <= 3
                ):
                    error_lines.append(f"💡 Did you mean '{func}'?")
                    break

        error_lines.append(
            "\nSee https://www.promptfoo.dev/docs/providers/python/ for details."
        )

        raise AttributeError("\n".join(error_lines)) from e


def call_method(method_callable, args):
    """Call the method, handling both sync and async functions."""
    is_async = inspect.iscoroutinefunction(method_callable)
    if not _worker_mode:
        if is_async:
            return asyncio.run(method_callable(*args))
        return method_callable(*args)

    if not is_async:
        # Synchronous providers manage their own loops and exit-hook work.
        loop = _worker_loop
        tracking = (
            _track_request_tasks(loop)
            if loop is not None and not loop.is_closed()
            else contextlib.nullcontext()
        )
        try:
            # A synchronous method may drive existing request tasks on the loop.
            # Track their descendants without making synchronous work request-owned.
            with tracking:
                return method_callable(*args)
        finally:
            _remember_provider_loop()

    loop = _ensure_worker_loop()
    token = _request_scope.set(True)
    try:
        with _track_request_tasks(loop):
            return loop.run_until_complete(method_callable(*args))
    finally:
        _request_scope.reset(token)
        _remember_provider_loop()
        # A separate worker loop is only needed while dispatching async methods.
        # Restore a provider's loop before a later synchronous method reads it.
        provider_loop = _provider_loop
        if provider_loop is not None and not provider_loop.is_closed():
            if _current_loop() is not provider_loop:
                asyncio.set_event_loop(provider_loop)
        elif _current_loop() is loop:
            # Keep the worker-owned loop private from later synchronous methods.
            _clear_worker_loop_registration()


def _clear_worker_loop_registration():
    """Clear registration without turning a pending child detach into an error."""
    with warnings.catch_warnings():
        # SafeChildWatcher retains its handlers and checks them on reattachment.
        # Ignore only the stdlib warning from this deliberate worker detachment.
        warnings.filterwarnings(
            "ignore",
            message=(
                r"^A loop is being detached "
                r"from a child watcher with pending handlers$"
            ),
            category=RuntimeWarning,
            module=r"^asyncio\.unix_events$",
        )
        asyncio.set_event_loop(None)


def _current_loop():
    """Read the registered loop without the stdlib's legacy implicit creation."""
    if sys.version_info < (3, 14):
        policy = asyncio.get_event_loop_policy()
        if (
            getattr(policy.get_event_loop, "__func__", None)
            is asyncio.DefaultEventLoopPolicy.get_event_loop
        ):
            # Restrict this read-only compatibility probe to the exact stdlib
            # implementation. Custom policies retain ownership of their loops.
            missing = object()
            loop = getattr(getattr(policy, "_local", None), "_loop", missing)
            if loop is not missing:
                return loop

    try:
        # Python 3.14+ raises when no loop is registered instead of creating one.
        with warnings.catch_warnings():
            warnings.filterwarnings(
                "ignore",
                message="There is no current event loop",
                category=DeprecationWarning,
            )
            return asyncio.get_event_loop()
    except RuntimeError:
        return None


def _remember_provider_loop(*, temporary_loop=None):
    """Keep provider registrations made at import, during a call, or its cleanup."""
    global _provider_loop

    loop = _current_loop()
    if (
        loop is not None
        and loop is not _worker_loop
        and loop is not temporary_loop
        and not loop.is_closed()
    ):
        _provider_loop = loop
    return loop


def _ensure_worker_loop():
    """Return an idle, open loop registered for the worker's current thread."""
    global _worker_loop, _owns_worker_loop

    current = _remember_provider_loop()
    if _worker_loop is None:
        _worker_loop = current
        _owns_worker_loop = False
    if _worker_loop is None or _worker_loop.is_closed() or _worker_loop.is_running():
        if _worker_loop is not None and not _worker_loop.is_closed():
            _retired_worker_loops.append((_worker_loop, _owns_worker_loop))
        _worker_loop = asyncio.new_event_loop()
        _owns_worker_loop = True
    asyncio.set_event_loop(_worker_loop)
    return _worker_loop


def _create_request_task(loop, create_task, coroutine, kwargs):
    """Keep only tasks created by a request or one of its existing tasks."""
    task_context = kwargs.get("context")
    requested = (
        _request_scope.get()
        or asyncio.current_task(loop=loop) in _request_tasks
        or _remember_creating_request_task(loop)
        or (
            isinstance(task_context, contextvars.Context)
            and task_context.get(_request_scope, False)
        )
    )
    if not requested:
        task = create_task(coroutine, **kwargs)
        if isinstance(task, asyncio.Task):
            _provider_tasks.add(task)
        return task

    finalizing = _request_finalizer_submit.get()
    finalizer_token = _request_finalizer_submit.set(False)
    token = _request_scope.set(True)
    context_token = None
    try:
        if isinstance(task_context, contextvars.Context) and not task_context.get(
            _request_scope, False
        ):
            # A directly constructed eager Task can suspend without scheduling a
            # step through the observer. Protect existing tasks in this Context
            # before temporarily marking the same object for a new request Task.
            get_context = getattr(asyncio.Task, "get_context", None)
            if get_context is not None:
                for existing in asyncio.all_tasks(loop):
                    if (
                        isinstance(existing, asyncio.Task)
                        and existing not in _request_tasks
                        and get_context(existing) is task_context
                    ):
                        _provider_tasks.add(existing)
            try:
                context_token = task_context.run(_request_scope.set, True)
            except RuntimeError:
                # An already-entered Context may still be valid for deferred Task
                # creation. Keep the creator's own behavior in that case.
                pass
        # Eager factories may execute before the returned Task can be recorded.
        # Keep the original coroutine, keyword arguments and Context identity.
        with _track_request_asyncgens(loop):
            # The native creator with its default factory always returns a new
            # Task. Avoid scanning growing fan-out on that ordinary path. Check
            # the actual factory afresh, even if a provider overrides its getter.
            native_creation = (
                task_context is None
                and type(loop) in _native_loop_types
                and getattr(create_task, "__self__", None) is loop
                and getattr(create_task, "__func__", None) is _native_create_task
                and getattr(loop._check_closed, "__func__", None)
                is _native_check_closed
                and asyncio.tasks.Task is _native_task_type
                and _native_get_task_factory(loop) is None
            )
            provider_tasks_before_creation = None
            if not native_creation:
                provider_tasks_before_creation = _provider_tasks.copy()
                get_context = getattr(asyncio.Task, "get_context", None)
                if get_context is not None:
                    # A direct eager Task may suspend before the step observer sees
                    # it. Preserve an already-existing provider Context in that case.
                    provider_tasks_before_creation.update(
                        existing
                        for existing in asyncio.all_tasks(loop)
                        if isinstance(existing, asyncio.Task)
                        and existing not in _request_tasks
                        and not get_context(existing).get(_request_scope, False)
                    )
            frames = getattr(_request_task_creation, "frames", None)
            if frames is None:
                frames = _request_task_creation.frames = []
            frames.append((loop, coroutine, provider_tasks_before_creation, finalizing))
            try:
                task = create_task(coroutine, **kwargs)
            finally:
                frames.pop()
    finally:
        try:
            if context_token is not None:
                task_context.run(_request_scope.reset, context_token)
        finally:
            _request_scope.reset(token)
            _request_finalizer_submit.reset(finalizer_token)

    # A factory may coalesce work onto an existing provider Task. Only ownership
    # known before creation takes precedence; a new Task may first step in a
    # factory-selected empty Context before this request boundary records it.
    if (
        provider_tasks_before_creation is None
        or task in _request_tasks
        or task not in provider_tasks_before_creation
    ):
        _remember_request_task(task, finalizing=finalizing)
    else:
        _provider_tasks.add(task)
    return task


def _remember_creating_request_task(loop):
    """Recognize the original request coroutine during factory eager execution."""
    frames = getattr(_request_task_creation, "frames", ())
    if not frames:
        return False
    current = asyncio.current_task(loop=loop)
    candidates = [current] if current is not None else []
    python_task_type = getattr(asyncio.tasks, "_PyTask", ())
    python_current = getattr(asyncio.tasks, "_current_tasks", None)
    if type(python_current) is dict:
        # Python 3.14 keeps Python Tasks separate from the native current-task
        # getter. Match the loop by identity without imposing new hash behavior.
        for owner, task in python_current.copy().items():
            if (
                owner is loop
                and isinstance(task, python_task_type)
                and task is not current
            ):
                candidates.append(task)
                break
    for owner, coroutine, provider_tasks, finalizing in reversed(frames):
        for task in candidates:
            if (
                owner is loop
                and task.get_coro() is coroutine
                and (provider_tasks is None or task not in provider_tasks)
            ):
                get_context = getattr(_native_task_type, "get_context", None)
                if get_context is not None and isinstance(task, _native_task_type):
                    task_context = get_context(task)
                elif isinstance(task, python_task_type):
                    task_context = getattr(task, "_context", None)
                else:
                    return False
                if not isinstance(task_context, contextvars.Context):
                    return False
                # current_task also stays the same inside another Context.run().
                # Only its actual execution Context establishes eager provenance.
                marker = object()
                token = _request_context_probe.set(marker)
                try:
                    same_context = task_context.get(_request_context_probe) is marker
                finally:
                    _request_context_probe.reset(token)
                if not same_context:
                    return False
                _remember_request_task(task, finalizing=finalizing)
                return True
    return False


def _remember_request_task(task, *, finalizing=False):
    if task not in _request_tasks:
        _request_tasks.add(task)
        task.add_done_callback(_request_tasks.discard)
    if finalizing and task not in _request_finalizer_tasks:
        _request_finalizer_tasks.add(task)
        task.add_done_callback(_request_finalizer_tasks.discard)


@contextlib.contextmanager
def _replace_loop_method(loop, name, replacement):
    """Temporarily replace a writable method without changing its attribute layout."""
    instance_attributes = getattr(loop, "__dict__", None)
    missing = object()
    previous_override = (
        instance_attributes.get(name, missing)
        if instance_attributes is not None
        else missing
    )
    descriptor = inspect.getattr_static(type(loop), name, None)
    installed = False
    if instance_attributes is not None and not inspect.isdatadescriptor(descriptor):
        try:
            setattr(loop, name, replacement)
        except (AttributeError, TypeError):
            pass
        else:
            installed = True

    try:
        yield installed
    finally:
        # A provider may replace the public method itself. Keep that replacement.
        if installed and getattr(loop, name) is replacement:
            if previous_override is missing:
                delattr(loop, name)
            else:
                setattr(loop, name, previous_override)


@contextlib.contextmanager
def _track_request_asyncgens(loop, *, passthrough_unowned=False):
    """Observe first iteration during request work and delegate the loop's hooks."""
    previous = sys.get_asyncgen_hooks()
    owned = {}

    def firstiter(generator):
        if (
            _request_scope.get()
            or asyncio.current_task(loop=loop) in _request_tasks
            or _remember_creating_request_task(loop)
        ):
            owned[id(generator)] = weakref.ref(generator)
            _request_asyncgens[generator] = loop
        else:
            # An explicit provider Context can first-iterate inside this observer.
            # Replace any old ID record rather than inheriting its ownership.
            owned.pop(id(generator), None)
        if previous.firstiter is not None:
            previous.firstiter(generator)

    def finalizer(generator):
        # CPython clears weak references before calling the cached finalizer.
        # Keep only this observer's IDs, never a strong reference to a generator.
        requested = owned.pop(id(generator), None) is not None
        if not requested and passthrough_unowned:
            # Observing a whole loop iteration also sees provider callbacks.
            # Their cached native finalizer retains the collecting Context.
            if previous.finalizer is not None:
                previous.finalizer(generator)
            return
        token = _request_scope.set(requested)
        finalizer_token = _request_finalizer_submit.set(requested)
        try:
            if previous.finalizer is not None:
                previous.finalizer(generator)
        finally:
            _request_finalizer_submit.reset(finalizer_token)
            _request_scope.reset(token)

    sys.set_asyncgen_hooks(firstiter=firstiter, finalizer=finalizer)
    try:
        yield
    finally:
        current = sys.get_asyncgen_hooks()
        # Preserve either hook if the provider deliberately replaced it.
        sys.set_asyncgen_hooks(
            firstiter=previous.firstiter
            if current.firstiter is firstiter
            else current.firstiter,
            finalizer=previous.finalizer
            if current.finalizer is finalizer
            else current.finalizer,
        )
        for identity, reference in list(owned.items()):
            generator = reference()
            if generator is not None and generator.ag_frame is None:
                del owned[identity]


def _task_execution_owner(callback):
    """Recognize task stepping and wakeups, excluding ordinary bound methods."""
    task = getattr(callback, "__self__", None)
    if not isinstance(task, _task_types):
        return None
    callback_type = type(callback)
    if callback_type.__module__ in (
        "_asyncio",
        "builtins",
    ) and callback_type.__name__ in (
        "TaskStepMethWrapper",
        "TaskWakeupMethWrapper",
    ):
        # CPython 3.9 uses wrappers for both operations; newer versions retain
        # the step wrapper but expose wakeups as a built-in bound method.
        return task
    if inspect.isbuiltin(callback) and callback.__name__ == "task_wakeup":
        return task
    if inspect.ismethod(callback) and any(
        callback.__func__ is getattr(type(task), name, None)
        for name in ("_Task__step", "_Task__wakeup")
    ):
        # Preserve asyncio's Python Task implementation as well.
        return task
    return None


@contextlib.contextmanager
def _track_request_loop_iterations(loop):
    """Observe first iteration in callbacks that bypass the public schedulers."""
    for identity, (
        owner,
        _observer,
        _restore,
    ) in _request_loop_observers.copy().items():
        if owner.is_closed():
            retired = _request_loop_observers.pop(identity, None)
            if retired is not None:
                retired[2].close()
    identity = id(loop)
    existing = _request_loop_observers.get(identity)
    if existing is not None and existing[0] is loop:
        if getattr(loop, "_run_once", None) is existing[1]:
            try:
                yield
            finally:
                if loop.is_closed():
                    retired = _request_loop_observers.pop(identity, None)
                    if retired is not None:
                        retired[2].close()
            return
        # Keep a provider's replacement and observe its new driver on this call.
        retired = _request_loop_observers.pop(identity, None)
        if retired is not None:
            retired[2].close()
    previous_run_once = getattr(loop, "_run_once", None)
    if not callable(previous_run_once):
        yield
        return

    def same_hook(current, expected):
        return current is expected or (
            inspect.ismethod(current)
            and inspect.ismethod(expected)
            and current.__func__ is expected.__func__
            and current.__self__ is expected.__self__
        )

    def run_once(*args, **kwargs):
        # run_forever installs the loop's hooks before invoking this boundary.
        # Selector handles execute here with their original callbacks and args.
        current = sys.get_asyncgen_hooks()
        native = (
            getattr(loop, "_asyncgen_firstiter_hook", None),
            getattr(loop, "_asyncgen_finalizer_hook", None),
        )
        if not all(
            callable(expected) and same_hook(active, expected)
            for active, expected in zip(current, native)
        ):
            # Keep provider-installed sys hooks visible to its own callbacks.
            return previous_run_once(*args, **kwargs)
        with _track_request_asyncgens(loop, passthrough_unowned=True):
            return previous_run_once(*args, **kwargs)

    restore = contextlib.ExitStack()
    installed = restore.enter_context(_replace_loop_method(loop, "_run_once", run_once))
    try:
        yield
    finally:
        if (
            _worker_mode
            and not loop.is_closed()
            and installed
            and getattr(loop, "_run_once", None) is run_once
        ):
            # Request work can run after a synchronous call starts a loop thread.
            # Keep first-iteration observation until shutdown, including when the
            # thread has not yet entered run_forever as the call returns.
            _request_loop_observers[id(loop)] = (loop, run_once, restore)
        else:
            restore.close()


def _snapshot_request_registry(registry, *, items=False):
    """Snapshot under the registry RLock, retrying same-thread GC mutations."""
    while True:
        try:
            return list(registry.items() if items else registry)
        except RuntimeError as error:
            if type(error) is not RuntimeError or error.args not in (
                ("dictionary changed size during iteration",),
                ("dictionary keys changed during iteration",),
            ):
                raise
            # Cross-thread writers remain serialized by the caller's lock. A GC
            # finalizer on this thread may have scheduled another request handle.


@contextlib.contextmanager
def _track_request_callbacks(loop):
    """Observe callback work and remember request-owned handles for shutdown."""
    previous_call_soon = loop.call_soon
    previous_call_at = loop.call_at
    previous_call_soon_threadsafe = loop.call_soon_threadsafe

    def schedule_callback(schedule, callback, *args, **kwargs):
        # Leave invalid callbacks for the loop's own validation and error behavior.
        if (
            not callable(callback)
            or inspect.iscoroutinefunction(callback)
            or getattr(callback, "_is_coroutine", None) is not None
        ):
            return schedule(callback, *args, **kwargs)
        task = _task_execution_owner(callback)
        # A factory may choose an unmarked Context for its eager request Task.
        # Capture only implicit callback registration from that exact coroutine;
        # explicit Contexts (including provider Future notifications) stay intact.
        eager_request = kwargs.get(
            "context"
        ) is None and _remember_creating_request_task(loop)
        handle_ref = None
        executed = False

        def run_callback(*args):
            nonlocal executed
            with _request_callbacks_lock:
                executed = True
                if handle_ref is not None:
                    _request_callbacks.pop(handle_ref(), None)
            requested = _request_scope.get() or eager_request
            if task is not None:
                requested = task in _request_tasks or (
                    requested and task not in _provider_tasks
                )
                if requested and task not in _request_tasks:
                    # Direct asyncio.Task construction bypasses create_task, but
                    # its own execution Context still records request provenance.
                    _remember_request_task(
                        task, finalizing=_request_finalizer_submit.get()
                    )
                elif not requested:
                    _provider_tasks.add(task)
            if not requested and task is None:
                return callback(*args)
            # A shared explicit Context can be marked by another task while this
            # wakeup is queued. The task's own provenance takes precedence, also
            # while it creates descendants or first-iterates generators.
            token = _request_scope.set(requested)
            finalizer_token = (
                _request_finalizer_submit.set(False) if task is not None else None
            )
            try:
                tracking = (
                    _track_request_asyncgens(loop)
                    if requested
                    else contextlib.nullcontext()
                )
                with tracking:
                    return callback(*args)
            finally:
                if finalizer_token is not None:
                    _request_finalizer_submit.reset(finalizer_token)
                _request_scope.reset(token)

        handle = schedule(run_callback, *args, **kwargs)
        context = kwargs.get("context")
        requested = (
            _request_scope.get() or eager_request
            if context is None
            else isinstance(context, contextvars.Context)
            and context.get(_request_scope, False)
        )
        if task is not None:
            requested = task in _request_tasks or (
                requested and task not in _provider_tasks
            )
            if not requested:
                # Direct Task construction bypasses the public create_task hook.
                # Remember its first provider step before a shared Context changes.
                _provider_tasks.add(task)
        if requested and task is not None:
            # Cleanup may return before a new Task takes its first step. Its
            # explicitly inherited Context already establishes request ownership.
            finalizing = (
                _request_finalizer_submit.get()
                if context is None
                else context.get(_request_finalizer_submit, False)
            )
            _remember_request_task(task, finalizing=finalizing)
        # Task steps and wakeups must remain runnable while cancellation drains
        # their finally blocks. Only ordinary callbacks have queued work to cancel.
        if requested and task is None:
            # A threadsafe callback can execute before its scheduling thread gets
            # here. Register it only if the execution/registration handshake is open.
            # Native threadsafe handles hold their own lock while running the
            # callback. Read cancellation before taking the registry lock so its
            # execution handshake cannot invert those two locks.
            cancelled = handle.cancelled()
            with _request_callbacks_lock:
                handle_ref = weakref.ref(handle)
                if not executed and not cancelled:
                    _request_callbacks[handle] = loop
        return handle

    def call_soon(callback, *args, **kwargs):
        return schedule_callback(previous_call_soon, callback, *args, **kwargs)

    def call_soon_threadsafe(callback, *args, **kwargs):
        # A generator first iterated before borrowing retains the native hook,
        # so its GC submission does not pass through our first-iteration observer.
        # Identify that exact caller, not the aclose/athrow awaitable type: users
        # can legitimately submit the same callback shape as ordinary work.
        native_finalizer = False
        if (
            _native_asyncgen_finalizer_code is not None
            and len(args) == 1
            and not kwargs
            and inspect.isawaitable(args[0])
        ):
            try:
                create_task = loop.create_task
                if callback is create_task or (
                    getattr(callback, "__self__", None) is loop
                    and getattr(callback, "__func__", None) is not None
                    and getattr(callback, "__func__", None)
                    is getattr(create_task, "__func__", None)
                ):
                    native_finalizer = (
                        sys._getframe(1).f_code is _native_asyncgen_finalizer_code
                    )
            except Exception:
                # Optional provenance inspection may be unavailable or rejected by
                # a provider audit hook. Preserve the original scheduling behavior.
                pass
        token = (
            _request_finalizer_submit.set(True)
            if native_finalizer and _request_scope.get()
            else None
        )
        try:
            return schedule_callback(
                previous_call_soon_threadsafe, callback, *args, **kwargs
            )
        finally:
            if token is not None:
                _request_finalizer_submit.reset(token)

    def call_at(when, callback, *args, **kwargs):
        def schedule(callback, *args, **kwargs):
            return previous_call_at(when, callback, *args, **kwargs)

        return schedule_callback(schedule, callback, *args, **kwargs)

    try:
        with _replace_loop_method(loop, "call_soon", call_soon):
            # The stdlib's call_later delegates to call_at; intercept timers only once.
            with _replace_loop_method(loop, "call_at", call_at):
                with _replace_loop_method(
                    loop, "call_soon_threadsafe", call_soon_threadsafe
                ):
                    yield
    finally:
        with _request_callbacks_lock:
            pending = [
                (handle, _request_callbacks.get(handle))
                for handle in _snapshot_request_registry(_request_callbacks)
            ]
        for handle, owner in pending:
            if handle.cancelled():
                with _request_callbacks_lock:
                    if _request_callbacks.get(handle) is owner:
                        _request_callbacks.pop(handle, None)


def _snapshot_task_owners(loop):
    """Recover native task execution contexts before protecting provider work."""
    tasks = asyncio.all_tasks(loop) - _request_tasks
    unknown = tasks.difference(_provider_tasks)
    contexts = {}
    missing = set()
    get_context = getattr(_native_task_type, "get_context", None)
    python_task_type = getattr(asyncio.tasks, "_PyTask", ())
    for task in unknown:
        context = None
        if get_context is not None and isinstance(task, _native_task_type):
            context = get_context(task)
        elif isinstance(task, python_task_type):
            context = getattr(task, "_context", None)
        if isinstance(context, contextvars.Context):
            contexts[task] = context
        else:
            missing.add(task)
    if missing:
        for handle in list(getattr(loop, "_ready", ())):
            task = _task_execution_owner(getattr(handle, "_callback", None))
            if task in missing:
                context = _handle_context(handle)
                if isinstance(context, contextvars.Context):
                    contexts.setdefault(task, context)
        seen_waiters = set()
        for task in missing:
            waiter = getattr(task, "_fut_waiter", None)
            if not isinstance(waiter, asyncio.Future) or id(waiter) in seen_waiters:
                continue
            seen_waiters.add(id(waiter))
            for item in list(getattr(waiter, "_callbacks", None) or ()):
                if not isinstance(item, tuple) or len(item) != 2:
                    continue
                callback, context = item
                owner = _task_execution_owner(callback)
                if (
                    owner in missing
                    and getattr(owner, "_fut_waiter", None) is waiter
                    and isinstance(context, contextvars.Context)
                ):
                    contexts.setdefault(owner, context)
    for task, context in contexts.items():
        if context.get(_request_scope, False):
            _remember_request_task(
                task, finalizing=context.get(_request_finalizer_submit, False)
            )
    _provider_tasks.update(tasks - _request_tasks)


@contextlib.contextmanager
def _track_request_tasks(loop):
    """Track task creation and execution while preserving provider replacements."""
    # Snapshot task identities before the request can temporarily mark a Context
    # shared with provider work. Weak references do not prolong provider lifetimes.
    _snapshot_task_owners(loop)
    previous_create_task = loop.create_task

    def create_task(coro, **kwargs):
        return _create_request_task(loop, previous_create_task, coro, kwargs)

    with (
        _replace_loop_method(loop, "create_task", create_task) as installed,
        _track_request_executors(loop),
        _track_request_io_watchers(loop),
        _track_request_signal_handlers(loop),
        _track_request_loop_iterations(loop),
    ):
        with _track_request_callbacks(loop):
            try:
                if installed:
                    yield
                else:
                    # Keep the previous factory-based behavior for read-only methods.
                    # Only a writable creation boundary follows factory changes.
                    with _track_request_tasks_by_factory(loop):
                        yield
            finally:
                # Keep unfinished generators alive for shutdown, but release those
                # the provider already exhausted or explicitly closed during a call.
                for generator in list(_request_asyncgens):
                    if generator.ag_frame is None:
                        del _request_asyncgens[generator]


@contextlib.contextmanager
def _track_request_io_watchers(loop):
    """Remember selector handles without wrapping their callbacks or arguments."""
    selector = getattr(loop, "_selector", None)
    if not callable(getattr(selector, "get_key", None)):
        yield
        return

    transports = getattr(loop, "_transports", None)
    if isinstance(transports, weakref.WeakValueDictionary):
        # Existing transports belong to the provider unless an earlier request
        # already registered their native I/O. Keep that origin across calls.
        for transport in list(transports.values()):
            if isinstance(transport, asyncio.BaseTransport):
                _transport_request_owners.setdefault(transport, False)

    unix_events = getattr(asyncio, "unix_events", None)
    pipe_types = tuple(
        candidate
        for name in ("_UnixReadPipeTransport", "_UnixWritePipeTransport")
        if isinstance(candidate := getattr(unix_events, name, None), type)
    )
    native_unix_loop = getattr(unix_events, "_UnixSelectorEventLoop", None)

    def native_pipe(transport):
        return (
            type(transport) in pipe_types and getattr(transport, "_loop", None) is loop
        )

    def registered_transport(fd, callback, direction):
        transport = getattr(callback, "__self__", None)
        registered_socket = (
            isinstance(fd, int)
            and isinstance(transports, weakref.WeakValueDictionary)
            and transports.get(fd) is transport
        )
        registered_pipe = (
            isinstance(fd, int)
            and native_pipe(transport)
            and getattr(transport, "_fileno", None) == fd
        )
        if (
            isinstance(fd, int)
            and isinstance(transport, asyncio.BaseTransport)
            and (registered_socket or registered_pipe)
            and inspect.ismethod(callback)
        ):
            names = (
                ("_read_ready",)
                if direction == 0
                else ("_write_ready", "_sendto_ready")
            )
            for name in names:
                native_callback = getattr(transport, name, None)
                if (
                    inspect.ismethod(native_callback)
                    and native_callback.__self__ is transport
                    and native_callback.__func__ is callback.__func__
                ):
                    return transport
        return None

    def observe(add, direction):
        def register(fd, callback, *args):
            # Signal registration has no private creation hook. Observe its actual
            # slots before adding an I/O handle to retain their cleanup order.
            _remember_request_signal_handles(loop)
            requested = _request_scope.get() or _remember_creating_request_task(loop)
            transport = registered_transport(fd, callback, direction)
            if transport is not None:
                # Backpressure may re-register provider I/O inside a request.
                # The replacement Handle keeps the transport's ownership.
                requested = _transport_request_owners.setdefault(
                    transport, False if native_pipe(transport) else requested
                )
            token = (
                _request_scope.set(requested)
                if requested != _request_scope.get()
                else None
            )
            try:
                # Native watchers copy the execution Context. Retain the proven
                # ownership in that copy without replacing callbacks or arguments.
                requested = _request_scope.get()
                handle = add(fd, callback, *args)
            finally:
                if token is not None:
                    _request_scope.reset(token)
            if not isinstance(handle, asyncio.Handle):
                return handle
            get_context = getattr(asyncio.Handle, "get_context", None)
            if get_context is not None:
                requested = get_context(handle).get(_request_scope, False)
            if requested:
                try:
                    key = selector.get_key(fd)
                    current = key.data
                except Exception:
                    # Custom loops retain their original registration behavior.
                    return handle
                if isinstance(current, tuple) and len(current) == 2:
                    if current[direction] is handle:
                        with _request_callbacks_lock:
                            _request_event_handles[handle] = (loop, key.fd, direction)
            return handle

        return register

    def observe_pipe_factory(make):
        def create(*args, **kwargs):
            requested = _request_scope.get() or _remember_creating_request_task(loop)
            transport = make(*args, **kwargs)
            if native_pipe(transport):
                _transport_request_owners.setdefault(transport, requested)
            return transport

        return create

    with contextlib.ExitStack() as tracking:
        for name in ("_make_read_pipe_transport", "_make_write_pipe_transport"):
            previous = getattr(loop, name, None)
            native = getattr(native_unix_loop, name, None)
            if (
                inspect.ismethod(previous)
                and previous.__self__ is loop
                and previous.__func__ is native
            ):
                tracking.enter_context(
                    _replace_loop_method(loop, name, observe_pipe_factory(previous))
                )
        for direction, name in enumerate(("_add_reader", "_add_writer")):
            previous = getattr(loop, name, None)
            if callable(previous):
                tracking.enter_context(
                    _replace_loop_method(loop, name, observe(previous, direction))
                )
        yield


def _handle_context(handle):
    if not isinstance(handle, asyncio.Handle):
        return None
    get_context = getattr(asyncio.Handle, "get_context", None)
    return (
        get_context(handle)
        if get_context is not None
        else getattr(handle, "_context", None)
    )


def _is_request_signal_handle(handle):
    context = _handle_context(handle)
    return isinstance(context, contextvars.Context) and context.get(
        _request_scope, False
    )


def _remember_request_signal_handles(loop):
    handlers = getattr(loop, "_signal_handlers", None)
    if isinstance(handlers, dict):
        for sig, handle in list(handlers.items()):
            if _is_request_signal_handle(handle):
                with _request_callbacks_lock:
                    _request_event_handles[handle] = (loop, sig, None)


@contextlib.contextmanager
def _track_request_signal_handlers(loop):
    """Keep identities of signal handles queued before their slot is replaced."""
    previous = getattr(loop, "_add_callback_signalsafe", None)
    if not isinstance(getattr(loop, "_signal_handlers", None), dict) or not callable(
        previous
    ):
        yield
        return

    def add_callback(handle):
        _remember_request_signal_handles(loop)
        if _is_request_signal_handle(handle):
            with _request_callbacks_lock:
                _request_event_handles.setdefault(handle, (loop, None, None))
        return previous(handle)

    add_signal_handler = getattr(loop, "add_signal_handler", None)

    def register(*args, **kwargs):
        requested = _request_scope.get() or _remember_creating_request_task(loop)
        token = (
            _request_scope.set(True) if requested and not _request_scope.get() else None
        )
        try:
            return add_signal_handler(*args, **kwargs)
        finally:
            if token is not None:
                _request_scope.reset(token)

    with contextlib.ExitStack() as tracking:
        tracking.enter_context(
            _replace_loop_method(loop, "_add_callback_signalsafe", add_callback)
        )
        if callable(add_signal_handler):
            tracking.enter_context(
                _replace_loop_method(loop, "add_signal_handler", register)
            )
        yield


def _remove_request_signal_handler(loop, sig, handle):
    """Keep OS signal changes on the main thread and disposal on the loop thread."""

    def remove():
        handlers = getattr(loop, "_signal_handlers", None)
        if isinstance(handlers, dict) and handlers.get(sig) is handle:
            return loop.remove_signal_handler(sig)
        return False

    if threading.current_thread() is threading.main_thread():
        return remove()
    completion = concurrent.futures.Future()
    context = contextvars.copy_context()
    with _main_thread_signal_lock:
        queued = _main_thread_signal_bridge_active
        if queued:
            _main_thread_signal_removals.put((completion, context, remove))
    if not queued:
        return remove()
    return completion.result()


def _service_main_thread_signal_removals():
    while True:
        try:
            completion, context, remove = _main_thread_signal_removals.get_nowait()
        except queue.Empty:
            return
        if not completion.set_running_or_notify_cancel():
            continue
        try:
            result = context.run(remove)
        except BaseException as error:
            completion.set_exception(error)
        else:
            completion.set_result(result)


def _cancel_request_event_handles(loop, pending):
    """Retire one still-owned registration before draining new cleanup."""
    while True:
        if not pending:
            # Native signal handles copy their creation Context. This also covers
            # cached aliases without changing public registration behavior.
            _remember_request_signal_handles(loop)
            with _request_callbacks_lock:
                # Keep a weak FIFO across drain turns instead of resnapshotting
                # every remaining registration after each individual removal.
                pending.extend(
                    weakref.ref(handle)
                    for handle, (owner, _fd, _direction) in _snapshot_request_registry(
                        _request_event_handles, items=True
                    )
                    if owner is loop
                )
            if not pending:
                return False
        handle = pending.popleft()()
        if handle is None:
            continue
        with _request_callbacks_lock:
            registration = _request_event_handles.get(handle)
            if registration is None or registration[0] is not loop:
                continue
            _, fd, direction = _request_event_handles.pop(handle)
        if direction is None:
            handlers = getattr(loop, "_signal_handlers", None)
            if isinstance(handlers, dict) and handlers.get(fd) is handle:
                _remove_request_signal_handler(loop, fd, handle)
            # Native removal does not cancel a queued Handle or release its
            # arguments. Old queued identities remain ours after replacement.
            handle.cancel()
            return True
        selector = getattr(loop, "_selector", None)
        try:
            current = selector.get_key(fd).data
        except Exception:
            continue
        if (
            not isinstance(current, tuple)
            or len(current) != 2
            or current[direction] is not handle
        ):
            continue
        remove = getattr(loop, ("_remove_reader", "_remove_writer")[direction], None)
        if callable(remove):
            remove(fd)
            # Releasing callback arguments may create tasks that need another
            # watcher. Drain them before removing another registration.
            return True


@contextlib.contextmanager
def _observe_executor_submission(loop):
    """Observe a synchronous executor bridge without changing its returned Future."""
    global _executor_bridge_state

    records = {}
    observer = (object(), threading.get_ident(), loop, records)
    with _executor_bridge_lock:
        state = _executor_bridge_state
        if state is None:
            previous = asyncio.futures.wrap_future
            observers = []

            def wrap_future(*args, **kwargs):
                wrapped = previous(*args, **kwargs)
                source = args[0] if args else kwargs.get("future")
                if isinstance(source, concurrent.futures.Future) and isinstance(
                    wrapped, asyncio.Future
                ):
                    owner = asyncio.Future.get_loop(wrapped)
                    thread = threading.get_ident()
                    with _executor_bridge_lock:
                        for _, observed_thread, observed_loop, observed in observers:
                            if thread == observed_thread and owner is observed_loop:
                                observed[id(wrapped)] = (wrapped, source)
                return wrapped

            state = (previous, wrap_future, observers)
            _executor_bridge_state = state
            asyncio.futures.wrap_future = wrap_future
        state[2].append(observer)

    try:
        yield records
    finally:
        with _executor_bridge_lock:
            state[2].remove(observer)
            if not state[2]:
                # Concurrent invocations share one installation. The last exit
                # restores it, unless the provider replaced the bridge itself.
                if asyncio.futures.wrap_future is state[1]:
                    asyncio.futures.wrap_future = state[0]
                if _executor_bridge_state is state:
                    _executor_bridge_state = None


@contextlib.contextmanager
def _track_request_executors(loop):
    """Remember executor futures without changing executor or callable semantics."""
    previous_run_in_executor = loop.run_in_executor

    def run_in_executor(executor, func, *args):
        requested = (
            _request_scope.get()
            or asyncio.current_task(loop=loop) in _request_tasks
            or _remember_creating_request_task(loop)
        )
        if not requested:
            return previous_run_in_executor(executor, func, *args)

        with _observe_executor_submission(loop) as submissions:
            future = previous_run_in_executor(executor, func, *args)
        if isinstance(future, asyncio.Future):
            submission = submissions.get(id(future))
            source = submission[1] if submission and submission[0] is future else None
            # Cancelling the public asyncio Future does not finish a running
            # executor job. A private wrapper keeps observing that same job.
            completion = (
                _wrap_executor_future(source, loop=loop)
                if source is not None
                else future
            )
            _request_executor_futures[future] = completion

            def discard(completed):
                if not completed.cancelled() or completion.done():
                    _request_executor_futures.pop(completed, None)

            future.add_done_callback(discard)
            if completion is not future:

                def completed(job):
                    if future.cancelled():
                        _request_executor_futures.pop(future, None)
                    # The public Future owns delivery of the result or exception.
                    # The private completion waiter must not emit a second warning.
                    if not job.cancelled():
                        job.exception()

                # Internal exception retrieval must survive cancellation of
                # ordinary request callbacks, including already-queued ones.
                completion.add_done_callback(completed, context=contextvars.Context())
        return future

    with _replace_loop_method(loop, "run_in_executor", run_in_executor):
        yield


@contextlib.contextmanager
def _track_request_tasks_by_factory(loop):
    """Retain task tracking for loops with a read-only create_task method."""
    previous_factory = loop.get_task_factory()

    def create_task(task_loop, coroutine, **kwargs):
        def create(coroutine, **kwargs):
            if previous_factory is None:
                return asyncio.Task(coroutine, loop=task_loop, **kwargs)
            return previous_factory(task_loop, coroutine, **kwargs)

        return _create_request_task(task_loop, create, coroutine, kwargs)

    loop.set_task_factory(create_task)
    try:
        yield
    finally:
        # A provider may install another factory during its call. Keep that change.
        if loop.get_task_factory() is create_task:
            loop.set_task_factory(previous_factory)


async def _cancel_pending_tasks(worker_owned):
    """Drain request work, or all tasks when the worker owns the entire loop."""
    loop = asyncio.get_running_loop()
    current = asyncio.current_task()
    while True:
        candidates = asyncio.all_tasks() if worker_owned else _request_tasks.copy()
        pending = {
            task
            for task in candidates
            if task is not current
            and task.get_loop() is loop
            and not task.done()
            and (worker_owned or task not in _request_finalizer_tasks)
        }
        if not pending:
            return
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in pending:
            error = None if task.cancelled() else task.exception()
            if error is not None:
                loop.call_exception_handler(
                    {
                        "message": "Unhandled exception during task shutdown",
                        "exception": error,
                        "task": task,
                    }
                )
        # Cancellation finalizers can create another request task. The tracker
        # remains installed during shutdown, so the next pass drains it as well.


async def _shutdown_async_work():
    """Finish worker-owned asynchronous work before closing its event loop."""
    await _cancel_pending_tasks(worker_owned=True)
    loop = asyncio.get_running_loop()
    await loop.shutdown_asyncgens()
    shutdown_executor = getattr(loop, "shutdown_default_executor", None)
    if shutdown_executor is not None:
        await shutdown_executor()


async def _shutdown_request_work():
    """Drain only request work on a provider-owned loop."""
    loop = asyncio.get_running_loop()
    # This worker-created root is request cleanup even though it was scheduled
    # outside a provider call. Its generator closures must retain that provenance.
    current = asyncio.current_task()
    _provider_tasks.discard(current)
    _remember_request_task(current)
    token = _request_scope.set(True)
    pending_event_handles = deque()
    try:
        while True:
            # A generator's finally block may await a request task's cancellation
            # cleanup. Cancel those tasks before waiting for submitted aclose work.
            await _cancel_pending_tasks(worker_owned=False)
            generators = [
                generator
                for generator, owner in list(_request_asyncgens.items())
                if owner is loop
            ]
            for generator in generators:
                del _request_asyncgens[generator]
            # Retained and GC-submitted closures can depend on each other. Start
            # all retained closures before waiting for either group to complete.
            closing = (
                asyncio.gather(
                    *(generator.aclose() for generator in generators),
                    return_exceptions=True,
                )
                if generators
                else None
            )
            finalizers_drained = await _drain_request_futures(
                _request_finalizer_tasks,
                "Error finalizing a request asynchronous generator",
            )
            if not generators:
                if finalizers_drained:
                    continue
                if any(
                    task.get_loop() is loop and not task.done()
                    for task in _request_finalizer_tasks.copy()
                ):
                    continue
                # Cancellation can precede cleanup while its done callbacks are
                # still queued. Select the live completion without relying on them.
                if await _drain_request_futures(
                    {
                        completion if future.cancelled() else future
                        for future, completion in _request_executor_futures.copy().items()
                    },
                    "Error in a request executor job",
                    report_unretrieved_only=True,
                ):
                    continue
                # Task and generator finalizers may await callbacks registered
                # during the request. Discard leftovers only after both have drained.
                if _cancel_request_callbacks(loop):
                    # Released callback arguments can create cleanup that relies
                    # on an existing I/O watcher. Drain that work first.
                    await asyncio.sleep(0)
                    continue
                if not _cancel_request_event_handles(loop, pending_event_handles):
                    return
                # Cancelling a handle can release arguments whose finalizers create
                # more request work. Drain that work before reaching the fixed point.
                await asyncio.sleep(0)
                continue
            # Finish these tasks before another cancellation pass. Their finalizers
            # have the same protection from cancellation as the submitted group.
            results = await closing
            for generator, result in zip(generators, results):
                if isinstance(result, Exception):
                    loop.call_exception_handler(
                        {
                            "message": "Error closing a request asynchronous generator",
                            "exception": result,
                            "asyncgen": generator,
                        }
                    )
            # Generator finalizers may create further request tasks or generators.
    finally:
        _request_scope.reset(token)


async def _drain_request_futures(futures, message, *, report_unretrieved_only=False):
    """Let submitted cleanup or executor work finish while its loop is running."""
    loop = asyncio.get_running_loop()
    pending = [
        future
        for future in futures.copy()
        if future.get_loop() is loop and not future.done()
    ]
    if not pending:
        return False
    if report_unretrieved_only:
        # Let provider callbacks retrieve their own failures before inspecting
        # asyncio's traceback flag. Unlike gather(), wait() does not consume them.
        await asyncio.wait(pending)
    else:
        await asyncio.gather(*pending, return_exceptions=True)
    for future in pending:
        if report_unretrieved_only and not getattr(future, "_log_traceback", True):
            continue
        error = None if future.cancelled() else future.exception()
        if error is not None:
            loop.call_exception_handler(
                {"message": message, "exception": error, "future": future}
            )
    return True


def _cancel_request_callbacks(loop):
    """Discard queued request callbacks without touching provider handles."""
    with _request_callbacks_lock:
        pending = [
            handle
            for handle, owner in _snapshot_request_registry(
                _request_callbacks, items=True
            )
            if owner is loop
        ]
    handles = []
    for handle in pending:
        context = _handle_context(handle)
        if (
            not handle.cancelled()
            and isinstance(context, contextvars.Context)
            and context.get(_request_finalizer_submit, False)
        ):
            # A GC finalizer can re-enter while this snapshot is allocated.
            # Let its submission create the aclose Task before the next drain.
            continue
        with _request_callbacks_lock:
            if _request_callbacks.get(handle) is not loop:
                continue
            _request_callbacks.pop(handle, None)
            handles.append(handle)
    # Cancelling releases callback arguments, whose finalizers can schedule work.
    # Never run those provider finalizers while holding the registry lock.
    for handle in handles:
        handle.cancel()
    return bool(pending)


def _json_default(value):
    """Let json.dump write NumPy scalars and arrays (np.bool_, np.float32, np.int64,
    ndarray), which providers and graders often return, as plain JSON values."""
    to_list = getattr(value, "tolist", None)
    if callable(to_list):
        return to_list()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _truncate_body(text, max_length=4096):
    """Truncate text to max_length, adding indicator if truncated."""
    if not isinstance(text, str):
        text = str(text)
    if len(text) <= max_length:
        return text
    return text[: max_length - 13] + "... [truncated]"


def _traced_call(method_callable, args, function_name):
    """
    Call method with OpenTelemetry tracing if enabled.

    Extracts traceparent from context (3rd arg) and creates a child span
    that links to the parent trace from Promptfoo.
    """
    global _tracer, _tracing_enabled

    # Fast path: if tracing not enabled, just call the method
    if not _tracing_enabled or _tracer is None:
        return call_method(method_callable, args)

    # Extract traceparent from context (3rd argument for call_api)
    traceparent = None
    context_arg = None
    if len(args) >= 3:
        context_arg = args[2]
        if isinstance(context_arg, dict):
            traceparent = context_arg.get("traceparent")

    # If no traceparent, fall back to untraced call
    if not traceparent:
        return call_method(method_callable, args)

    try:
        from opentelemetry.propagate import extract
        from opentelemetry.trace import SpanKind, Status, StatusCode

        # Extract parent context from W3C traceparent header
        parent_ctx = extract({"traceparent": traceparent})

        # A custom Python function may orchestrate work without calling a model.
        span_name = f"python {function_name}"

        with _tracer.start_as_current_span(
            span_name, context=parent_ctx, kind=SpanKind.CLIENT
        ) as span:
            span.set_attribute("promptfoo.provider.type", "python")
            span.set_attribute("promptfoo.provider.function", function_name)

            # Set request attributes from prompt (1st arg)
            if len(args) >= 1:
                prompt = args[0]
                if isinstance(prompt, str):
                    span.set_attribute("promptfoo.request.body", _truncate_body(prompt))

            # Set model from config if available (2nd arg)
            if len(args) >= 2:
                options = args[1]
                if isinstance(options, dict):
                    config = options.get("config", {})
                    if config.get("model"):
                        span.set_attribute("promptfoo.provider.model", config["model"])
                    # Also check for provider id
                    if options.get("id"):
                        span.set_attribute("promptfoo.provider.id", options["id"])

            # Set evaluation metadata from context
            if context_arg:
                if context_arg.get("evaluationId"):
                    span.set_attribute("promptfoo.eval.id", context_arg["evaluationId"])
                if context_arg.get("testCaseId"):
                    span.set_attribute("promptfoo.test.id", context_arg["testCaseId"])

            try:
                # Execute the user's function
                result = call_method(method_callable, args)

                # Set response attributes
                if isinstance(result, dict):
                    # Response body
                    if "output" in result:
                        output = result["output"]
                        if isinstance(output, str):
                            span.set_attribute(
                                "promptfoo.response.body", _truncate_body(output)
                            )
                        elif output is not None:
                            span.set_attribute(
                                "promptfoo.response.body",
                                _truncate_body(
                                    json.dumps(output, default=_json_default)
                                ),
                            )

                    # Token usage following GenAI conventions
                    if "tokenUsage" in result and isinstance(
                        result["tokenUsage"], dict
                    ):
                        usage = result["tokenUsage"]
                        if "total" in usage:
                            span.set_attribute(
                                "promptfoo.usage.total_tokens", usage["total"]
                            )
                        if "prompt" in usage:
                            span.set_attribute(
                                "gen_ai.usage.input_tokens", usage["prompt"]
                            )
                        if "completion" in usage:
                            span.set_attribute(
                                "gen_ai.usage.output_tokens", usage["completion"]
                            )

                    # Cache hit
                    if "cached" in result:
                        span.set_attribute(
                            "promptfoo.cache_hit", bool(result["cached"])
                        )

                    # Handle error in result
                    if result.get("error"):
                        span.set_status(Status(StatusCode.ERROR, str(result["error"])))
                    else:
                        span.set_status(Status(StatusCode.OK))
                else:
                    span.set_status(Status(StatusCode.OK))

                return result

            except Exception as e:
                # Record exception and set error status
                span.record_exception(e)
                span.set_status(Status(StatusCode.ERROR, str(e)))
                raise

    except Exception as tracing_error:
        # If tracing itself fails, log and fall back to untraced call
        print(
            f"[PythonProvider] Tracing error (continuing without trace): {tracing_error}",
            file=sys.stderr,
            flush=True,
        )
        return call_method(method_callable, args)


async def _shutdown_running_request_work():
    """Track and drain request cleanup on the provider loop's running thread."""
    with _track_request_tasks(asyncio.get_running_loop()):
        await _shutdown_request_work()


def _submit_running_request_loop(loop):
    """Start request cleanup without taking over a provider's running loop."""
    cleanup = _shutdown_running_request_work()
    try:
        completion = asyncio.run_coroutine_threadsafe(cleanup, loop)
    except BaseException:
        cleanup.close()
        raise
    return completion


def _wait_running_request_loop(loop, completion):
    """Wait after cleanup has been started on every running borrowed loop."""
    while True:
        _service_main_thread_signal_removals()
        try:
            completion.result(timeout=0.1)
            return
        except concurrent.futures.TimeoutError:
            if completion.done():
                raise
            if not loop.is_running():
                completion.cancel()
                raise RuntimeError(
                    "Provider event loop stopped before request cleanup completed"
                )


def _run_main_thread_cleanup(loop, cleanup, running_cleanups):
    """Drain this loop while detecting failed or stopped background cleanup."""
    if not running_cleanups:
        return loop.run_until_complete(cleanup)
    future = asyncio.ensure_future(cleanup, loop=loop)
    failure = None
    poll_handle = None

    def poll():
        nonlocal failure, poll_handle
        try:
            _service_main_thread_signal_removals()
            for running_loop, completion in running_cleanups:
                if completion.done():
                    completion.result()
                elif not running_loop.is_running():
                    completion.cancel()
                    raise RuntimeError(
                        "Provider event loop stopped before request cleanup completed"
                    )
        except BaseException as error:
            failure = error
            future.cancel()
            return
        if not future.done():
            poll_handle = loop.call_later(0.05, poll, context=contextvars.Context())

    poll()
    try:
        try:
            result = loop.run_until_complete(future)
        except asyncio.CancelledError:
            if failure is not None:
                raise failure
            raise
        if failure is not None:
            raise failure
        return result
    finally:
        if poll_handle is not None:
            poll_handle.cancel()
        _service_main_thread_signal_removals()


def main():
    global _worker_mode, _worker_loop, _owns_worker_loop, _provider_loop
    global _main_thread_signal_bridge_active
    if len(sys.argv) < 3:
        print(
            "Usage: persistent_wrapper.py <script_path> <function_name>",
            file=sys.stderr,
        )
        sys.exit(1)

    script_path = sys.argv[1]
    function_name = sys.argv[2]

    # Load user module once
    try:
        user_module = load_user_module(script_path)
        # Note: We don't validate the default function exists at initialization.
        # With the persistent worker protocol supporting dynamic function calls per request,
        # users may only define specific functions (e.g., call_embedding_api for embeddings-only).
        # Functions are validated when actually called in handle_call(), providing clear
        # error messages with available functions and suggestions.
    except Exception as e:
        print(f"ERROR: Failed to load module: {e}", file=sys.stderr, flush=True)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        sys.exit(1)

    _worker_mode = True
    try:
        # Remember import-time state without creating or replacing a loop.
        # A synchronous provider may rely on the policy's original lazy lookup.
        _remember_provider_loop()

        # Signal ready. Leading newline: the user module may have left stdout
        # mid-line during import (same rationale as the \nDONE| signals below).
        print("\nREADY", flush=True)
        _read_commands(user_module, function_name)
    finally:
        loop = _worker_loop
        owns_loop = _owns_worker_loop
        cleanup_registration = None
        try:
            with _main_thread_signal_lock:
                _main_thread_signal_bridge_active = (
                    threading.current_thread() is threading.main_thread()
                )
            _remember_provider_loop()
            cleanup_loops = [(loop, owns_loop), *_retired_worker_loops]
            running_cleanups = []
            for cleanup_loop, _cleanup_owned in cleanup_loops:
                if (
                    cleanup_loop is not None
                    and not cleanup_loop.is_closed()
                    and cleanup_loop.is_running()
                ):
                    running_cleanups.append(
                        (cleanup_loop, _submit_running_request_loop(cleanup_loop))
                    )
            for cleanup_loop, cleanup_owned in cleanup_loops:
                if cleanup_loop is None or cleanup_loop.is_closed():
                    continue
                if any(running is cleanup_loop for running, _ in running_cleanups):
                    continue
                _remember_provider_loop(temporary_loop=cleanup_registration)
                asyncio.set_event_loop(cleanup_loop)
                cleanup_registration = cleanup_loop
                try:
                    with _track_request_tasks(cleanup_loop):
                        cleanup = (
                            _shutdown_async_work()
                            if cleanup_owned
                            else _shutdown_request_work()
                        )
                        _run_main_thread_cleanup(
                            cleanup_loop, cleanup, running_cleanups
                        )
                finally:
                    if (
                        cleanup_owned
                        and not cleanup_loop.is_closed()
                        and not cleanup_loop.is_running()
                    ):
                        cleanup_loop.close()
            for cleanup_loop, completion in running_cleanups:
                _wait_running_request_loop(cleanup_loop, completion)
        finally:
            with _main_thread_signal_lock:
                _main_thread_signal_bridge_active = False
            _service_main_thread_signal_removals()
            try:
                _remember_provider_loop(temporary_loop=cleanup_registration)
            finally:
                # Request work is drained independently of loop ownership. Provider
                # exit hooks still retain their loop, other tasks and generators.
                provider_loop = _provider_loop
                with contextlib.ExitStack() as restore_observers:
                    while _request_loop_observers:
                        restore_observers.callback(
                            _request_loop_observers.popitem()[1][2].close
                        )
                _worker_mode = False
                _worker_loop = None
                _owns_worker_loop = False
                _retired_worker_loops.clear()
                _provider_loop = None
                _request_tasks.clear()
                _provider_tasks.clear()
                _request_finalizer_tasks.clear()
                _request_executor_futures.clear()
                _request_asyncgens.clear()
                with _request_callbacks_lock:
                    _request_callbacks.clear()
                    _request_event_handles.clear()
                    _transport_request_owners.clear()
                if provider_loop is not None and not provider_loop.is_closed():
                    if _current_loop() is not provider_loop:
                        asyncio.set_event_loop(provider_loop)
                elif loop is not None:
                    # No async worker means the provider's policy was never ours
                    # to reset, including the legacy getter's lazy-create state.
                    _clear_worker_loop_registration()


def _read_commands(user_module, function_name):
    """Read commands while the worker's event loop remains available."""
    while True:
        try:
            line = sys.stdin.readline()
            if not line:
                # stdin closed, exit gracefully
                break

            line = line.strip()

            if line.startswith("SHUTDOWN"):
                break
            elif line.startswith(("CALL_FILE|", "CALL|")):
                handle_call(line, user_module, function_name)
            else:
                print(f"ERROR: Unknown command: {line}", file=sys.stderr, flush=True)

        except KeyboardInterrupt:
            break
        except Exception as e:
            print(f"ERROR in main loop: {e}", file=sys.stderr, flush=True)
            print(traceback.format_exc(), file=sys.stderr, flush=True)


def _write_response(response_file, response):
    with open(response_file, "w", encoding="utf-8") as f:
        json.dump(response, f, ensure_ascii=False, default=_json_default)
        f.flush()
        os.fsync(f.fileno())


def _wait_for_legacy_response(response_file):
    # Legacy callers wait for a separately created response file to become readable.
    for attempt in range(3):
        try:
            with open(response_file, "r", encoding="utf-8") as f:
                f.read(1)
            return
        except OSError as error:
            if attempt == 2:
                print(
                    f"ERROR: Failed to verify response file after 3 attempts: {error}",
                    file=sys.stderr,
                    flush=True,
                )
                return
            time.sleep(0.1)


def handle_call(command_line, user_module, default_function_name):
    """Handle a CALL command."""
    response_file = None
    try:
        parts = command_line.split("|", 3)
        file_id = parts[-1]
        if parts[0] == "CALL_FILE" and len(parts) == 2:
            path_bytes = base64.b64decode(file_id, validate=True)
            # Node opens POSIX paths as bytes and Windows paths as Unicode.
            request_file = response_file = (
                path_bytes.decode("utf-8") if os.name == "nt" else path_bytes
            )
        elif parts[0] == "CALL" and len(parts) >= 3:
            request_file, response_file = parts[-2:]
        else:
            raise ValueError(f"Invalid CALL command format: {command_line}")

        with open(request_file, "r", encoding="utf-8") as f:
            request = json.load(f)
        if parts[0] == "CALL_FILE":
            function_name, args = request["functionName"], request["args"]
        else:
            function_name = parts[1] if len(parts) == 4 else default_function_name
            args = request
        method_callable = get_callable(user_module, function_name)

        # Execute user function (with automatic tracing if enabled)
        try:
            result = _traced_call(method_callable, args, function_name)
            response = {"type": "result", "data": result}
        except Exception as e:
            response = {
                "type": "error",
                "error": str(e),
                "traceback": traceback.format_exc(),
            }

        _write_response(response_file, response)
        if parts[0] == "CALL":
            _wait_for_legacy_response(response_file)

    except Exception as e:
        print(f"ERROR handling call: {e}", file=sys.stderr, flush=True)
        print(traceback.format_exc(), file=sys.stderr, flush=True)

        # Write error response if we have response_file
        # This ensures Node.js always has a file to read, preventing ENOENT errors
        # when errors occur before the normal response file write (e.g., invalid command,
        # non-existent function, file I/O errors)
        if response_file:
            try:
                error_response = {
                    "type": "error",
                    "error": str(e),
                    "traceback": traceback.format_exc(),
                }
                _write_response(response_file, error_response)
            except Exception as write_error:
                print(
                    f"ERROR: Failed to write error response: {write_error}",
                    file=sys.stderr,
                    flush=True,
                )

    if response_file:
        print(f"\nDONE|{file_id}", flush=True)


if __name__ == "__main__":
    main()

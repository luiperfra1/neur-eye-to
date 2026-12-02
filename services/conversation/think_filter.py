"""Streaming filter that removes whole <think>…</think> blocks, even with split tags."""

OPEN = "<think>"
CLOSE = "</think>"


def _partial_suffix(buffer: str, tag: str) -> int:
    for size in range(min(len(tag) - 1, len(buffer)), 0, -1):
        if buffer.endswith(tag[:size]):
            return size
    return 0


class ThinkFilter:
    def __init__(self) -> None:
        self._buffer = ""
        self._inside = False

    def feed(self, chunk: str) -> str:
        self._buffer += chunk
        out: list[str] = []
        while True:
            tag = CLOSE if self._inside else OPEN
            index = self._buffer.find(tag)
            if index >= 0:
                if not self._inside:
                    out.append(self._buffer[:index])
                self._buffer = self._buffer[index + len(tag) :]
                self._inside = not self._inside
                continue
            keep = _partial_suffix(self._buffer, tag)
            cut = len(self._buffer) - keep
            if not self._inside:
                out.append(self._buffer[:cut])
            self._buffer = self._buffer[cut:]
            return "".join(out)

    def flush(self) -> str:
        """End of response. An unclosed block stays suppressed; a dangling partial tag is text."""
        rest = "" if self._inside else self._buffer
        self.reset()
        return rest

    def reset(self) -> None:
        self._buffer = ""
        self._inside = False

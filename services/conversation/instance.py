"""Identity of this Python process. Sessions live in memory, so continuity is only valid inside one instance."""

from __future__ import annotations

import uuid

# Generated once per process start; Node pins it when it creates the session and checks it afterwards.
INSTANCE_ID = uuid.uuid4().hex
INSTANCE_HEADER = "x-service-instance"

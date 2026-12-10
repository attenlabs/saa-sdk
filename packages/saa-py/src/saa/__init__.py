"""Python SDK for the Attention Labs SAA inference server."""

from __future__ import annotations

from .capture import CameraConfig, MicConfig
from .client import AttentionClient
from .events import (
    AttentionErrorEvent,
    ConfigEvent,
    ConversationState,
    DisconnectedEvent,
    InterjectionEvent,
    InterruptEvent,
    InterruptsOffEvent,
    PredictionEvent,
    ReconnectedEvent,
    ReconnectingEvent,
    StartedEvent,
    StateEvent,
    StatsEvent,
    TurnFrame,
    TurnReadyEvent,
    UtteranceConfigEvent,
    UtteranceEndedEvent,
    VadEvent,
)

__all__ = [
    "AttentionClient",
    "CameraConfig",
    "MicConfig",
    "PredictionEvent",
    "VadEvent",
    "StateEvent",
    "TurnFrame",
    "TurnReadyEvent",
    "ConfigEvent",
    "StatsEvent",
    "InterruptEvent",
    "InterruptsOffEvent",
    "StartedEvent",
    "InterjectionEvent",
    "UtteranceEndedEvent",
    "UtteranceConfigEvent",
    "AttentionErrorEvent",
    "DisconnectedEvent",
    "ReconnectingEvent",
    "ReconnectedEvent",
    "ConversationState",
]

__version__ = "0.10.0"

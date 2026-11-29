# ADR 0001: Own service, not a Scrypted plugin

Status: accepted (2026-11-29). Date: 2026-11-29.

## Context

The hotel has Scrypted on its LAN. Scrypted shows the cameras and rebroadcasts the streams. Tomasz asked: do we make a Scrypted plugin, or our own application?

Facts:

- The Scrypted Amcrest plugin (also used for Dahua) reads `eventManager.cgi`. It maps only motion events (`MotionStart`, `SmartMotionHuman`, `SmartMotionVehicle`, `CrossLineDetection`, `CrossRegionDetection`) to `ObjectDetector` events. It has no box and no history. It does not handle `StayDetection`, `WanderDetection` or `QueueStayDetection`.
- Thus a plugin must open its own connection to the camera. This is the same work as an own service.
- The Scrypted container on the hotel host is small (2 GB RAM).
- A plugin is hard to test in CI. It needs the Scrypted SDK runtime.

## Decision

We write our own service. It connects directly to the Dahua camera or NVR. It does not change Scrypted.

## Consequences

- Plus: the service is a normal Node program. CI tests it with fakes.
- Plus: it runs in its own container. A crash does not touch Scrypted.
- Minus: one more container to deploy and watch.
- Later: a Scrypted event source can be added through the `EventSource` interface (PRD L5).

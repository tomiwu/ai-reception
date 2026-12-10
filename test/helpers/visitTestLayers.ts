import { Layer } from "effect";
import { VisitNotifyGateLive } from "../../src/app/VisitNotifyGate.ts";
import { VisitStateStoreMemory } from "../../src/app/VisitStateStore.ts";

const visitStateStoreLayer = VisitStateStoreMemory;

export const visitGateTestLayer = VisitNotifyGateLive.pipe(Layer.provide(visitStateStoreLayer));

export const visitPersistenceTestLayers = Layer.mergeAll(visitStateStoreLayer, visitGateTestLayer);

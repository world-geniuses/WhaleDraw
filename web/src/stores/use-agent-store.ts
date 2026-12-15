import { create } from "zustand";
import i18n from "@/i18n";

import type { CanvasAgentOp, CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";

export type AgentPendingToolCall = { requestId: string; name: string; projectId?: string; input?: { ops?: CanvasAgentOp[]; path?: string } & Record<string, unknown> };
export type AgentCanvasContext = { snapshot: CanvasAgentSnapshot; applyOps: (ops?: CanvasAgentOp[]) => CanvasAgentSnapshot; undoOps: () => CanvasAgentSnapshot | null; canUndo: boolean };

type AgentStoreState = {
    canvasContext: AgentCanvasContext | null;
    connected: boolean;
    enabled: boolean;
    activity: string;
    connectError: string;
    canvasAccessError: { projectId: string; message: string; code?: string } | null;
};

type AgentStore = AgentStoreState & {
    setAgentState: (patch: Partial<AgentStoreState>) => void;
    setCanvasContext: (context: AgentCanvasContext | null) => void;
};

export const useAgentStore = create<AgentStore>((set) => ({
    canvasContext: null,
    connected: false,
    enabled: false,
    activity: i18n.t("agent.state.ready"),
    connectError: "",
    canvasAccessError: null,
    setAgentState: (patch) => set(patch),
    setCanvasContext: (canvasContext) => set({ canvasContext }),
}));

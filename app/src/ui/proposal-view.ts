// Whether the Compare view shows an AI agent's waiting proposal instead of an earlier version.

import { create } from "zustand";

export const useProposalView = create<{ on: boolean }>(() => ({ on: false }));

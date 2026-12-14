// Whether the Compare view shows an AI agent's waiting proposal instead of an earlier version,
// and which one: `id` names a relay agent's proposal (collab/review-session.ts), null the one
// from agents on this computer or the project folder.

import { create } from "zustand";

export const useProposalView = create<{ on: boolean; id: string | null }>(() => ({ on: false, id: null }));

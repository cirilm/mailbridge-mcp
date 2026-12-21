import type { Account, AdapterCredentials } from "./types.js";

export interface Folder {
  id: string;
  name: string;
  kind: "folder" | "label";
  role?: "inbox" | "archive" | "sent" | "drafts";
  writable: boolean;
}

export type Change =
  | { tool: "move_message"; messageId: string; folderId: string }
  | { tool: "archive_message"; messageId: string }
  | { tool: "modify_labels"; messageId: string; add: string[]; remove: string[] };

// Success requires the destination-bound ID. IMAP must prove a native UID MOVE
// with MOVE + UIDPLUS and exact COPYUID mapping. Never COPY/EXPUNGE or retry.
export type ChangeResult =
  | { outcome: "ok"; messageId: string }
  | { outcome: "unknown" | "rejected" };

export interface OrganizationAdapter {
  listFolders(account: Account, creds: AdapterCredentials, signal?: AbortSignal): Promise<Folder[]>;
  organize(account: Account, creds: AdapterCredentials, change: Change, signal?: AbortSignal): Promise<ChangeResult>;
}

// B must verify source UID and selected destination before encoding the rebound ID.
// The native command must issue one UID MOVE and have no emulation path.
export interface CopyUid {
  sourceUid: number;
  destinationUid: number;
  destinationUidValidity: bigint;
}
export interface NativeMove {
  capabilities: ReadonlyMap<string, unknown> | ReadonlySet<string>;
  uidMove(uid: number, destination: string, signal?: AbortSignal): Promise<CopyUid | undefined>;
}

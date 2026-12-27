// The shape of the list Restore gives before it runs. The app's window reads this too, so it imports nothing.

export const RESTORE_GROUPS = {
  profile: "Profiles turned off",
  folder: "Folders and files put back",
  removed: "Settings and plugins removed",
  returned: "Settings entries put back",
  part: "Hooks and tool servers removed",
  permission: "Permissions taken back",
  kept: "Left as they are",
} as const;
export type RestoreGroup = keyof typeof RESTORE_GROUPS;

export interface RestoreChange {
  group: RestoreGroup;
  name: string;
  file?: string;
  // Why something is left as it is.
  reason?: string;
}

// sha256 names this exact list, so a Restore held to it can refuse to do anything else.
export interface RestorePlan {
  changes: RestoreChange[];
  sha256: string;
}

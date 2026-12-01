import { Schema } from "effect"

// An app that can open a machine (Ghostty, Terminal, T3 Code, or one from apps.json).
export const AppInfo = Schema.Struct({ id: Schema.String, label: Schema.String })
export type AppInfo = typeof AppInfo.Type

/** Work the glasses hand to the paired phone. The glasses keep the interrupted screen; the task carries what it is about. */
export type PhoneTaskKind = "pair" | "layout" | "tool" | "changes" | "workspace" | "new-workspace" | "preview" | "quota" | "access" | "automation" | "terminal" | "delivery" | "type";
export type PhoneTask = {
  /** Increases with each task, so a late answer to an old one is ignored. */
  id: number;
  kind: PhoneTaskKind;
  title: string; hostId?: string; host?: string;
  /** Where the glasses return to, in words. */
  from: string;
  session?: string; terminal?: string; incarnation?: string; workspace?: string; item?: string; write?: string; access?: string; automation?: string; bot?: string;
  agent?: string;
  /** For "type": the text so far. For "delivery": what was sent. */
  text?: string;
};

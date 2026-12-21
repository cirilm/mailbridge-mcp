import { z } from "zod";
import { handle, http, Organizer, requireSafe, safeName, writable, type HttpOptions, type Mutation, type Operation } from "./policy-organize.js";

const base = "https://gmail.googleapis.com/gmail/v1/users/me";
const label = z.object({ id: z.string().min(1).max(256), name: z.string(), type: z.enum(["user", "system"]) });

export class GmailOrganizationAdapter extends Organizer {
  constructor(private options: HttpOptions = {}) { super("gmail", options.deadlineMs); }

  private async labels(op: Operation) {
    const data = await http(op, this.options)(base + "/labels");
    const { labels } = z.object({ labels: z.array(label).max(10000) }).parse(data);
    requireSafe(new Set(labels.map(l => l.id)).size === labels.length);
    return labels;
  }

  private async destinations(op: Operation) {
    const labels = await this.labels(op);
    return labels.filter(l => l.type === "user" && /^Label_[a-zA-Z0-9_-]+$/.test(l.id) && safeName(l.name))
      .map(l => ({ id: handle(op.account, l.id), name: l.name, providerId: l.id }));
  }

  protected async folders(op: Operation) {
    return (await this.destinations(op)).map(({ id, name }) => ({
      id, name, kind: "label" as const, writable: writable(op.account),
    }));
  }

  protected async mutate(op: Mutation) {
    const { id, change } = op;
    requireSafe(/^[a-zA-Z0-9_-]{1,64}$/.test(id));
    const addLabelIds: string[] = [];
    const removeLabelIds: string[] = [];
    if (change.tool === "archive_message") {
      requireSafe((await this.labels(op)).some(l => l.type === "system" && l.id === "INBOX"));
      removeLabelIds.push("INBOX");
    } else {
      requireSafe(change.tool === "modify_labels" && Array.isArray(change.add) && Array.isArray(change.remove) &&
        change.add.length <= 100 && change.remove.length <= 100);
      const all = [...change.add, ...change.remove];
      requireSafe(all.length && new Set(all).size === all.length);
      const labels = new Map((await this.destinations(op)).map(l => [l.id, l.providerId]));
      const resolve = (key: string) => {
        const value = labels.get(key);
        requireSafe(value);
        return value;
      };
      addLabelIds.push(...change.add.map(resolve));
      removeLabelIds.push(...change.remove.map(resolve));
    }
    const result = await http(op, this.options)(base + "/messages/" + id + "/modify", { addLabelIds, removeLabelIds });
    return z.object({ id: z.literal(id) }).parse(result).id;
  }
}

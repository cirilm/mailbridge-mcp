import { AdapterError } from "./errors.js";
import { z } from "zod";
import { isSafeGraphId } from "./m365-query.js";
import type { Folder } from "./organization.js";
import { handle, http, Organizer, requireSafe, safeName, writable, type HttpOptions, type Mutation, type Operation } from "./policy-organize.js";

const base = "https://graph.microsoft.com/v1.0/me";
const folders = base + "/mailFolders";
const requiredDenied = ["deleteditems", "junkemail", "drafts", "outbox", "sentitems"];
const optionalDenied = ["recoverableitemsdeletions", "clutter", "conflicts", "conversationhistory",
  "localfailures", "scheduled", "searchfolders", "serverfailures", "syncissues"];
const aliases = new Set([...requiredDenied, ...optionalDenied, "msgfolderroot", "archive", "inbox", "snoozed"]);
const graphId = z.string().refine(isSafeGraphId);
const identity = z.object({ id: graphId });
const entry = identity.extend({
  displayName: z.string(), parentFolderId: graphId, childFolderCount: z.number().int().nonnegative(),
  isHidden: z.boolean(), "@odata.type": z.string().optional(),
});
const page = z.object({ value: z.array(entry).max(100), "@odata.nextLink": z.string().optional() });

export class M365OrganizationAdapter extends Organizer {
  constructor(private options: HttpOptions = {}) { super("m365", options.deadlineMs); }

  // Start at the actual message root. Only descend through positively verified
  // parents, so an opaque ID under a localized forbidden folder cannot escape.
  private async destinations(op: Operation) {
    const request = http(op, this.options);
    const resolve = async (alias: string) => identity.parse(await request(folders + "/" + alias + "?$select=id")).id;
    const optional = async (alias: string) => {
      try { return await resolve(alias); }
      catch (error) {
        if (error instanceof AdapterError && error.code === "not_found") return undefined;
        throw error;
      }
    };
    const [root, archive, inbox] = await Promise.all([
      resolve("msgfolderroot"), optional("archive"), resolve("inbox"),
    ]);
    const denied: string[] = [];
    const blocked = [...requiredDenied, ...optionalDenied];
    for (let i = 0; i < blocked.length; i += 3) {
      const ids = await Promise.all(blocked.slice(i, i + 3).map(alias =>
        optionalDenied.includes(alias) ? optional(alias) : resolve(alias)));
      denied.push(...ids.filter(id => id !== undefined));
    }
    const resolved = [root, inbox, ...denied];
    if (archive !== undefined) resolved.push(archive);
    requireSafe(new Set(resolved).size === resolved.length);
    const seen = new Set([root]);
    const queue = [root];
    const result: (Folder & { providerId: string })[] = [];
    let pages = 0;
    for (const parent of queue) {
      // Reconstruct paging locally. No provider-supplied URL becomes a request.
      const path = parent === root ? folders : folders + "/" + parent + "/childFolders";
      for (let skip = 0; ; ) {
        requireSafe(++pages <= 100);
        const data = page.parse(await request(path + "?$select=id,displayName,parentFolderId,childFolderCount,isHidden&$top=100&$skip=" + skip));
        for (const f of data.value) {
          requireSafe(f.parentFolderId === parent && !seen.has(f.id));
          seen.add(f.id);
          if (f.isHidden || denied.includes(f.id) || aliases.has(f.id.toLowerCase()) ||
              /^recoverableitems/i.test(f.id) || !safeName(f.displayName) || !safeName(f.id) ||
              (f["@odata.type"] && f["@odata.type"] !== "#microsoft.graph.mailFolder")) continue;
          if (f.childFolderCount) queue.push(f.id);
          result.push({
            id: handle(op.account, f.id), name: f.displayName, providerId: f.id, kind: "folder",
            role: f.id === archive ? "archive" : f.id === inbox ? "inbox" : undefined, writable: writable(op.account),
          });
        }
        if (data["@odata.nextLink"] === undefined) break;
        requireSafe(data.value.length);
        skip += data.value.length;
      }
    }
    return result;
  }

  protected async folders(op: Operation): Promise<Folder[]> {
    return (await this.destinations(op)).map(({ providerId, ...folder }) => folder);
  }

  protected async mutate(op: Mutation) {
    const { change, id } = op;
    requireSafe(isSafeGraphId(id) && (change.tool === "archive_message" || change.tool === "move_message"));
    const choices = await this.destinations(op);
    const dest = choices.find(f => change.tool === "archive_message"
      ? f.role === "archive" : f.id === change.folderId);
    requireSafe(dest);
    const request = http(op, this.options);
    const message = base + "/messages/" + id;
    const source = identity.extend({ parentFolderId: graphId, isDraft: z.literal(false) })
      .parse(await request(message + "?$select=id,parentFolderId,isDraft"));
    requireSafe(source.id === id && source.parentFolderId !== dest.providerId &&
      choices.some(f => f.providerId === source.parentFolderId));
    const response = await request(message + "/move", { destinationId: dest.providerId });
    const moved = identity.extend({ parentFolderId: z.literal(dest.providerId) }).parse(response);
    requireSafe(moved.id !== id);
    return moved.id;
  }
}

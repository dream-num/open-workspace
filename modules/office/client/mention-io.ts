import { MentionType, type IListMentionParam, type IListMentionResponse, type IMentionIOService } from "@univerjs/core";
import { searchPeople } from "@open-workspace/client-core/people/directory";

/*
 * The SDK's source of people to mention, answered from the workspace's directory (MN2, decision 0030). The collaboration
 * client's own asks `/universer-api/authz/collaborator`, which the workspace server does not serve: it answered 404 on
 * 1.6.0. The editors' @ panel is the workspace's (mentions.tsx); this is for whatever part of the SDK still asks for
 * people, so that it asks the same directory and nothing calls the missing route.
 */
export class WorkspaceMentionIOService implements IMentionIOService {
  async list(params: IListMentionParam): Promise<IListMentionResponse> {
    if (params.type !== undefined && params.type !== MentionType.PERSON) return { list: [] };
    const size = Math.min(Math.max(params.size ?? 20, 1), 50);
    const { results } = await searchPeople({ query: params.search ?? "", kinds: ["person"], limit: size }).catch(() => ({ results: [] }));
    return {
      list: [{
        type: MentionType.PERSON, title: "", metadata: {},
        mentions: results.map((person) => ({ objectType: MentionType.PERSON, objectId: person.id, label: person.name })),
      }],
      page: params.page ?? 0, size, total: results.length,
    };
  }
}

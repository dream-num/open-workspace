import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

// The knowledge graph for programs (KG2): nothing of it is drawn on a page yet, so this follows an agent over MCP.
test.beforeEach(startEmpty);

test("KAT-06: a program starts from the ontology, searches, then follows a document's relations to who made it, with its sources", async ({ request }) => {
  const call = async (name: string, input: object) => {
    const answer = await (await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
      headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
    })).json();
    expect(answer.result.isError, JSON.stringify(answer.result)).not.toBe(true);
    return JSON.parse(answer.result.content[0].text);
  };
  const word = `Graphword${Date.now()}`;
  const made = await call("office_document_create", { kind: "doc", name: `${word} plan`, text: "What the launch needs." });

  // What exists: the core's types with their meaning, and which resources and events feed them here.
  const ontology = await call("knowledge_ontology_describe", {});
  const type = (id: string) => ontology.types.find((each: { id: string }) => each.id === id);
  expect(ontology.types.map((each: { id: string }) => each.id)).toEqual(expect.arrayContaining(["Person", "Document", "Message", "Decision", "ActionItem", "Project", "Topic"]));
  expect(type("Document")).toMatchObject({ module: "core", sameAs: "https://schema.org/DigitalDocument", resources: ["drive.file", "minutes.summary"] });
  expect(ontology.relations.find((each: { id: string }) => each.id === "authorOf").events).toEqual(expect.arrayContaining(["files.file.created"]));

  // Search, then from the passage's resource to the entity it is, and along its relations.
  const passages = async () => (await call("knowledge_search", { query: word })).passages as { id: string; resource: { type: string; id: string } }[];
  await expect.poll(async () => (await passages()).map((passage) => passage.resource.id), { timeout: 30_000 }).toContain(made.id);
  const resource = (await passages()).find((passage) => passage.resource.id === made.id)!.resource;
  const related = () => call("knowledge_entity_related", { type: "Document", resource });
  await expect.poll(async () => (await related().catch(() => ({ relations: [] }))).relations.length, { timeout: 30_000 }).toBe(1);
  const found = await related();
  expect(found.entity).toMatchObject({ type: "Document", name: `${word} plan`, resource });
  expect(found.relations[0]).toMatchObject({ type: "authorOf", to: found.entity.id, sources: [{ resource, origin: "module" }] });
  expect(found.entities).toHaveLength(1);
  expect(found.entities[0]).toMatchObject({ id: found.relations[0].from, type: "Person", principal: "local-user" });
  // A source opens at its place: the passage that is the file.
  const source = await call("knowledge_passage_get", { id: found.relations[0].sources[0].passage.id });
  expect(source).toMatchObject({ resource, anchor: { kind: "file" }, text: `${word} plan` });
  // The entity is found by its words too, and read by its id.
  const searched = await call("knowledge_entity_search", { query: word, type: "Document" });
  expect(searched.entities.map((each: { id: string }) => each.id)).toEqual([found.entity.id]);
  expect((await call("knowledge_entity_get", { id: found.entity.id })).name).toBe(`${word} plan`);
});

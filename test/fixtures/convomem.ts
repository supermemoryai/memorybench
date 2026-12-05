export const counts = {
  user_evidence: 413,
  assistant_facts_evidence: 541,
  changing_evidence: 759,
  abstention_evidence: 542,
  preference_evidence: 269,
  implicit_connection_evidence: 319,
}
export const categories = Object.keys(counts)
export function item(question = "Colour?") {
  return {
    question,
    answer: "blue",
    message_evidences: [],
    conversations: [{ messages: [{ speaker: "user", text: "Blue" }] }],
    extra: "preserve the original row",
  }
}
export function validShard(url: string) {
  const category = new URL(url).pathname.split("/").at(-3) as keyof typeof counts
  const items = Array.from({ length: counts[category] }, (_, i) => item(`${category} ${i}`))
  return Response.json([{ evidenceItems: items.slice(0, 2) }, { evidenceItems: items.slice(2) }])
}
export const rows = Object.entries(counts).flatMap(([category, count]) =>
  Array.from({ length: count }, () => ({ category, item: item(category) }))
)

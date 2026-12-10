"""Text retrieval over LongMemEval-V2 trajectories with Supermemory Cloud."""

import json
import os
import time
import uuid

import httpx
from memory_modules.memory import Memory, register_memory


@register_memory
class CloudMemory(Memory):
    memory_type = "supermemory_cloud"

    def __init__(self, memory_params):
        super().__init__(memory_params)
        # The official harness builds one instance per distinct evaluation history.
        # A fresh namespace prevents a different question's history entering search.
        self.namespace = f"lme-v2-{uuid.uuid4().hex}"
        self.documents = 0
        self.client = httpx.Client(
            base_url=f"https://api.supermemory.ai/ns/{self.namespace}/",
            headers={"Authorization": f"Bearer {os.environ['SUPERMEMORY_API_KEY']}"},
            timeout=90,
        )

    def insert(self, trajectory):
        # Keep the states and actions in order. Index accessibility text; the
        # upstream reader handles any question image separately.
        states = [{k: v for k, v in state.items() if k != "screenshot"}
                  for state in trajectory["states"]]
        text = "\n".join(json.dumps(state, ensure_ascii=False) for state in states)
        header = json.dumps({k: v for k, v in trajectory.items() if k != "states"},
                            ensure_ascii=False)
        pending = []
        for start in range(0, max(len(text), 1), 32000):
            result = self.client.post("document", json={
                "content": header + "\n" + text[start:start + 32000],
                "metadata": {"trajectoryId": trajectory["id"], "offset": start},
                "dreaming": "instant",
            }).raise_for_status().json()
            pending.append(result["id"])
            self.documents += 1

        deadline = time.monotonic() + 1200
        time.sleep(10)
        while pending:
            for doc_id in pending.copy():
                system = self.client.get(f"document/{doc_id}").raise_for_status().json()["system"]
                status = (system["status"], system["dreamingStatus"])
                if status == ("done", "done"):
                    pending.remove(doc_id)
                elif "failed" in status:
                    raise RuntimeError(f"Cloud ingestion failed for {doc_id}: {status}")
            if pending:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Cloud documents still processing in {self.namespace}: {pending}")
                time.sleep(2)

    def query(self, query, query_image=None):
        results = self.client.post("search", json={
            "query": query, "searchMode": "hybrid", "limit": 10,
        }).raise_for_status().json()["results"]
        evidence = []
        for hit in results:
            text = hit.get("memory") or hit.get("chunk")
            if isinstance(text, str) and text.strip():
                evidence.append({"type": "text", "value": text})
        return evidence

    def post_query_hook(self, **kwargs):
        return {"namespace": self.namespace, "documents_ready": self.documents}

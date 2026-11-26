"""Authorize the owner's next ordinary retry of a specified original during one pinned candidate."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone

ROOT = Path("/opt/pero-cad")
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
SHA = re.compile(r"[a-f0-9]{40}")


def check(value, message):
    if not value:
        raise RuntimeError(message)


def prepare(revision, project, turn, generation, case_key):
    check(socket.gethostname() == "pero-cad" and os.getuid() == 0, "Use the CT115 deployment operator.")
    check(SHA.fullmatch(revision) and UUID.fullmatch(project) and UUID.fullmatch(turn) and generation >= 0,
          "Invalid pinned original identity.")
    transaction = json.loads((ROOT / "state/watch.json").read_bytes()).get("transaction") or {}
    release = transaction.get("release") or {}
    check(transaction.get("phase") == "testing" and release.get("revision") == revision,
          "The requested candidate is not in public acceptance.")
    image = release["web"]
    check(re.fullmatch(r"ghcr\.io/belarusnoob/pero-cad-web@sha256:[a-f0-9]{64}", image), "Invalid candidate image.")
    fixtures = ROOT / "state/reference-suite"
    manifest = json.loads((fixtures / "manifest.json").read_bytes())
    matches = [case for case in manifest["cases"] if case["key"] == case_key]
    check(len(matches) == 1, "The approved case is not in the private acceptance corpus.")
    case = matches[0]
    query = f"""SELECT json_build_object('owner',p.owner_key,'hash',t.request_hash,'text',t.request->>'text','model',t.request->>'modelId',
      'status',t.status,'generation',coalesce((t.request->>'retryGeneration')::integer,0),
      'revisions',(SELECT count(*) FROM web_revisions r WHERE r.project_id=p.id),
      'paused',(SELECT paused FROM web_release_gate WHERE singleton),
      'files',coalesce((SELECT json_agg(json_build_object('name',a.name,'sha256',encode(sha256(a.bytes),'hex'))
             ORDER BY a.position) FROM web_attachments a WHERE a.turn_id=t.id),'[]'::json))
      FROM web_turns t JOIN web_projects p ON p.id=t.project_id WHERE t.id='{turn}' AND p.id='{project}'
      AND t.request->>'kind'='chat' AND NOT p.is_demo;"""
    result = subprocess.run(["docker","exec","pero-cad-postgres-1","psql","-XqAt","-v","ON_ERROR_STOP=1",
                             "-U","pero","-d","pero_cad","-c",query],capture_output=True,check=True)
    check(result.stdout.strip(), "The original employee message does not exist.")
    stored = json.loads(result.stdout)
    check(stored["paused"] and stored["status"] == "failed" and stored["generation"] == generation
          and stored["revisions"] == 0, "The original is no longer the approved failed generation.")
    check(stored["owner"].startswith("employee:") and stored["owner"] != "employee:acceptance",
          "Only the named employee's original can receive this allowance.")
    check(stored["model"] == "opencode-go/glm-5.3-flash", "The original request selected a different model.")
    expected = [{"name":file["name"], "sha256":file["sha256"]} for file in case["files"]]
    check(stored["text"].replace("\r\n","\n") == case["prompt"].replace("\r\n","\n") and stored["files"] == expected,
          "Original message text, sources or attachment order differ from the approved case.")
    expires = (datetime.now(timezone.utc)+timedelta(minutes=40)).isoformat()
    permit = {"version":1,"image":image,"projectId":project,"turnId":turn,"generation":generation,"expiresAt":expires,
              "ownerSha256":hashlib.sha256(stored["owner"].encode()).hexdigest(),"requestHash":stored["hash"],
              "sourceHashes":[file["sha256"] for file in expected],"expected":case["expected"]}
    if case.get("signedDimensions"):
        permit["signedDimensions"]=case["signedDimensions"]
    if case.get("visibleProof"):
        name = case["visibleProof"]
        check(Path(name).name == name, "The evidence must reside beside the case manifest.")
        source = (fixtures/name).read_bytes()
        check(hashlib.sha256(source).hexdigest() == case["visibleProofSha256"], "Visible evidence has changed.")
        permit["visibleProof"] = json.loads(source)
    if any(case.get(field) for field in ("frozenProjection","stereoProof","shelfProof")):
        raise RuntimeError("This original needs additional before-publication checks.")
    folder = ROOT / "verification"
    dest = folder / "owner-retry.json"
    if dest.exists():
        active = json.loads(dest.read_bytes())
        check(all(active.get(key)==value for key,value in permit.items() if key!="expiresAt"),
              "A different original is already awaiting verification.")
        if datetime.fromisoformat(active["expiresAt"]) > datetime.now(timezone.utc):
            return {"status":"already-armed","turnId":turn,"generation":generation,"expiresAt":active["expiresAt"]}
    with tempfile.NamedTemporaryFile(mode="w",dir=folder,prefix=".original-",delete=False) as staged:
        os.fchown(staged.fileno(),0,1000)
        os.fchmod(staged.fileno(),0o640)
        json.dump(permit,staged,ensure_ascii=False)
        staged.flush()
        os.fsync(staged.fileno())
    os.replace(staged.name,dest)
    return {"status":"armed","turnId":turn,"generation":generation,"expiresAt":expires}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    for key in ("revision","project","turn","case"):
        parser.add_argument("--"+key,required=True)
    parser.add_argument("--generation",type=int,required=True)
    args=parser.parse_args()
    print(json.dumps(prepare(args.revision,args.project,args.turn,args.generation,args.case)))

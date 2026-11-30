import base64
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import zipfile

state = Path(os.environ["N0_STATE"]).resolve()
base = Path(os.environ["RUNNER_TEMP"]).resolve()
assert state.parent == base and state.name.startswith("n0-pair.")
workspace = Path(os.environ["GITHUB_WORKSPACE"]).resolve()
assert os.environ["GITHUB_REPOSITORY"] == "dream-num/open-workspace"
os.umask(0o077)
job = os.environ["RUNNER_NAME"]
assert job in ("leon_mac", "win-univer")
mac = job == "leon_mac"

def document(name, data):
    (state / name).write_text(json.dumps(data))

def pubkey(value):
    assert len(value) < 180
    match = re.fullmatch(r"ssh-ed25519 ([A-Za-z0-9+/=]+)", value)
    assert match and len(base64.b64decode(match[1], validate=True)) == 51
    return value

def private(value):
    address = ipaddress.IPv4Address(value)
    assert any(address in ipaddress.ip_network(cidr) for cidr in ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"])
    return str(address)

def ports(values):
    assert len(values) == len(set(values))
    assert all(type(p) is int and 1023 < p < 65536 for p in values)
    return values

def offer():
    info = json.loads((state / "mac-offer.json").read_text())
    private(info["ip"])
    assert re.fullmatch("[a-zA-Z_][a-zA-Z0-9_-]{0,50}", info["owner"])
    pubkey(info["hostKey"])
    ports([info["ssh"], info["api"], info["control"]])
    return info

def keygen(key):
    subprocess.run(["ssh-keygen", "-qt", "ed25519", "-N", "", "-C", "private-n0", "-f", str(state / key)], check=True)
    return pubkey(" ".join((state / (key + ".pub")).read_text().split()[:2]))

def prepare_mac():
    assert mac
    ip = private(subprocess.check_output(["ipconfig", "getifaddr", os.environ.get("N0_LAN_INTERFACE", "en0")], text=True).strip())
    owner = subprocess.check_output(["id", "-un"], text=True).strip()
    held = []
    try:
        chosen = []
        for address in [ip,"127.0.0.1","127.0.0.1"]:
            sock = socket.socket()
            sock.bind((address,0))
            held.append(sock)
            chosen.append(sock.getsockname()[1])
        ssh, api, control = ports(chosen)
    finally:
        for sock in held: sock.close()
    document("mac-offer.json", dict(ip=ip, owner=owner, ssh=ssh, api=api, control=control, hostKey=keygen("host")))
    offer()

def receive(name, filename):
    assert (name, filename) in [("n0-mac-offer","mac-offer.json"),("n0-linux-ports","linux-public.json")]
    repo = os.environ["GITHUB_REPOSITORY"]
    run = int(os.environ["GITHUB_RUN_ID"])
    root = f"https://api.github.com/repos/{repo}/actions"
    token_header = 'header = "Authorization: Bearer ' + os.environ["GH_TOKEN"] + '"\n'
    def read(url):
        answer = subprocess.run(["curl", "-fLsS", "--max-time", "12", "--config", "-", "--url", url], input=token_header.encode(), capture_output=True)
        return answer.stdout if answer.returncode == 0 else None
    for _ in range(650):
        payload = read(f"{root}/runs/{run}/artifacts")
        if payload:
            item = next((a for a in json.loads(payload)["artifacts"] if a["name"] == name and not a["expired"]), None)
            if item:
                zipped = read(f"{root}/artifacts/{int(item['id'])}/zip")
                if zipped:
                    with zipfile.ZipFile(io.BytesIO(zipped)) as f:
                        assert f.namelist() == [filename] and f.getinfo(filename).file_size < 4096
                        (state / filename).write_bytes(f.read(filename))
                    return
        time.sleep(3)
    raise RuntimeError("paired private artifact did not arrive")

def prepare_linux():
    assert not mac
    config = offer()
    keygen("client")
    (state / "hosts").write_text(f'[{config["ip"]}]:{config["ssh"]} {config["hostKey"]}\n')

def run_mac():
    assert mac
    cfg = offer()
    other = json.loads((state / "linux-public.json").read_text())
    reverse = ports(other["reverse"])
    forward = [cfg["api"],cfg["control"]]
    assert 4 <= len(reverse) <= 8 and set(reverse).isdisjoint(forward)
    key = pubkey(other["pub"])
    allowed = ["restrict","port-forwarding"] + [f'permitlisten="127.0.0.1:{p}"' for p in reverse] + [f'permitopen="127.0.0.1:{p}"' for p in forward]
    (state / "authorized_keys").write_text(",".join(allowed) + " " + key + "\n")
    node = shutil.which("node")
    assert node and Path(node).is_absolute()
    wrap = state / "peer-command"
    wrap.write_text("#!/bin/sh\nset -u\ncd " + shlex.quote(str(workspace)) + " || exit 1\nexport N0_STATE=" + shlex.quote(str(state)) + "\nexport CI=1\n" + shlex.quote(node) + " .private-qualification/peer.ts\nstatus=$?\necho \"$status\" > " + shlex.quote(str(state / "peer-done")) + "\nexit \"$status\"\n")
    wrap.chmod(0o700)
    lines = [f'ListenAddress {cfg["ip"]}',f'Port {cfg["ssh"]}',f'HostKey "{state / "host"}"',f'PidFile "{state / "sshd.pid"}"', f'AuthorizedKeysFile "{state / "authorized_keys"}"',f'AllowUsers {cfg["owner"]}', "AuthenticationMethods publickey","PasswordAuthentication no","KbdInteractiveAuthentication no","PermitRootLogin no","PermitTTY no","X11Forwarding no","AllowAgentForwarding no","AllowStreamLocalForwarding no","AllowTcpForwarding yes","GatewayPorts no","MaxSessions 1", "PermitListen " + " ".join(f"127.0.0.1:{p}" for p in reverse), "PermitOpen " + " ".join(f"127.0.0.1:{p}" for p in forward), "ForceCommand " + shlex.quote(str(wrap))]
    config = state / "sshd-config"
    config.write_text("\n".join(lines)+"\n")
    cmd = ["/usr/sbin/sshd","-D","-e","-f",str(config)]
    with (state / "sshd.log").open("w+") as log:
        daemon = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            for _ in range(570):
                if (state / "peer-done").exists() and (state / "peer-done").read_text().strip():
                    assert (state / "peer-done").read_text().strip() == "0", "joined member returned an error"
                    print("N0_PROOF leon_mac native darwin arm64 joined API and worker served, drained and exited")
                    return
                if daemon.poll() is not None:
                    log.seek(0)
                    print(log.read(1200), file=sys.stderr)
                    raise RuntimeError("isolated sshd stopped")
                time.sleep(1)
            log.seek(0)
            for line in log:
                if any(w in line for w in ["not allowed","denied","Authentication refused","Bad configuration","bad ownership","refused"]):
                    print(line.strip()[:200], file=sys.stderr)
            raise RuntimeError("joined Mac member did not complete")
        finally:
            if daemon.poll() is None:
                daemon.terminate()
                try: daemon.wait(timeout=5)
                except subprocess.TimeoutExpired: daemon.kill(); daemon.wait()

def wait_for(name, timeout):
    for _ in range(timeout):
        if (state / name).exists() and (state / name).stat().st_size: return
        if (state / "director-status").exists(): break
        time.sleep(1)
    raise RuntimeError("director did not reach " + name)

def report():
    lines = (state / "proof.log").read_text(errors="replace").splitlines()
    for line in lines:
        if any(fragment in line for fragment in ["N0_PROOF", "N0_PEER_ERROR", "responsible person approves", "tests ", "pass ", "fail ", "error:", "expected:", "actual:", "Error:", "ssh:", "port forwarding failed", "Host key verification", "Permission denied"]):
            print(re.sub(r"(?:postgres|https?)://\S+","[omitted]",line)[:450])
    return (state / "director-status").read_text().strip() if (state / "director-status").exists() else None

if __name__ == "__main__":
    action,*rest=sys.argv[1:]
    if action=="mac": prepare_mac()
    elif action=="receive": receive(*rest)
    elif action=="linux": prepare_linux()
    elif action=="serve": run_mac()
    elif action=="wait": wait_for(rest[0], int(rest[1]))
    elif action=="report": assert report() == "0", "physical recovery exercise failed"
    elif action=="clean":
        service=state/"sshd.pid"
        if mac and service.exists() and service.read_text().strip().isdigit():
            pid=int(service.read_text().strip())
            info=subprocess.run(["ps","-p",str(pid),"-o","args="],capture_output=True,text=True)
            if "sshd" in info.stdout and str(state/"sshd-config") in info.stdout:
                os.kill(pid,signal.SIGTERM)
        proc=state/"director-pid"
        if proc.exists():
            pid=int(proc.read_text())
            info=subprocess.run(["ps","-p",str(pid),"-o","args="],capture_output=True,text=True)
            if ".private-qualification/director.sh" in info.stdout and str(state) in info.stdout:
                os.killpg(pid,signal.SIGTERM)
        shutil.rmtree(state)
    else: raise RuntimeError("unknown rehearsal action")

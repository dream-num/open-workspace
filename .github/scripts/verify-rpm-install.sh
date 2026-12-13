#!/usr/bin/env bash
# Exercise RPM's systemd and SELinux behavior in a clean Fedora machine.
set -euo pipefail
: "${RUNNER_TEMP:?This qualification needs an ephemeral GitHub runner}"
: "${GITHUB_WORKSPACE:?}"
tarball=$(realpath "$1")
output=$(realpath -m "$2")
node_root=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
mkdir -p "$output"
guest=$(mktemp -d "$RUNNER_TEMP/ows-fedora.XXXXXXXX")
cd "$guest"

sudo apt-get update -qq
sudo apt-get install --no-install-recommends -y qemu-system-x86 qemu-utils cloud-image-utils
image=Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2
curl --fail --location --retry 3 --output disk.qcow2 "https://download.fedoraproject.org/pub/fedora/linux/releases/44/Cloud/x86_64/images/$image"
echo "28680fe5b371a5a82ebf43a31926e086a168e59949d03969c5093e7071f90b7f  disk.qcow2" | sha256sum --check
qemu-img resize disk.qcow2 24G
ssh-keygen -q -t ed25519 -N '' -f key
cat > cloud-config <<YAML
#cloud-config
users:
  - name: qualifier
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - $(cat key.pub)
YAML
cloud-localds seed.iso cloud-config
# The host socket is private to the disposable runner. Only this guest holds the matching key.
sudo chown "$(id -u):$(id -g)" /dev/kvm
qemu-system-x86_64 -enable-kvm -cpu host -m 4096 -smp 2 -display none -serial file:serial.log \
  -drive file=disk.qcow2,format=qcow2,if=virtio -drive file=seed.iso,format=raw,if=virtio,readonly=on \
  -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:2222-:22 -daemonize -pidfile vm.pid
trap 'kill "$(cat vm.pid)" 2>/dev/null || true' EXIT
ssh_options=(-i "$guest/key" -o BatchMode=yes -o ConnectTimeout=4 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$guest/known_hosts")
remote() { ssh "${ssh_options[@]}" -p 2222 qualifier@127.0.0.1 "$@"; }
for attempt in {1..90}; do
  if remote true 2>/dev/null; then break; fi
  sleep 2
done
remote 'cloud-init status --wait && . /etc/os-release && echo "$PRETTY_NAME" && test "$ID" = fedora && test "$VERSION_ID" = 44 && test "$(ps -p 1 -o comm=)" = systemd && test "$(getenforce)" = Enforcing'
remote 'sudo dnf -y --setopt=install_weak_deps=False install rpm-build cpio tar gzip'
tar -C "$node_root" -czf - bin/node lib/node_modules/npm LICENSE | remote 'mkdir node24 && tar -xzC node24'
tar -C "$GITHUB_WORKSPACE/apps/server" -czf - native | remote 'tar -xz'
scp "${ssh_options[@]}" -P 2222 "$tarball" qualifier@127.0.0.1:server.tgz
scp "${ssh_options[@]}" -P 2222 "$(dirname "$tarball")/sdk.npmrc" qualifier@127.0.0.1:.npmrc
remote 'node24/bin/node native/rpm/build.mjs --tarball server.tgz --output rpms && sudo "$HOME/node24/bin/node" native/rpm/verify.mjs --disposable rpms/*.rpm'
scp "${ssh_options[@]}" -P 2222 'qualifier@127.0.0.1:rpms/*.rpm' "$output/"

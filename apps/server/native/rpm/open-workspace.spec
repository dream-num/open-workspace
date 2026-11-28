Name:           open-workspace-server
Version:        %{workspace_version}
Release:        %{workspace_release}
Summary:        Open Workspace server with its Node runtime and systemd service
License:        LicenseRef-Open-Workspace-Local
ExclusiveArch:  aarch64 x86_64
AutoReqProv:    no
Requires:       glibc >= 2.28, libstdc++, libgcc, systemd
Requires(pre):  systemd
Requires(post): systemd
Requires(preun): systemd

# Keep the upstream Node executable and the target's packaged native modules byte-for-byte.
%global debug_package %{nil}
%global __os_install_post %{nil}
%global _build_id_links none

%description
Open Workspace server for a local installation. The system service runs under
its dedicated account and keeps the administrator's settings and workspace data.

%install
mkdir -p "%{buildroot}"
cp -a "$OW_RPM_PAYLOAD/." "%{buildroot}/"
if [ -f "%{buildroot}/etc/open-workspace/server.env" ]; then
  mv "%{buildroot}/etc/open-workspace/server.env" "%{buildroot}/usr/lib/open-workspace-server/server.env.example"
fi

%pre -f %{_sourcedir}/preinstall

%post
set -e
systemd-sysusers /usr/lib/sysusers.d/open-workspace.conf
systemd-tmpfiles --create /usr/lib/tmpfiles.d/open-workspace.conf
if [ ! -e /etc/open-workspace/server.env ]; then
  install -m 0640 -o root -g open-workspace /usr/lib/open-workspace-server/server.env.example /etc/open-workspace/server.env
fi
exec /usr/lib/open-workspace-server/payload/bin/node /usr/lib/open-workspace-server/service.mjs install

%preun
if [ "$1" -eq 0 ]; then
  exec /usr/lib/open-workspace-server/payload/bin/node /usr/lib/open-workspace-server/service.mjs remove
fi

%files
%dir /etc/open-workspace
/usr/bin/open-workspace
/usr/lib/open-workspace-server
/usr/lib/sysusers.d/open-workspace.conf
/usr/lib/tmpfiles.d/open-workspace.conf

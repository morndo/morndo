# One Relay machine

Use one x86-64 Ubuntu 26.04 LTS cloud server, two CPUs, 4 GB of RAM and
one public address. Choose a quiet time for any install, key change or
reboot. Talks run from 07:30 to 11:30 and 15:00 to 19:00 in Berlin.
An open Relay stays open across a restart. A restart takes back every
tap Grok has not used. Nothing is lent until the hub supplies a fresh
lease. To close Relay, press **Stop** at the hub. Security updates
run automatically. When Ubuntu needs a restart it schedules it for
03:30 Berlin time. Check the clock after boot.

## Before the first login

Use a fresh name and replace the example values below. Run commands at
the repository root on the owner's Mac. The Mac holds the SSH key and
asks for a fingerprint on each use. Turn off connection sharing and
agent forwarding for this host. Keep a second terminal open while
checking the first login. Compare the host key with the provider console.

1. In the provider console, apply [the firewall](../../deploy/relay/firewall.json)
   before creating the server. It is the body for the Cloud API
   create-firewall operation. Attach it when creating the server. Keep
   any API credential outside this tree.
2. Paste [first-boot.yaml](../../deploy/relay/first-boot.yaml) into user
   data after replacing the single marker with your SSH public key.
   Attach that same owner public key to the server at the provider.
   With an empty key list the provider generates and mails a root
   password. The last first-boot command locks root. The inside check
   rejects any account with a usable or empty password. Check that the image has a static
   public address. Set the A record to that address. Publish AAAA only
   if IPv6 works. Use DNS only, so the machine sees each caller's address.
3. On the hub, use [the hub setup](hub.md) to create the work and stop
   keys. Save the two printed public lines in a file called
   `relay-public.toml` outside the checkout. The hub holds the signing keys.
   Set the hub, Grok and asker Relay origin to the HTTPS name.

## From the Mac

Set `BUILDER` to an SSH login. By default Bash reads the build from
standard input in a temporary directory under the login directory.
Choose another parent with `BUILD_DIR`. Set `BUILD_WITH` to a trusted
command ending in `bash` if the builder has a queue. The command must
read standard input and reserve standard output for the tar file.
The last build step records the commit, a fresh run identifier and the
checksum. The Mac verifies all three before creating the output folder.
A wrapper that hides a failed script cannot pass off a cached pair.

The build login needs an offline Rust toolchain for
`x86_64-unknown-linux-musl`, the matching C compiler, binutils and the
locked crates. If the musl target or compiler is missing, use an
Ubuntu 26.04 x86-64 builder. This gives the release the same system
libraries as the server. The build uses the committed tree. It checks
static builds for a dynamic loader and writes SHA-256 beside the
binary. The installer
checks those bytes again over authenticated SSH before touching the
machine. The owner needs curl and nmap for the public check.

```sh
export RELAY=relay.example.invalid
export BUILDER=builder.example.invalid
export ASKER=operator@asker.example.invalid
export KIT="$PWD/deploy/relay"
export OUT="$HOME/relay-release"
bash "$KIT/package.sh" "$OUT"
bash "$KIT/install.sh" "$RELAY" "$OUT" "$HOME/relay-public.toml"
bash "$KIT/owner.sh" "$RELAY" check
bash "$KIT/check.sh" "$RELAY"
```

The inside check uses sudo. The outside check uses ordinary certificate
verification and scans TCP ports on IPv4 and each published IPv6
address. Exit 3 means the checking computer has no IPv6 route to the
server. Repeat the check from a network with IPv6 before relying on it.
Wait for DNS and the first certificate before checking. Caddy uses the
TLS challenge on TCP 443. Port 80 stays closed. If provisioning is cut
short, repeat the install command. A matching install keeps the running
processes and the previous binary. SSH may ask for a finger several times.

Start the hub and use **Start again** as in [the hub instructions](hub.md).
Save the signed file outside the checkout. Run this in a private terminal.

```sh
bash "$KIT/owner.sh" "$RELAY" start-again "$HOME/relay-start.json"
bash "$KIT/owner.sh" "$RELAY" grok
bash "$KIT/owner.sh" "$RELAY" asker "$ASKER"
```

Type `START` at the prompt. The uploaded copy is removed on exit.
Delete the downloaded copy too. Copy the Grok value from the terminal
to Grok. The asker command pipes the value into the root credential
directory on the [asker host](asker.md). Its login needs permission to
use sudo without reading a password from the pipe. Each key command
replaces that agent's old key immediately. If delivery fails, repeat
that command. Keep terminal recording off.

## Package trust and boot

The [Caddy stable signing page](https://cloudsmith.io/~caddy/repos/stable/pub-keys/)
and the [repository key](https://dl.cloudsmith.io/public/caddy/stable/gpg.key)
identify the primary fingerprint
`65760C51EDEA2017CEA2CA15155B6D79CA56EA34`. A different key stops
installation. Compare a rotation with the publisher before changing the
pin. The installer reads the signed Release origin and adds it to
unattended upgrades. Updating Caddy leaves Relay running.

The first stable Caddy with a whole-field delete for `request_header -*`
was [2.7.0](https://github.com/caddyserver/caddy/blob/v2.7.0/modules/caddyhttp/headers/headers.go).
[2.6.4](https://github.com/caddyserver/caddy/blob/v2.6.4/modules/caddyhttp/headers/headers.go)
treated a lone star as a substring wildcard. This file requires at
least 2.11.0 for the complete configuration. The header test records
what the upstream receives. Caddy uses TLS-ALPN on 443 with the HTTP
challenge disabled.

Read the detailed cloud-init output before continuing. Exit 2 means
first boot finished with warnings. Exit 1 stops installation. If the
storage image fails to mount, `nofail` lets the server reach SSH. The
unit still asserts that the storage directory is a mount point.

## What to inspect

Check that the firewall is attached, the DNS address matches and the
certificate is valid. In the hub, check that a lease arrives and a
question waits for your tap. Check again after a reboot before the next
talk. Inspect the access log on the machine with this command.

```sh
ssh "operator@$RELAY" sudo tail /var/log/caddy/relay.log
```

Each line has a time, status, path class and caller network. The last
eight IPv4 bits or eighty IPv6 bits are zero. Caddy discards its
diagnostic stream because errors can include requests. It keeps three
rolled files of 4 MiB each. The journal has a 128 MiB budget.
After each reply the front closes the HTTP/1.1 connection. Each new
request therefore needs a TCP connection and a TLS handshake. The
firewall allows 20 HTTPS connections per second with a burst of 64.
At most 12 can stay open at once. A hub, asker and maker can each use
four in parallel while 52 of Relay's 64 places stay available to other
networks. SSH allows 10 new connections per minute with a burst of 10.
Both limits group customers by IPv4 address or by IPv6 /64. People who
share a maker's address share the allowance. One busy customer can
make the others wait. The provider admits the same ports. The machine
counts the connections.

The loopback rehearsal ran one list and one free talk through Caddy
with the real hub and agent calls. Including readiness probes and the
lease traffic it recorded 86 requests in all, about 43 handshakes per
talk. The busiest one-second interval had 45 requests. That fits the
burst allowance even with the test clock advancing by hours in seconds.
The rate of 20 per second applies once that burst is spent. The rig
prints these counts again on each run.

DNS uses TCP and UDP 53. Ubuntu uses TCP 4460 for NTS key exchange and UDP 123 for
time. Chrony has no fallback if key exchange is blocked. Both firewalls
allow those ports. The inside check requires a synchronised clock before
you issue a lease.

[The provider firewall](https://docs.hetzner.com/cloud/firewalls/faq/) never filters DHCP, neighbour discovery or its own name servers, so only `nftables.conf` needs rules for those exchanges.

DHCP renewals use UDP 68 to 67 and 546 to 547 with
the reverse pair for replies. Certificate and package downloads use
TCP 80 and 443. These rules restrict ports. They cannot identify a
repository by name. IPv6 neighbour discovery and control errors keep
the network working.

Relay has 512 MiB of memory and a preallocated 512 MiB filesystem. Its
64 MiB database cap leaves room for the write log and control records.
On a full disk Relay refuses writes, so nothing gets out and the open flag can stay set.
Leave the image, the live database and its side files together. Never
replace them with a snapshot. A separate mount check prevents startup
on an empty directory when the volume fails.

For an upgrade, repeat the build, install and two checks.

### Before `back`

There is no command to prove the previous release can read the live
database. Use `back` only if the release notes list no database change.
Run it outside a talk. Only the executable moves. The live file, WAL
and stop counter stay together.

```sh
bash "$KIT/owner.sh" "$RELAY" back
bash "$KIT/owner.sh" "$RELAY" check
bash "$KIT/check.sh" "$RELAY"
```

If the database changed, press **Stop** at the hub and confirm the stop.
Stop the service and put the entire live folder aside with its side files.
Install the previous release with an empty database and issue new agent
keys. Never restore an older copy of the database.

## Hand back

1. Stop everything at the hub and confirm the stop. Disable the asker
   timer. Remove the Relay keys from Grok and the asker. Rotate the
   hub's asker token and remove Relay from the hub settings.
2. Keep the name and SSH working until the removal script finishes.
   Run `bash "$KIT/remove-key.sh" "$RELAY"` once. It stops both processes,
   removes the data image, certificate store and login key. If interrupted
   before login removal, repeat it. Disconnection can mean the last step
   succeeded.
3. Remove DNS. Power off and delete the server, disks and backups at the
   provider, including snapshots. Remove the saved SSH key, user data and firewall there, then
   release the address. Remove the old host entry on the Mac with
   `ssh-keygen -R "$RELAY"`. Retire the machine's login identity.
   Delete the two hub signing files if retiring this Relay permanently.

If someone took the machine, switch it off at the provider first. Remove
its DNS and backups. Build a fresh machine with new SSH, certificate,
hub signing, hub token and agent keys. Revoke the old certificate and
replace any provider credentials exposed. Start with empty state and
give fresh approvals. Keep the old machine off until the provider
destroys it.

## Tests

Run `bash test/relay-machine/front.sh` after the normal workspace build
on Linux with stock Caddy, OpenSSL and the Rust test tools. It runs the
existing rig through a private test CA on loopback. Run
`bash test/relay-machine/install.sh` for the file installation, checksum,
interruption and previous binary checks. Run
`python3 test/relay-machine/check.py` for the broken TLS fronts.
Run `bash test/relay-machine/verify.sh` in a disposable Ubuntu machine
with systemd tools, nftables, Caddy, shellcheck and cloud-init. The nft
check needs NET_ADMIN in its own network namespace. The unit test uses
a stand-in executable for verification before installation.

A container cannot establish that the provider filtered both families,
the first login requires physical presence, the public name resolves,
a public CA issues and renews, time stays correct across a real reboot,
or the disk survives a power cut. Check those on the new machine.

## Rehearse on an isolated network

Use `bash test/relay-machine/whole.sh` after the restart-recall change has
landed. It needs a cached Ubuntu 26.04 Docker image, Bash, Node, Python
with PyYAML, Rust and the locked crates. Set `CACHE` to an offline mirror
directory. Its `debs` directory contains the Ubuntu dependencies as
`<package>.deb`. Include systemd-sysv, dbus, nftables, unattended-upgrades,
OpenSSH server, sudo, curl, iproute2, gnupg, OpenSSL, Python 3, nmap,
CA certificates and their dependencies for the image. Keep package
families at matching versions. In `stable`, put the Cloudsmith key as
`key.asc`, the signed InRelease and main/binary-amd64/Packages.gz
under `dists/any-version`, and the Caddy deb at its indexed pool path.
Use the official stable source linked above. APT checks the signature
and package hash inside the container.

The script uses a private, internal Docker network with two peers and
publishes no port. The service container adds SYS_ADMIN for its private
cgroup and mounts, and NET_ADMIN for nftables. It removes the default
AppArmor restriction on those mounts. Use a disposable builder. The
test removes its labelled containers, image and network on exit.

A small reader applies the cloud-init files and commands. The test
supplies the account, timezone and completed cloud-init status. It
serves the real signed Caddy archive from local files, uses internal
TLS, and binds a persistent folder for state. It fills a separate
tmpfs for the storage test. It exercises two real builds of the same
source with different debug settings. Check the image-backed ext4
mount, provider DHCP and NTS, live updates and public certificate
issuance on the server. A container shares the host clock.

# One Relay machine

Use one x86-64 Ubuntu 26.04 LTS cloud server, two CPUs, 4 GB of RAM and
one public address. Choose a quiet time for any install, key change or
reboot. Talks run from 07:30 to 11:30 and 15:00 to 19:00 in Berlin.
A restart closes Relay. The hub must get a fresh tap. Security updates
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
   Leave the provider key list empty. Check that the image has a static
   public address. Set the A record to that address. Publish AAAA only
   if IPv6 works. Use DNS only, so the machine sees each caller's address.
3. On the hub, use [the hub setup](hub.md) to create the work and stop
   keys. Save the two printed public lines in a file called
   `relay-public.toml` outside the checkout. The hub holds the signing keys.
   Set the hub, Grok and asker Relay origin to the HTTPS name.

## From the Mac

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
verification and scans all TCP ports on the address nmap selects. Check
both address families from a second network if both are published.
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
The firewall counts new TCP connections per address. The HTTPS allowance
is 20 per second with a burst of 64. One maker's customers behind one
address share that allowance. One busy customer can make the others
wait. Existing connections keep working. The provider layer admits the
same ports. Only the machine counts the connections. DNS uses TCP and
UDP 53, time uses UDP 123 and certificate and package downloads use
TCP 80 and 443. These rules restrict ports. They cannot identify a
repository by name. IPv6 neighbour discovery and control errors keep
the network working.

Relay has 512 MiB of memory and a preallocated 512 MiB filesystem. Its
64 MiB database cap leaves room for the write log and control records.
A full store refuses writes. Investigate disk errors before reopening.
Leave the image, the live database and its side files together. Never
replace them with a snapshot. A separate mount check prevents startup
on an empty directory when the volume fails.

For an upgrade, repeat the build, install and two checks. For one step
back, first confirm the previous release can read the current schema.
Run the following outside a talk. Only the executable moves. The same
live file, WAL and stop counter stay in use. If the schema has changed
incompatibly, fix forward.

```sh
bash "$KIT/owner.sh" "$RELAY" back
bash "$KIT/owner.sh" "$RELAY" check
bash "$KIT/check.sh" "$RELAY"
```

## Hand back

1. Stop everything at the hub and confirm the stop. Disable the asker
   timer. Remove the Relay keys from Grok and the asker. Rotate the
   hub's asker token and remove Relay from the hub settings.
2. Remove DNS and detach the address from clients. Keep SSH available.
   Run `bash "$KIT/remove-key.sh" "$RELAY"` once. It stops both processes,
   removes the data image, certificate store and login key. If interrupted
   before login removal, repeat it. Disconnection can mean the last step
   succeeded.
3. Power off and delete the server, disks, backups and snapshots at the
   provider. Remove any saved SSH key, user data and firewall there, then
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

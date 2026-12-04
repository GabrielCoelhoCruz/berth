#!/usr/bin/env bash
# E2E for the terminal panel and the ssh hand-off, with real OpenSSH.
# Starts a private sshd on 127.0.0.1:2299 (temporary keys), a temporary HOME
# whose ~/.ssh/config has the host `devbox`, and berth in tmux. Needs tmux and
# /usr/sbin/sshd. Exit 0 when every check passes.
#
#   scripts/e2e-tui-ssh.sh                       # from source
#   scripts/e2e-tui-ssh.sh dist/berth-macos-arm64  # a compiled binary
set -u
BERTH=${1:-"bun $PWD/src/cli/main.ts"}
W=$(mktemp -d /tmp/berth-e2e.XXXX)
S=berth-e2e-$$
cleanup() {
  tmux kill-session -t $S 2>/dev/null
  [[ -f $W/sshd.pid ]] && kill $(cat $W/sshd.pid) 2>/dev/null
  rm -rf $W
}
trap cleanup EXIT
trap "exit 1" INT TERM HUP PIPE

ssh-keygen -q -t ed25519 -N "" -f $W/hostkey
ssh-keygen -q -t ed25519 -N "" -f $W/client
cp $W/client.pub $W/authorized_keys
cat > $W/sshd_config <<EOF
Port 2299
ListenAddress 127.0.0.1
HostKey $W/hostkey
AuthorizedKeysFile $W/authorized_keys
PidFile $W/sshd.pid
UsePAM no
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
LogLevel VERBOSE
EOF
if nc -z 127.0.0.1 2299 2>/dev/null; then echo "FAIL port 2299 is in use (an old run?)"; exit 1; fi
/usr/sbin/sshd -f $W/sshd_config -E $W/sshd.log || { echo "FAIL sshd did not start"; exit 1; }

mkdir -p $W/home/.ssh $W/bin
cat > $W/home/.ssh/config <<EOF
Host devbox # a comment, not a host
  HostName 127.0.0.1
  Port 2299
  User $USER
  IdentityFile $W/client
  StrictHostKeyChecking no
  UserKnownHostsFile $W/known_hosts
EOF
# Plain ssh reads the config of the real user, not $HOME. This shim logs what
# berth runs and points ssh at the temporary config.
cat > $W/bin/ssh <<EOF
#!/bin/sh
echo "ssh \$*" >> $W/shim.log
exec /usr/bin/ssh -F $W/home/.ssh/config "\$@"
EOF
chmod +x $W/bin/ssh

failed=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; failed=1; fi; }
screen() { tmux capture-pane -pt "$S"; }
# Wait up to 10 s for a pattern on the screen.
waitfor() { for _ in {1..50}; do screen | grep -qE "$1" && return 0; sleep 0.2; done; return 1; }

tmux new-session -d -s $S -x 120 -y 30 "env HOME=$W/home PATH=$W/bin:$PATH BERTH_FAKE=1 $BERTH"
check "the panel lists devbox from ~/.ssh/config" "waitfor '◇ devbox +ssh'"
tmux send-keys -t $S Down Down
check "devbox is selected" "waitfor '› ◇ devbox'"
tmux send-keys -t $S w
check "w on an ssh host says berth cannot wake it" "waitfor 'devbox is an ssh host: berth cannot wake or stop it'"
tmux send-keys -t $S Enter
sleep 2
tmux send-keys -t $S 'echo E2E-LOGGED-IN-$((40+2))' Enter
check "Enter opens ssh and the remote shell answers" "waitfor '^E2E-LOGGED-IN-42'"
tmux send-keys -t $S exit Enter
check "exit returns to the panel" "waitfor '› ◇ devbox'"
check "berth ran plain ssh devbox" "grep -qx 'ssh devbox' $W/shim.log"
check "sshd accepted one login" "[[ \$(grep -c 'Accepted publickey' $W/sshd.log) == 1 ]]"
exit $failed

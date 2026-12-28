# Shell compatibility layer for coding agents. Sourced before every agent Bash call.
#
# On macOS the agents' "Bash" tool runs zsh, but models write bash. Three differences broke commands
# silently, because the error or the empty value was swallowed by a pipe:
#   1. `grep --include=*.ts` aborts with "no matches found" (zsh rejects a glob without matches).
#   2. `timeout` does not exist on macOS.
#   3. `${PIPESTATUS[0]}` is empty (zsh calls it `pipestatus` and counts from 1), so "exit=$..." checks
#      printed nothing and failing tests looked fine.
# Loaded by the SessionStart hook in .claude/settings.json. Measured by scripts/qaap-agent-evals.

if [ -n "${ZSH_VERSION-}" ]; then
    setopt no_nomatch
    # Keys start at 0 like in bash. The trap runs before each command and sees the previous pipeline.
    typeset -gA PIPESTATUS
    TRAPDEBUG() {
        local -a qaapStatus=("${pipestatus[@]}")
        local qaapIndex
        PIPESTATUS=()
        for (( qaapIndex = 1; qaapIndex <= ${#qaapStatus}; qaapIndex++ )); do
            PIPESTATUS[$(( qaapIndex - 1 ))]=${qaapStatus[qaapIndex]}
        done
    }
fi

if ! command -v timeout >/dev/null 2>&1; then
    if command -v gtimeout >/dev/null 2>&1; then
        timeout() { gtimeout "$@"; }
    else
        # GNU-compatible subset: timeout [-s SIG] [-k DURATION] [--foreground] DURATION COMMAND...
        # Exits 124 on timeout and stops the whole process group, like GNU timeout.
        timeout() {
            perl -e '
                use POSIX qw(:sys_wait_h);
                my ($signal, $killAfter) = ("TERM", 5);
                sub seconds {
                    my ($text) = @_;
                    $text =~ /^(\d*\.?\d+)([smhd]?)$/ or do { print STDERR "timeout: invalid time interval \x27$text\x27\n"; exit 125; };
                    return $1 * { "" => 1, s => 1, m => 60, h => 3600, d => 86400 }->{$2};
                }
                while (@ARGV && $ARGV[0] =~ /^-/) {
                    my $option = shift @ARGV;
                    if ($option =~ /^(?:-s|--signal)$/) { $signal = shift @ARGV; }
                    elsif ($option =~ /^--signal=(.+)$/) { $signal = $1; }
                    elsif ($option =~ /^(?:-k|--kill-after)$/) { $killAfter = seconds(shift @ARGV); }
                    elsif ($option =~ /^--kill-after=(.+)$/) { $killAfter = seconds($1); }
                    elsif ($option eq "--") { last; }
                }
                $signal =~ s/^SIG//;
                my $limit = seconds(shift @ARGV // "");
                @ARGV or do { print STDERR "timeout: missing operand\n"; exit 125; };
                my $child = fork();
                defined $child or exit 125;
                if (!$child) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV; print STDERR "timeout: failed to run command \x27$ARGV[0]\x27: $!\n"; exit 127; }
                for my $name (qw(INT TERM HUP)) { $SIG{$name} = sub { kill $name, -$child; }; }
                my ($start, $timedOut) = (time, 0);
                my $waited = 0;
                while (1) {
                    if (waitpid($child, WNOHANG) == $child) {
                        my $status = $?;
                        exit 124 if $timedOut;
                        exit(($status & 127) ? 128 + ($status & 127) : $status >> 8);
                    }
                    if ($limit > 0 && $waited >= $limit && !$timedOut) { $timedOut = 1; kill $signal, -$child; }
                    if ($timedOut && $waited >= $limit + $killAfter) { kill "KILL", -$child; }
                    select(undef, undef, undef, 0.05);
                    $waited += 0.05;
                }
            ' -- "$@"
        }
    fi
fi

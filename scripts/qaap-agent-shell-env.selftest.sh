#!/bin/sh
# Checks scripts/qaap-agent-shell-env.sh in zsh and bash, with commands copied from the shape agents use.
# Usage: sh scripts/qaap-agent-shell-env.selftest.sh
layer="$(cd "$(dirname "$0")" && pwd)/qaap-agent-shell-env.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work" || exit 1
mkdir -p src && echo 'needle' > src/a.ts
failed=0

# check <shell> <name> <expected> <command>. The command goes through `eval`, like in the agent harness.
check() {
    actual="$("$1" -c 'source "$1" && eval "$2"' "$1" "$layer" "$4" 2>&1)"
    if [ "$actual" = "$3" ]; then
        echo "ok   $1 $2"
    else
        echo "FAIL $1 $2: expected [$3], got [$actual]"
        failed=1
    fi
}

for shell in zsh bash; do
    command -v "$shell" >/dev/null 2>&1 || continue
    check "$shell" 'unquoted include glob' 'src/a.ts:needle' 'grep -r needle --include=*.ts . | sed "s#^\./##"'
    check "$shell" 'glob that matches' 'src/a.ts' 'ls src/*.ts'
    check "$shell" 'PIPESTATUS after a pipe' 'exit=3' '(exit 3) | tail -1; echo "exit=${PIPESTATUS[0]}"'
    check "$shell" 'PIPESTATUS second field' '0 4' 'true | (exit 4); echo "${PIPESTATUS[0]} ${PIPESTATUS[1]}"'
    check "$shell" 'PIPESTATUS success' 'exit=0' 'echo x | cat >/dev/null; echo "exit=${PIPESTATUS[0]}"'
    check "$shell" 'PIPESTATUS after newline' 'exit=1' 'false | tail -1
echo "exit=${PIPESTATUS[0]}"'
    check "$shell" 'PIPESTATUS inside a group' 'exit=2' '{ (exit 2) | cat; echo "exit=${PIPESTATUS[0]}"; }'
    check "$shell" 'plain exit status kept' 'status 5' '(exit 5); echo "status $?"'
    check "$shell" 'and-or lists' 'no' 'false && echo yes || echo no'
    check "$shell" 'loops and functions' '0 1 2 ' 'f() { for i in 0 1 2; do printf "%s " "$i"; done; }; f'
    check "$shell" 'timeout expires' 'exit=124' 'timeout 1 sleep 20; echo "exit=$?"'
    check "$shell" 'timeout passes the exit code' 'exit=7' 'timeout 5 sh -c "exit 7"; echo "exit=$?"'
    check "$shell" 'timeout keeps stdin and output' 'hi' 'echo hi | timeout 5 cat'
    check "$shell" 'timeout with options and unit' 'ok' 'timeout -k 5 1m echo ok'
    check "$shell" 'timeout and PIPESTATUS' 'exit=124' 'timeout 1 sleep 20 | tail -1; echo "exit=${PIPESTATUS[0]}"'
    check "$shell" 'timeout command missing' 'exit=127' 'timeout 5 qaap-no-such-command 2>/dev/null; echo "exit=$?"'
done
exit "$failed"

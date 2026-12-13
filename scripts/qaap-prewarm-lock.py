#!/usr/bin/env python3
"""Fail-closed Docker gates for a Qaap writer-lock blue/green handoff."""

import argparse
import json
import os
import re
import subprocess
import sys
import time

LOCK_ROOT = '/home/theia/.qaap'
LOCK_PREFIX = LOCK_ROOT + '/'
BACKEND = 'src-gen/backend/main.js'
# Tenant backends boot the unbundled entry; the bundle (lib/backend/main.js) is accepted for QAAP_TENANT_BACKEND_ENTRY=bundle.
BACKEND_ENTRIES = (BACKEND, 'lib/backend/main.js')


class GateError(Exception):
    pass


def run(args, timeout=10, input_text=None):
    try:
        return subprocess.run(args, input=input_text, text=True, capture_output=True,
                              timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        # Name the command (never its output) so a loaded host's timeout can be told apart from a missing binary.
        raise GateError(f"command failed or timed out after {timeout}s: {' '.join(str(a) for a in args[:2])} "
                        f"{type(exc).__name__}") from exc


def docker_inspect(cid):
    if not re.fullmatch(r'[0-9a-f]{64}', cid):
        raise GateError('container IDs must be complete 64-character IDs')
    result = run(['docker', 'inspect', cid])
    if result.returncode:
        raise GateError('docker inspect failed')
    try:
        rows = json.loads(result.stdout)
        if len(rows) != 1 or rows[0].get('Id') != cid:
            raise ValueError()
        return rows[0]
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        raise GateError('container identity could not be verified') from exc


def image_inspect(image_id):
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', str(image_id or '')):
        raise GateError('immutable image ID is missing')
    result = run(['docker', 'image', 'inspect', image_id])
    if result.returncode:
        raise GateError('docker image inspect failed')
    try:
        rows = json.loads(result.stdout)
        if len(rows) != 1 or rows[0].get('Id') != image_id:
            raise ValueError()
        labels = (rows[0].get('Config') or {}).get('Labels') or {}
        if labels.get('org.qaap.writer-lock') != '1':
            raise ValueError()
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        raise GateError('immutable image is not marked writer-lock compatible') from exc


def env_map(config):
    output = {}
    for entry in config.get('Env') or []:
        key, sep, value = entry.partition('=')
        if sep:
            output[key] = value
    return output


def lock_config(container):
    cfg = container.get('Config') or {}
    env = env_map(cfg)
    lock = env.get('QAAP_WRITER_LOCK_FILE', '')
    if not lock.startswith(LOCK_PREFIX) or os.path.normpath(lock) != lock:
        raise GateError('lock path is not canonical under Qaap home')
    port = env.get('PORT', '')
    if not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise GateError('configured application port is invalid')
    mounts = container.get('Mounts') or []
    matching = [m for m in mounts if m.get('Destination') == LOCK_ROOT]
    if len(matching) != 1:
        raise GateError('expected exactly one Qaap data mount')
    mount = matching[0]
    if mount.get('Type') == 'bind':
        source = mount.get('Source', '')
        if not source.startswith('/') or os.path.normpath(source) != source or mount.get('RW') is not True:
            raise GateError('Qaap data bind must be an identified local writable path')
    elif mount.get('Type') == 'volume':
        if not mount.get('Name') or mount.get('Driver') != 'local' or mount.get('RW') is not True:
            raise GateError('Qaap data volume must be named and use local driver')
        result = run(['docker', 'volume', 'inspect', mount['Name']])
        if result.returncode:
            raise GateError('Docker volume identity could not be verified')
        try:
            volumes = json.loads(result.stdout)
            if len(volumes) != 1 or volumes[0].get('Name') != mount['Name'] or volumes[0].get('Driver') != 'local' or volumes[0].get('Options') not in (None, {}):
                raise ValueError()
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise GateError('remote or unverified Docker volume is not allowed') from exc
    else:
        raise GateError('Qaap data mount type is unsupported')
    for other in mounts:
        if other.get('Destination', '').startswith(LOCK_ROOT + '/'):
            raise GateError('nested mount overrides the Qaap data mount')
    image = container.get('Image')
    if not cfg.get('Image') or not image:
        raise GateError('image identity is missing')
    return lock, mount, image, int(port)


def linux_fdinfo_has_write_flock(fdinfo):
    # Linux emits "lock:\t1: FLOCK ADVISORY WRITE ..."; tolerate real whitespace.
    return re.search(r'^\s*lock:\s*[0-9]+:\s*FLOCK\s+ADVISORY\s+WRITE\b', fdinfo, re.M) is not None


def validate_process_rows(rows, inode, waiter=False, port=None):
    """Rows are from the Linux /proc fixture/probe. Exact target and process matter."""
    for row in rows:
        if row.get('inode') != inode or row.get('regular') is not True:
            continue
        cmd = row.get('cmdline', [])
        if not cmd or os.path.basename(cmd[0]) != 'node' or not any(entry in cmd for entry in BACKEND_ENTRIES):
            continue
        if port is not None and '--port=' + str(port) not in cmd:
            continue
        if waiter:
            if row.get('direct_flock_waiter') is True:
                return True
        elif linux_fdinfo_has_write_flock(row.get('fdinfo', '')):
            return True
    return False


PROC_PROBE_CODE = r'''import glob,json,os,stat,sys
root,lock_path=sys.argv[1:3]
rows=[]
def read_cmd(proc):
 raw=open(proc+'/cmdline','rb').read().decode(errors='strict').rstrip('\0')
 return raw.split('\0') if raw else []
def read_ppid(proc):
 return open(proc+'/stat').read().split(') ',1)[1].split()[1]
def lock_fd(proc, fd, lock_path):
 path=proc+'/fd/'+fd
 try:
  if os.readlink(path)!=lock_path: return None
  before=os.stat(path)
  if not stat.S_ISREG(before.st_mode): return None
  info=open(proc+'/fdinfo/'+fd).read()
  after=os.stat(path)
  if (before.st_dev,before.st_ino,before.st_mode)!=(after.st_dev,after.st_ino,after.st_mode) or os.readlink(path)!=lock_path: return None
  return str(after.st_dev)+':'+str(after.st_ino),info
 except (OSError,ValueError): return None
for p in glob.glob(root+'/[0-9]*'):
 try:
  pid=p.rsplit('/',1)[1]; cmd=read_cmd(p)
  if not cmd or os.path.basename(cmd[0])!='node' or ('src-gen/backend/main.js' not in cmd and 'lib/backend/main.js' not in cmd): continue
  # Only descriptors whose symlink target is this exact configured lock are inspected.
  ppid=read_ppid(p)
  parent_fds=[]
  for fd in glob.glob(p+'/fd/[0-9]*'):
   n=fd.rsplit('/',1)[1]; evidence=lock_fd(p,n,lock_path)
   if evidence:
    inode,info=evidence; parent_fds.append((n,inode,info))
    rows.append({'pid':pid,'fd':n,'inode':inode,'regular':True,'fdinfo':info,'cmdline':cmd,'direct_flock_waiter':False})
  for child in glob.glob(root+'/[0-9]*'):
   try:
    child_pid=child.rsplit('/',1)[1]; cc=read_cmd(child)
    if read_ppid(child)!=pid or not cc or os.path.basename(cc[0])!='flock' or len(cc)!=5 or cc[1]!='-x' or cc[2]!='-w' or not cc[3].isdecimal() or cc[4]!='3': continue
    child_evidence=lock_fd(child,'3',lock_path)
    if not child_evidence: continue
    inode,_=child_evidence
    parent_fd=next((item for item in parent_fds if item[1]==inode),None)
    if parent_fd is not None:
     rows.append({'pid':pid,'fd':parent_fd[0],'inode':inode,'regular':True,'fdinfo':parent_fd[2],'cmdline':cmd,'direct_flock_waiter':True})
   except (OSError,UnicodeError,IndexError): continue
 except (OSError,UnicodeError,IndexError): continue
print(json.dumps(rows))'''

def proc_probe_command(lock_path):
    return ['python3', '-c', PROC_PROBE_CODE, '/proc', lock_path]


def proc_evidence(cid, lock, timeout):
    result = run(['docker', 'exec', cid, *proc_probe_command(lock)], timeout=timeout)
    if result.returncode:
        raise GateError('process lock evidence unavailable')
    try:
        rows = json.loads(result.stdout)
        if not isinstance(rows, list):
            raise ValueError()
        return rows
    except (ValueError, json.JSONDecodeError) as exc:
        raise GateError('process lock evidence is unreadable') from exc


def path_inode(cid, lock, timeout):
    # lstat every component: neither symlinks nor component substitutions are accepted.
    code = ('import os,stat,sys; p=sys.argv[1]; parts=p.split("/")[1:]; cur=""; '
            'exec("for x in parts:\\n cur += \'/\'+x\\n s=os.lstat(cur)\\n if stat.S_ISLNK(s.st_mode): raise SystemExit(4)"); '
            'stat.S_ISREG(os.lstat(p).st_mode) or (_ for _ in ()).throw(SystemExit(4)); s=os.stat(p); print(str(s.st_dev)+":"+str(s.st_ino))')
    result = run(['docker', 'exec', cid, 'python3', '-c', code, lock], timeout=timeout)
    if result.returncode or not re.fullmatch(r'[0-9]+:[0-9]+\n?', result.stdout):
        raise GateError('canonical lock path could not be proven regular and link-free')
    return result.stdout.strip()


def image_path_inode(image, mount_spec, lock, timeout):
    code = ('import os,stat,sys; p=sys.argv[1]; parts=p.split("/")[1:]; cur=""; '
            'exec("for x in parts:\\n cur += \'/\'+x\\n s=os.lstat(cur)\\n if stat.S_ISLNK(s.st_mode): raise SystemExit(4)"); '
            'stat.S_ISREG(os.lstat(p).st_mode) or (_ for _ in ()).throw(SystemExit(4)); s=os.stat(p); print(str(s.st_dev)+":"+str(s.st_ino))')
    result = run(['docker', 'run', '--rm', '--network', 'none', '--mount',
                  mount_spec + ',dst=' + LOCK_ROOT + ',readonly',
                  '--entrypoint', 'python3', image, '-c', code, lock], timeout=timeout)
    if result.returncode or not re.fullmatch(r'[0-9]+:[0-9]+\n?', result.stdout):
        raise GateError('isolated candidate path probe failed')
    return result.stdout.strip()


def listening(cid, port, timeout):
    # Positive kernel LISTEN evidence from both address families; unreadable proc fails closed.
    code = LISTEN_PROBE_CODE
    result = run(['docker', 'exec', cid, 'python3', '-c', code, str(port)], timeout=timeout)
    if result.returncode:
        raise GateError('candidate port state could not be proven')
    if result.stdout.strip() not in ('LISTEN', 'CLOSED'):
        raise GateError('candidate port evidence is invalid')
    return result.stdout.strip() == 'LISTEN'


LISTEN_PROBE_CODE = r'''import re,sys
port=int(sys.argv[1]); wanted='%04X'%port; found=False
for path in ('/proc/net/tcp','/proc/net/tcp6'):
 lines=open(path).read().splitlines()
 if not lines: raise SystemExit('missing proc header: '+path)
 header=lines[0].split()
 if len(header)<4 or header[0]!='sl' or header[1]!='local_address' or header[2] not in ('rem_address','remote_address') or header[3]!='st':
  raise SystemExit('invalid proc header: '+path)
 address_length=8 if path.endswith('/tcp') else 32
 for line in lines[1:]:
  fields=line.split()
  if len(fields)<4: raise SystemExit('incomplete proc row: '+path)
  address,sep,local_port=fields[1].rpartition(':')
  if not sep or len(address)!=address_length or not re.fullmatch(r'[0-9A-Fa-f]+',address) or not re.fullmatch(r'[0-9A-Fa-f]{4}',local_port) or not re.fullmatch(r'[0-9A-Fa-f]{2}',fields[3]):
   raise SystemExit('invalid proc row: '+path)
  if local_port.upper()==wanted and fields[3].upper()=='0A': found=True
print('LISTEN' if found else 'CLOSED')
'''


def validate_pair(a, c):
    al, am, ai, ap = lock_config(a)
    cl, cm, ci, cp = lock_config(c)
    if al != cl or ap != cp:
        raise GateError('lock path or configured application ports differ')
    if am.get('Type') != cm.get('Type'):
        raise GateError('Qaap mount types differ')
    if am.get('Type') == 'bind' and am.get('Source') != cm.get('Source'):
        raise GateError('Qaap data bind sources differ')
    if am.get('Type') == 'volume' and am.get('Name') != cm.get('Name'):
        raise GateError('Qaap data volume names differ')
    image_inspect(ai); image_inspect(ci)
    return al, ap


def require_distinct_ids(active_id, candidate_id):
    if not re.fullmatch(r'[0-9a-f]{64}', active_id or '') or not re.fullmatch(r'[0-9a-f]{64}', candidate_id or ''):
        raise GateError('container IDs must be complete 64-character IDs')
    if active_id == candidate_id:
        raise GateError('active and candidate container IDs must differ')


def require_running(container, label):
    if container.get('State', {}).get('Running') is not True or container.get('State', {}).get('Status') != 'running':
        raise GateError(label + ' container must be running')


def image_schema_version(image, timeout):
    code = ('import pathlib,re; data=pathlib.Path("/app/qaap-sqlite-schema-version").read_bytes(); '
            're.fullmatch(rb"[0-9]+\\n?", data) or (_ for _ in ()).throw(ValueError()); '
            'print(data.decode("ascii"), end="")')
    result = run(['docker', 'run', '--rm', '--network', 'none', '--read-only',
                  '--entrypoint', 'python3', image, '-c', code], timeout=timeout)
    if result.returncode or not re.fullmatch(r'[0-9]+\n?', result.stdout):
        raise GateError('immutable image SQLite schema version is missing or malformed')
    return result.stdout


def require_same_schema(active_image, candidate_image, timeout):
    if image_schema_version(active_image, timeout) != image_schema_version(candidate_image, timeout):
        raise GateError('immutable images have different SQLite schema versions')


def active_locked(cid, lock, port, timeout):
    inode = path_inode(cid, lock, timeout)
    if not validate_process_rows(proc_evidence(cid, lock, timeout), inode, port=port):
        raise GateError('active backend does not hold FLOCK WRITE on the canonical lock file')
    return inode


def compatible(active_id, candidate_id, timeout):
    require_distinct_ids(active_id, candidate_id)
    active, candidate = docker_inspect(active_id), docker_inspect(candidate_id)
    if active.get('State', {}).get('Running') is not True or candidate.get('State', {}).get('Running') is not False or candidate.get('State', {}).get('Status') != 'created' or candidate.get('State', {}).get('StartedAt') not in ('', '0001-01-01T00:00:00Z'):
        raise GateError('active must run and candidate must remain stopped')
    require_running(active, 'active')
    lock, port = validate_pair(active, candidate)
    candidate_lock, candidate_mount, candidate_image, _ = lock_config(candidate)
    active_inode = active_locked(active_id, lock, port, timeout)
    require_same_schema(active['Image'], candidate_image, timeout)
    mount_spec = ('type=bind,src=' + candidate_mount['Source'] if candidate_mount.get('Type') == 'bind'
                  else 'type=volume,src=' + candidate_mount['Name'])
    candidate_inode = image_path_inode(candidate_image, mount_spec, lock, timeout)
    if candidate_inode != active_inode:
        raise GateError('candidate does not see the same lock inode')
    # Probe immutable image label by ID above; never start the candidate here.


def handoff(active_id, candidate_id, timeout):
    require_distinct_ids(active_id, candidate_id)
    deadline = time.monotonic() + timeout
    schema_pair = None
    while True:
        if time.monotonic() >= deadline:
            raise GateError('timed out waiting for candidate lock wait and closed candidate port evidence')
        active, candidate = docker_inspect(active_id), docker_inspect(candidate_id)
        require_running(active, 'active')
        require_running(candidate, 'candidate')
        lock, port = validate_pair(active, candidate)
        pair = (active['Image'], candidate['Image'])
        if pair != schema_pair:
            require_same_schema(pair[0], pair[1], min(5, max(1, int(deadline-time.monotonic()))))
            schema_pair = pair
        a_inode = active_locked(active_id, lock, port, min(5, max(1, int(deadline-time.monotonic()))))
        b_inode = path_inode(candidate_id, lock, min(5, max(1, int(deadline-time.monotonic()))))
        if a_inode != b_inode:
            raise GateError('containers do not identify the same canonical lock file')
        a_rows = proc_evidence(active_id, lock, min(5, max(1, int(deadline-time.monotonic()))))
        if not validate_process_rows(a_rows, a_inode, port=port):
            raise GateError('active backend lock was lost during handoff')
        if not listening(active_id, port, min(5, max(1, int(deadline-time.monotonic())))):
            raise GateError('active application port is not listening')
        if listening(candidate_id, port, min(5, max(1, int(deadline-time.monotonic())))):
            raise GateError('candidate port is already open while active owns the lock')
        c_rows = proc_evidence(candidate_id, lock, min(5, max(1, int(deadline-time.monotonic()))))
        if validate_process_rows(c_rows, b_inode, waiter=True, port=port):
            if time.monotonic() >= deadline:
                raise GateError('timed out waiting for candidate lock wait and closed candidate port evidence')
            return
        if time.monotonic() >= deadline:
            raise GateError('timed out waiting for candidate lock wait and closed candidate port evidence')
        remaining = deadline-time.monotonic()
        if remaining <= 0:
            raise GateError('timed out waiting for candidate lock wait and closed candidate port evidence')
        time.sleep(min(0.25, remaining))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('compatible', 'handoff'))
    parser.add_argument('active_id')
    parser.add_argument('candidate_id')
    parser.add_argument('--timeout', type=int, default=20)
    args = parser.parse_args()
    if not 1 <= args.timeout <= 120:
        parser.error('--timeout must be between 1 and 120 seconds')
    try:
        (compatible if args.mode == 'compatible' else handoff)(args.active_id, args.candidate_id, args.timeout)
        print('prewarm lock gate passed')
        return 0
    except GateError as exc:
        print('prewarm lock gate refused: ' + str(exc), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())

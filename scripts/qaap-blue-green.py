#!/usr/bin/env python3
"""Isolated, reversible Caddy cutover for stateless candidate containers.

This intentionally does not integrate with qaap-vps-update.sh. Candidate containers have
no mounts, no published host ports, and no Docker socket.
"""
from collections.abc import Mapping
import fcntl
import hashlib
import hmac
import json
import os
import pathlib
import re
import signal
import secrets
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid


class DeployError(RuntimeError):
    pass


# Partial runner-task fencing is available only in the isolated rehearsal. Do not
# enable retirement until all admission sources and tenant generations are fenced.
RETIREMENT_ADMISSION_FENCING_AVAILABLE = False


def interrupted(signum: int, _frame: object) -> None:
    raise KeyboardInterrupt(f'received signal {signum}')


def required(name: str) -> str:
    value = os.environ.get(name, '').strip()
    if not value:
        raise DeployError(f'{name} is required')
    return value


def rehearsal_oauth_args(env: Mapping[str, str] = os.environ) -> list[str]:
    """Supply inert OAuth config only to the explicitly isolated rehearsal candidate."""
    if env.get('QAAP_BG_REHEARSAL') != '1':
        return []
    return [
        '--env', 'QAAP_GITHUB_CLIENT_ID=qaap-blue-green-smoke',
        '--env', 'QAAP_GITHUB_CLIENT_SECRET=not-a-real-secret',
        '--env', 'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:4874',
        # This candidate has no host port and only joins an internal network. Local single-user
        # auth lets the rehearsal exercise the real conversation API without a GitHub session.
        '--env', 'NODE_ENV=development',
        '--env', 'QAAP_CLOUD_MODE=local',
        '--env', 'QAAP_SKIP_AUTH=true',
    ]


def rehearse_backend_admission(container: str, port: int, generation: str, build: str,
                               token: str, caddy: str, listen: str) -> None:
    """Exercise the candidate's real fence and conversation HTTP routes using disposable state."""
    script = r"""const http=require('http');let raw='';process.stdin.setEncoding('utf8');
process.stdin.on('data',x=>raw+=x);process.stdin.on('end',async()=>{let agent;let stage='input';let observedStatus='none';let observedResult;try{
const p=JSON.parse(raw);agent=new http.Agent({keepAlive:true,maxSockets:1});
const request=(host,port,path,body,token)=>new Promise((resolve,reject)=>{
 stage=path==='/qaap/api/agent-conversations'?'agent-conversations-collection'
  :path.startsWith('/qaap/api/agent-conversations/')
   ?(path.endsWith('/messages')?'agent-conversation-messages':'agent-conversation-detail')
   :path.startsWith('/qaap/internal/deploy/')?path.slice('/qaap/internal/deploy/'.length):'other-request';
 observedStatus='none';
 const data=body===undefined?undefined:Buffer.from(JSON.stringify(body));
 const headers={};if(data){headers['content-type']='application/json';headers['content-length']=String(data.length);}
 if(token)headers['x-qaap-admission-token']=token;
 const req=http.request({host,port,path,method:data?'POST':'GET',headers,agent},res=>{
  const socket=res.socket;
  if(!socket){reject(new Error('HTTP response socket was unavailable'));return;}
  const socketId=`${socket.localPort}:${socket.remotePort}`;
  let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);
  res.on('end',()=>{observedStatus=String(res.statusCode);resolve({status:res.statusCode,body:text,socket:socketId});});
 });req.on('error',reject);if(data)req.write(data);req.end();
});
const assertCode=(ok,code,obtained)=>{if(!ok){stage='assert:'+code;if(obtained!==undefined)observedResult=obtained;throw new Error('BG_REHEARSAL_ASSERT:'+code);}};
const decode=r=>{try{return JSON.parse(r.body);}catch{return {};}};
const safeReason=r=>{
 const body=decode(r),text=String(body.error||body.code||'no response detail').toLowerCase();
 if(/auth|session|login/.test(text))return 'authentication';
 if(/harness|agent|qaiq/.test(text))return 'agent-preflight';
 if(/workspace|cwd|project|repository/.test(text))return 'workspace-resolution';
 if(/admission|closed|draining/.test(text))return 'admission-closed';
 if(body.code&&/^[a-z0-9_-]{1,60}$/i.test(body.code))return body.code;
 return 'other';
};
const operationId=p.operationId;
const otherOperation=p.otherOperationId;
const fence=(fenced,op=operationId,extra={})=>({build:p.build,generation:p.generation,operationId:op,fenced,...extra});
const deniedNoToken=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true));
assertCode(deniedNoToken.status===404,'fence-no-token-hidden');
const deniedWrongToken=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true),'wrong-token');
assertCode(deniedWrongToken.status===404,'fence-wrong-token-hidden');
const wrongGeneration=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true,operationId,{generation:'stale-generation'}),p.token);
assertCode(wrongGeneration.status===409,'fence-stale-generation-rejected');
const conversationPath='/qaap/api/agent-conversations';
const cwd='/workspace/repos/users/_dev/qaap-bg-admission/rehearsal';
const create=(clientRequestId,agent='qaiq')=>({cwd,agent,clientRequestId});
const turnPath=id=>conversationPath+'/'+encodeURIComponent(id)+'/messages';
const getConversation=id=>request('127.0.0.1',p.port,conversationPath+'/'+encodeURIComponent(id));
const waitFor=async(predicate,label)=>{stage='wait:'+label;const deadline=Date.now()+15000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,50));}throw new Error('timed out');};
const persistenceReady=evidence=>{if(!evidence||typeof evidence!=='object'||Array.isArray(evidence))return false;const state=evidence.persistence;if(!state||typeof state!=='object'||Array.isArray(state))return false;return state.rowsReady===true&&state.storageUnavailable===false&&state.writeFailed===false&&state.debouncePending===false&&state.queuedWrites===0&&state.unsavedRows===0&&state.streamingConversations===0&&state.pending===false;};
const waitForSuccessfulTurn=async(conversationId,expectedTurns,label)=>{let last={};await waitFor(async()=>{const activityResult=await request('127.0.0.1',p.port,'/qaap/internal/deploy/drain-status');const turnResult=await getConversation(conversationId);const activity=activityResult.status===200?decode(activityResult):{};const conversation=turnResult.status===200?decode(turnResult):{};const messages=Array.isArray(conversation.messages)?conversation.messages:[];let sequenceMatches=messages.length<=expectedTurns.length*2;let taskStates=[];for(let i=0;i<messages.length&&sequenceMatches;i++){const message=messages[i],turnIndex=Math.floor(i/2);if(i%2===0){const expected=expectedTurns[turnIndex];sequenceMatches=message.role==='user'&&expected!==undefined&&(message.clientMessageId===expected.clientMessageId||(!message.clientMessageId&&message.id===expected.userMessageId));taskStates[turnIndex]=message.turnVerdict?.taskState||'pending';}else{const expected=expectedTurns[turnIndex];sequenceMatches=message.role==='agent'&&expected!==undefined&&typeof message.content==='string'&&message.content.trim()===expected.reply&&taskStates[turnIndex]==='completed';}}const completeSequence=sequenceMatches&&messages.length===expectedTurns.length*2&&taskStates.length===expectedTurns.length&&taskStates.every(state=>state==='completed');const persistence=persistenceReady(activity.drainEvidence);last={activityHttp:activityResult.status,activeTurns:Number.isInteger(activity.activeTurns)?activity.activeTurns:'invalid',conversationHttp:turnResult.status,conversationStatus:['idle','streaming','failed'].includes(conversation.status)?conversation.status:'unknown',messageCount:messages.length,expectedTurns:expectedTurns.length,userTaskStates:taskStates,sequenceMatches,completeSequence,persistence};observedResult=JSON.stringify(last);return last.activityHttp===200&&last.activeTurns===0&&last.conversationHttp===200&&last.conversationStatus==='idle'&&last.completeSequence&&last.persistence;},label);};
const key='qaap-bg-'+p.generation.replace(/[^A-Za-z0-9]/g,'');
const startFile='/tmp/'+key+'-started',releaseFile='/tmp/'+key+'-release',runFile='/tmp/'+key+'-runs';
const fs=require('fs');
const before=await request('127.0.0.1',p.port,conversationPath,create('blue-green-before-'+p.generation,'shell'));
assertCode(before.status===201,'conversation-create-before-fence');
const beforeConv=decode(before);
assertCode(beforeConv.status==='idle'&&Array.isArray(beforeConv.messages)&&beforeConv.messages.length===0,
 'pre-fence-conversation-dto');
assertCode(typeof beforeConv.id==='string'&&beforeConv.id.length>0,'pre-fence-conversation-id');
const firstCommand=`printf 'first\\n' >> ${runFile}; touch ${startFile}; while [ ! -f ${releaseFile} ]; do sleep 0.05; done; printf 'deterministic local rehearsal reply\\n'`;
const firstMessageId='blue-green-active-turn-'+p.generation;
const firstTurn=await request('127.0.0.1',p.port,turnPath(beforeConv.id),{
 content:firstCommand,agent:'shell',clientMessageId:firstMessageId,
});
assertCode(firstTurn.status===202,'active-turn-accepted');
const firstAcceptedUser=decode(firstTurn).messages?.find(message=>message.role==='user'&&message.clientMessageId===firstMessageId);
await waitFor(async()=>fs.existsSync(startFile),'deterministic provider double to start');
const close=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true),p.token);
assertCode(close.status===200&&decode(close).fenced===true,'fence-owner-close');
const activeStatus=await request('127.0.0.1',p.port,'/qaap/internal/deploy/drain-status');
assertCode(activeStatus.status===200&&decode(activeStatus).activeTurns===1,'active-turn-counted-once');
const idempotentClose=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true),p.token);
assertCode(idempotentClose.status===200&&decode(idempotentClose).operationId===operationId,'fence-close-idempotent');
const competing=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(true,otherOperation),p.token);
assertCode(competing.status===409,'fence-competing-owner-rejected');
const wrongRollback=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(false,otherOperation),p.token);
assertCode(wrongRollback.status===409,'fence-non-owner-rollback-rejected');
const throughProxy=await request(p.caddy,p.listen,'/qaap/internal/deploy/admission-fence',fence(false),p.token);
assertCode(throughProxy.status===404,'fence-route-not-proxied');
const priorRetry=await request('127.0.0.1',p.port,conversationPath,create('blue-green-before-'+p.generation,'shell'));
assertCode(priorRetry.status===201&&decode(priorRetry).id===beforeConv.id,'accepted-create-idempotent-while-fenced');
const rejectedMessageId='blue-green-message-during-'+p.generation;
const rejectedMessage=await request('127.0.0.1',p.port,turnPath(beforeConv.id),{
 content:'printf forbidden\\n',agent:'shell',clientMessageId:rejectedMessageId,
});
assertCode(rejectedMessage.status===400&&safeReason(rejectedMessage)==='admission-closed'
 &&/did not accept|not saved/i.test(decode(rejectedMessage).error||''),
 'rejected-message-not-accepted');
const duringTurn=await getConversation(beforeConv.id);
const activeConversation=decode(duringTurn);
assertCode(duringTurn.status===200&&activeConversation.status==='streaming'
 &&Array.isArray(activeConversation.messages)&&activeConversation.messages.length===1
 &&activeConversation.messages[0].role==='user'&&activeConversation.messages[0].content===firstCommand
 &&!JSON.stringify(activeConversation).includes(rejectedMessageId),
 'rejected-message-mutated-active-conversation');
const rejectedKey='blue-green-during-'+p.generation;
const during=await request('127.0.0.1',p.port,conversationPath,create(rejectedKey));
assertCode(during.status===400&&safeReason(during)==='admission-closed'
 &&/did not accept|not saved/i.test(decode(during).error||''),
 'rejected-create-not-accepted');
const listedDuring=await request('127.0.0.1',p.port,conversationPath);
const rowsDuring=decode(listedDuring).conversations;
assertCode(listedDuring.status===200&&Array.isArray(rowsDuring)&&rowsDuring.length===1&&rowsDuring[0].id===beforeConv.id,
 'rejected-create-not-persisted');
const status=await request('127.0.0.1',p.port,'/qaap/internal/deploy/drain-status');
assertCode(status.status===200&&decode(status).admissionFence===true&&decode(status).fenceOperation===operationId,
 'fence-reported-with-owner');
const reopen=await request('127.0.0.1',p.port,'/qaap/internal/deploy/admission-fence',fence(false),p.token);
assertCode(reopen.status===200&&decode(reopen).fenced===false,'fence-owner-rollback');
const after=await request('127.0.0.1',p.port,conversationPath,create(rejectedKey));
assertCode(after.status===201,'rejected-create-retryable-after-rollback');
const afterConv=decode(after);
assertCode(typeof afterConv.id==='string'&&afterConv.id.length>0&&afterConv.status==='idle'
 &&Array.isArray(afterConv.messages)&&afterConv.messages.length===0,'retry-create-conversation-dto');
const afterRetry=await request('127.0.0.1',p.port,conversationPath,create(rejectedKey));
assertCode(afterRetry.status===201&&decode(afterRetry).id===afterConv.id,'accepted-create-idempotent-after-rollback');
const listedAfter=await request('127.0.0.1',p.port,conversationPath);
const rowsAfter=decode(listedAfter).conversations;
assertCode(listedAfter.status===200&&Array.isArray(rowsAfter)&&rowsAfter.length===2,
 'conversation-count-after-retry');
const rowsById=new Map(rowsAfter.map(row=>[row.id,row]));
assertCode(rowsById.size===2&&rowsById.has(beforeConv.id)&&rowsById.has(afterConv.id),
 'accepted-conversation-identifiers-mismatch');
assertCode(rowsById.get(beforeConv.id).status==='streaming'
 &&rowsById.get(afterConv.id).status==='idle',
 'accepted-conversation-status-mismatch');
const finalStatus=await request('127.0.0.1',p.port,'/qaap/internal/deploy/drain-status');
assertCode(finalStatus.status===200&&decode(finalStatus).admissionFence===false,'fence-open-after-rollback');
fs.writeFileSync(releaseFile,'release');
await waitForSuccessfulTurn(beforeConv.id,[{clientMessageId:firstMessageId,userMessageId:firstAcceptedUser?.id,reply:'deterministic local rehearsal reply'}],'active app turn completion and persistence');
const completedTurn=await getConversation(beforeConv.id);
const completedMessages=decode(completedTurn).messages||[];
assertCode(completedTurn.status===200,'completed-turn-detail-http');
assertCode(decode(completedTurn).status==='idle','completed-turn-status-idle');
assertCode(Array.isArray(decode(completedTurn).messages),'completed-turn-messages-array');
assertCode(completedMessages.length===2,'completed-turn-message-count-two');
assertCode(completedMessages.filter(message=>message.role==='user').length===1,'completed-turn-user-message-count-one');
assertCode(completedMessages.filter(message=>message.role==='agent').length===1,'completed-turn-agent-message-count-one');
const retryCommand=`printf 'retry\\n' >> ${runFile}; printf 'deterministic retry reply\\n'`;
const retryBody={content:retryCommand,agent:'shell',clientMessageId:rejectedMessageId};
const retryMessage=await request('127.0.0.1',p.port,turnPath(beforeConv.id),retryBody);
assertCode(retryMessage.status===202,'rejected-message-retryable-after-rollback');
const retryAcceptedUser=decode(retryMessage).messages?.find(message=>message.role==='user'&&message.clientMessageId===rejectedMessageId);
const duplicateRetry=await request('127.0.0.1',p.port,turnPath(beforeConv.id),retryBody);
assertCode(duplicateRetry.status===202,'retried-message-idempotent');
await waitForSuccessfulTurn(beforeConv.id,[{clientMessageId:firstMessageId,userMessageId:firstAcceptedUser?.id,reply:'deterministic local rehearsal reply'},{clientMessageId:rejectedMessageId,userMessageId:retryAcceptedUser?.id,reply:'deterministic retry reply'}],'retried turn completion and persistence');
const readProviderRuns=(file,marker)=>{
 const contents=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
 if(!contents)return 0;
 const lines=contents.split(/\r?\n/);
 if(lines.at(-1)==='')lines.pop();
 if(lines.some(line=>line!=='first'&&line!=='retry')){
  stage='assert:provider-run-marker-malformed';
  observedResult='invalid-line-count='+lines.length;
  throw new Error('BG_REHEARSAL_ASSERT:provider-run-marker-malformed');
 }
 return lines.filter(line=>line===marker).length;
};
const activeProviderRuns=readProviderRuns(runFile,'first');
assertCode(activeProviderRuns===1,'active-provider-command-executed-once','count='+activeProviderRuns);
const retriedProviderRuns=readProviderRuns(runFile,'retry');
assertCode(retriedProviderRuns===1,'retried-provider-command-executed-once','count='+retriedProviderRuns);
assertCode(before.socket===firstTurn.socket&&firstTurn.socket===close.socket&&close.socket===priorRetry.socket
 &&priorRetry.socket===during.socket&&during.socket===after.socket&&after.socket===afterRetry.socket,
 'conversation-route-reuses-persistent-connection');
agent.destroy();process.stdout.write(JSON.stringify({ok:true,conversations:rowsAfter.length,persistent:true,turns:1,
 activeTurnCountedOnce:true,rejectedMessageUnpersisted:true,turnCompletedOnce:true,retryExecutedOnce:true}));
}catch(error){agent?.destroy();const name=error&&typeof error.name==='string'&&/^[A-Za-z]+$/.test(error.name)?error.name:'Error';const raw=String(error&&error.message||'');const safeMessage=raw.startsWith('BG_REHEARSAL_ASSERT:')?raw.slice('BG_REHEARSAL_ASSERT:'.length):(/timed out/.test(raw)?'timeout':'request-failed');process.stderr.write(JSON.stringify({diagnostic:'backend-admission-rehearsal',stage,errorType:name,expected:safeMessage,obtained:observedResult||`HTTP ${observedStatus}`}));process.exitCode=1;}});"""
    payload = json.dumps({'port': port, 'generation': generation, 'build': build,
                          'token': token, 'caddy': caddy, 'listen': int(listen),
                          'operationId': str(uuid.uuid4()), 'otherOperationId': str(uuid.uuid4())})
    try:
        result = subprocess.run(['docker', 'exec', '-i', container, 'node', '-e', script],
                                input=payload, check=False, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=60)
    except subprocess.TimeoutExpired as error:
        raise DeployError('real backend admission rehearsal timed out') from error
    if result.returncode:
        try:
            diagnostic = json.loads(result.stderr or '')
        except json.JSONDecodeError:
            diagnostic = None
        detail = (f"stage={diagnostic.get('stage', 'unknown')}; type={diagnostic.get('errorType', 'Error')}; "
                  f"expected={diagnostic.get('expected', 'unknown')}; obtained={diagnostic.get('obtained', 'unknown')}") \
            if isinstance(diagnostic, dict) else 'diagnostic unavailable (invalid child output)'
        raise DeployError(f'real backend admission rehearsal failed: {detail}')
    try:
        evidence = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise DeployError('real backend admission rehearsal returned malformed evidence') from error
    expected = {'ok': True, 'conversations': 2, 'persistent': True, 'turns': 1,
                'activeTurnCountedOnce': True, 'rejectedMessageUnpersisted': True,
                'turnCompletedOnce': True, 'retryExecutedOnce': True}
    if evidence != expected:
        raise DeployError('real backend admission rehearsal returned incomplete evidence')


def run(*args: str, capture: bool = True, timeout: float = 60.0) -> str:
    try:
        result = subprocess.run(args, check=False, text=True, stdout=subprocess.PIPE if capture else None,
                                stderr=subprocess.PIPE if capture else None, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise DeployError(f'command timed out after {timeout:g}s: {args[0]}') from error
    if result.returncode:
        message = (result.stderr or '').strip()
        safe_args = []
        for arg in args:
            if arg.startswith('QAAP_BG_ADMISSION_TOKEN='):
                token = arg.split('=', 1)[1]
                message = message.replace(token, '<redacted>')
                safe_args.append('QAAP_BG_ADMISSION_TOKEN=<redacted>')
            else:
                safe_args.append(arg)
        raise DeployError(f"command failed ({result.returncode}): {' '.join(safe_args)}: {message}")
    return (result.stdout or '').strip()


def http_json(url: str, timeout: float = 2.0) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        if response.status != 200:
            raise DeployError(f'{url} returned HTTP {response.status}')
        return json.loads(response.read())


def atomic_json(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        directory_fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def caddy_reload(config: pathlib.Path, container: str) -> None:
    # Validate the staged full configuration before changing the running proxy.
    run('docker', 'exec', container, 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile',
        '--adapter', 'caddyfile')
    # Reload is graceful and leaves Caddy's process and established streams alive.
    run('docker', 'exec', container, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile',
        '--adapter', 'caddyfile')


MANAGED_ROUTE_MARKER = '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM'


def replace_managed_upstream(path: pathlib.Path, upstream: str, expected_current: str) -> None:
    """Change only the marked proxy destination; reject drift and ambiguous ownership."""
    if not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', upstream):
        raise DeployError('managed Caddy upstream must be a DNS name or IPv4 address and port')
    source = path.read_text()
    if source.count(MANAGED_ROUTE_MARKER) != 1:
        raise DeployError('Caddy managed route marker is missing or ambiguous')
    lines = source.splitlines(keepends=True)
    marker_indices = [i for i, line in enumerate(lines) if line.strip() == MANAGED_ROUTE_MARKER]
    index = marker_indices[0] + 1
    while index < len(lines) and not lines[index].strip():
        index += 1
    if index == len(lines):
        raise DeployError('Caddy managed route destination is missing')
    match = re.fullmatch(r'(\s*reverse_proxy\s+)([^\s]+)(\s*\{\s*(?:\r?\n)?)', lines[index])
    actual_current = match.group(2) if match else ''
    template_default = actual_current == 'theia:{$THEIA_PORT:4873}' and expected_current == 'theia:4873'
    if not match or (actual_current != expected_current and not template_default):
        raise DeployError('Caddy managed route drifted or points at an unexpected destination')
    lines[index] = match.group(1) + upstream + match.group(3)
    staged = ''.join(lines)
    metadata = path.stat()
    fd, temp_name = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            if hasattr(os, 'fchown'):
                staged_metadata = os.fstat(stream.fileno())
                if (staged_metadata.st_uid, staged_metadata.st_gid) != (metadata.st_uid, metadata.st_gid):
                    os.fchown(stream.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(metadata.st_mode))
            stream.write(staged)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def write_route(path: pathlib.Path, upstream: str, reload: bool, container: str) -> None:
    current = os.environ.get('QAAP_BG_CURRENT_UPSTREAM', os.environ.get('QAAP_BG_PREVIOUS_UPSTREAM', ''))
    replace_managed_upstream(path, upstream, current)
    os.environ['QAAP_BG_CURRENT_UPSTREAM'] = upstream
    if reload:
        caddy_reload(path, container)


def managed_upstream(path: pathlib.Path) -> str:
    source = path.read_text()
    if source.count(MANAGED_ROUTE_MARKER) != 1:
        raise DeployError('Caddy managed route marker is missing or ambiguous')
    lines = source.splitlines()
    marker = next(i for i, line in enumerate(lines) if line.strip() == MANAGED_ROUTE_MARKER)
    for line in lines[marker + 1:]:
        if line.strip():
            match = re.fullmatch(r'\s*reverse_proxy\s+([^\s]+)\s*\{\s*', line)
            if not match:
                raise DeployError('Caddy managed route destination is invalid')
            return match.group(1)
    raise DeployError('Caddy managed route destination is missing')


def effective_upstream(container: str, expected: tuple[str, ...], caddyfile: pathlib.Path) -> str:
    """Read Caddy's loaded reverse-proxy targets through its private admin API.

    The request runs in Caddy's network namespace, so the admin listener remains
    loopback-only and no control port is published. This observes the configured
    destination even when the backend or public route is unhealthy.
    """
    probe_image = os.environ.get('QAAP_BG_PROBE_IMAGE', 'curlimages/curl:8.12.1')
    try:
        config = json.loads(run('docker', 'run', '--rm', '--network', f'container:{container}',
                                '--read-only', '--cap-drop', 'ALL', '--security-opt',
                                'no-new-privileges', probe_image, '-fsS', '--max-time', '5',
                                'http://127.0.0.1:2019/config/apps/http/servers'))
    except (DeployError, OSError, ValueError, json.JSONDecodeError) as error:
        raise DeployError('could not inspect loaded Caddy routes through its private admin API') from error
    # Adapt the exact managed Caddyfile route with a unique destination sentinel. Its
    # structural location identifies ownership independently of Caddy's duration encoding,
    # host, or other site's upstreams. Compare the complete adapted server config to the
    # loaded config after changing only that route's sentinel back to its live dial.
    sentinel = 'qaap-managed-route-identity.invalid:65535'
    source = caddyfile.read_text()
    current = managed_upstream(caddyfile)
    if sentinel in source or current == sentinel:
        raise DeployError('Caddy managed route conflicts with identity sentinel')
    lines = source.splitlines(keepends=True)
    marker = next(i for i, line in enumerate(lines) if line.strip() == MANAGED_ROUTE_MARKER)
    index = marker + 1
    while index < len(lines) and not lines[index].strip():
        index += 1
    match = re.fullmatch(r'(\s*reverse_proxy\s+)([^\s]+)(\s*\{\s*(?:\r?\n)?)', lines[index])
    if not match or match.group(2) != current:
        raise DeployError('Caddy managed route drifted during identity inspection')
    lines[index] = match.group(1) + sentinel + match.group(3)
    fd, local_name = tempfile.mkstemp(prefix='.qaap-caddy-identity-', dir=caddyfile.parent)
    remote_name = f'/tmp/qaap-caddy-identity-{uuid.uuid4().hex}'
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(''.join(lines))
        run('docker', 'cp', local_name, f'{container}:{remote_name}')
        adapted = json.loads(run('docker', 'exec', container, 'caddy', 'adapt', '--config',
                                 remote_name, '--adapter', 'caddyfile', '--pretty'))
    except (DeployError, OSError, ValueError, json.JSONDecodeError) as error:
        raise DeployError('could not adapt marked Caddy route for identity inspection') from error
    finally:
        if os.path.exists(local_name):
            os.unlink(local_name)
        subprocess.run(['docker', 'exec', container, 'rm', '-f', remote_name], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def paths(value: object, path: tuple[object, ...] = ()) -> list[tuple[tuple[object, ...], dict]]:
        found: list[tuple[tuple[object, ...], dict]] = []
        if isinstance(value, dict):
            upstreams = value.get('upstreams')
            if (value.get('handler') == 'reverse_proxy' and isinstance(upstreams, list)
                    and len(upstreams) == 1 and isinstance(upstreams[0], dict)
                    and upstreams[0].get('dial') == sentinel):
                found.append((path, value))
            for key, child in value.items():
                found.extend(paths(child, path + (key,)))
        elif isinstance(value, list):
            for position, child in enumerate(value):
                found.extend(paths(child, path + (position,)))
        return found

    adapted_servers = ((adapted.get('apps') or {}).get('http') or {}).get('servers') \
        if isinstance(adapted, dict) else None
    if not isinstance(adapted_servers, dict):
        raise DeployError('adapted Caddy config is missing HTTP servers')
    identities = paths(adapted_servers)
    if not identities:
        raise DeployError('adapted Caddy config has no managed route identity')
    normalized_servers = json.loads(json.dumps(adapted_servers))
    actual_destinations: set[str] = set()
    for path, adapted_route in identities:
        live_route: object = config
        try:
            for component in path:
                live_route = live_route[component]  # type: ignore[index]
        except (KeyError, IndexError, TypeError):
            raise DeployError('loaded Caddy config is missing the managed route context')
        if not isinstance(live_route, dict) or live_route.get('handler') != 'reverse_proxy':
            raise DeployError('loaded Caddy config changed the managed route context')
        upstreams = live_route.get('upstreams')
        if (not isinstance(upstreams, list) or len(upstreams) != 1 or not isinstance(upstreams[0], dict)
                or not isinstance(upstreams[0].get('dial'), str)):
            raise DeployError('loaded Caddy managed route has multiple or invalid dial upstreams')
        actual = upstreams[0]['dial']
        actual_destinations.add(actual)
        normalized_route = json.loads(json.dumps(adapted_route))
        normalized_route['upstreams'][0]['dial'] = actual
        if normalized_route != live_route:
            raise DeployError('loaded Caddy managed route drifted from the adapted Caddyfile')
        normalized_parent = normalized_servers
        for component in path[:-1]:
            normalized_parent = normalized_parent[component]
        normalized_parent[path[-1]] = normalized_route
    # Compare every adapted HTTP server and route, replacing only the managed route
    # with its loaded version. This rejects unrelated Caddyfile drift as well.
    if normalized_servers != config:
        raise DeployError('loaded Caddy server configuration drifted from the adapted Caddyfile')
    if len(actual_destinations) != 1:
        raise DeployError('loaded Caddy managed route copies target different upstreams')
    actual = next(iter(actual_destinations))
    if actual not in expected:
        raise DeployError('loaded Caddy managed route targets an unexpected upstream')
    return actual


def confirm_previous_route(path: pathlib.Path, journal: dict, container: str) -> None:
    previous = journal.get('previous_upstream')
    if not isinstance(previous, str) or not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', previous):
        raise DeployError('journal previous upstream is invalid')
    if managed_upstream(path) != previous:
        raise DeployError('preparing journal Caddy file does not point at the previous upstream')
    if effective_upstream(container, (previous,), path) != previous:
        raise DeployError('loaded Caddy route does not target the journal previous upstream')


def recover_route(path: pathlib.Path, journal: dict, container: str) -> None:
    """Reconcile the file and live route, proving the unique backend generation."""
    previous = journal.get('previous_upstream')
    candidate = journal.get('candidate_upstream')
    if not isinstance(previous, str) or not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', previous):
        raise DeployError('journal previous upstream is invalid')
    if not isinstance(candidate, str) or not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', candidate):
        raise DeployError('journal candidate upstream is invalid')
    actual = managed_upstream(path)
    if actual not in (previous, candidate):
        raise DeployError('Caddy route matches neither journal candidate nor previous upstream')
    live = effective_upstream(container, (previous, candidate), path)
    if live not in (previous, candidate):
        raise DeployError('loaded Caddy route matches neither journal candidate nor previous upstream')
    if actual == candidate or live == candidate:
        os.environ['QAAP_BG_CURRENT_UPSTREAM'] = actual
        write_route(path, previous, True, container)
    # Confirm Caddy loaded the exact target; a build/version match is not route identity.
    if managed_upstream(path) != previous or effective_upstream(container, (previous,), path) != previous:
        raise DeployError('Caddy reload did not restore the journal previous upstream')


def recover_pending_route(path: pathlib.Path, journal: dict, container: str) -> None:
    # `preparing` is persisted before candidate creation and before Caddy is touched.
    if journal.get('phase') == 'preparing':
        confirm_previous_route(path, journal, container)
    else:
        recover_route(path, journal, container)


def inspect_container(name: str) -> dict:
    records = json.loads(run('docker', 'inspect', name))
    if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
        raise DeployError('container identity evidence is incomplete')
    return records[0]


def inspect_network(name: str) -> dict:
    records = json.loads(run('docker', 'network', 'inspect', name))
    if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
        raise DeployError('candidate network identity evidence is incomplete')
    return records[0]


def persistence_evidence_ready(drain_evidence: object) -> bool:
    if not isinstance(drain_evidence, dict):
        return False
    state = drain_evidence.get('persistence')
    if not isinstance(state, dict):
        return False
    return (state.get('rowsReady') is True
            and state.get('storageUnavailable') is False
            and state.get('writeFailed') is False
            and state.get('debouncePending') is False
            and type(state.get('queuedWrites')) is int and state['queuedWrites'] == 0
            and type(state.get('unsavedRows')) is int and state['unsavedRows'] == 0
            and type(state.get('streamingConversations')) is int and state['streamingConversations'] == 0
            and state.get('pending') is False)


def empty_drain_evidence(evidence: object, expected_version: str | None = None) -> bool:
    if not isinstance(evidence, dict) or evidence.get('ready') is not True:
        return False
    if not persistence_evidence_ready(evidence.get('drainEvidence')):
        return False
    sessions, turns = evidence.get('frontendConnections'), evidence.get('activeTurns')
    connections, requests = evidence.get('activeConnections'), evidence.get('activeRequests')
    tenant_counts = [evidence.get(key) for key in (
        'tenantBusyCount', 'tenantRunningTasks',
        'tenantActiveConnections', 'tenantActiveRequests', 'tenantObservedActiveTurns',
    )]
    return (type(sessions) is int and type(turns) is int
            and type(connections) is int and type(requests) is int
            and sessions == 0 and turns == 0
            and connections == 0 and requests == 0
            and evidence.get('retirementAuthorized') is True
            and evidence.get('turnCoverage') == 'complete'
            and evidence.get('tenantCoverage') == 'complete'
            and type(evidence.get('tenantInventoryCount')) is int and evidence['tenantInventoryCount'] >= 0
            and type(evidence.get('tenantProbeResults')) is int and evidence['tenantProbeResults'] >= 0
            and all(type(count) is int and count == 0 for count in tenant_counts)
            and (expected_version is None or evidence.get('build') == expected_version))


def tenant_inventory() -> tuple[dict[str, dict], bool]:
    """Read the selected Docker daemon's real managed-container inventory; unknown is never empty."""
    try:
        ids = run('docker', 'ps', '-aq', '--filter', 'label=com.qaap.managed=true').splitlines()
        ids = [container_id.strip() for container_id in ids if container_id.strip()]
        if not ids:
            return {}, True
        records = json.loads(run('docker', 'inspect', *ids))
        if not isinstance(records, list) or len(records) != len(set(ids)):
            return {}, False
        namespace = os.environ.get('QAAP_BG_DOCKER_NAMESPACE', '').strip().lower()
        tenants: dict[str, dict] = {}
        for record in records:
            if not isinstance(record, dict):
                return {}, False
            config = record.get('Config') or {}
            labels = config.get('Labels') or {}
            if labels.get('com.qaap.namespace', '') != namespace:
                continue
            if labels.get('com.qaap.tenant-backend') != 'true':
                continue
            login = labels.get('com.qaap.tenant-login', '').strip().lower()
            container_id = record.get('Id')
            if not login or not isinstance(container_id, str) or login in tenants:
                return {}, False
            state = record.get('State') or {}
            env = {}
            for entry in config.get('Env') or []:
                if isinstance(entry, str) and '=' in entry:
                    key, value = entry.split('=', 1)
                    env[key] = value
            tenants[login] = {
                'id': container_id,
                'name': ((record.get('Name') or '').removeprefix('/')),
                'running': state.get('Running') is True,
                'paused': state.get('Paused') is True,
                'secret': env.get('QAAP_TENANT_BACKEND_SECRET', ''),
                'port': env.get('PORT', '4873'),
            }
        return tenants, True
    except (DeployError, ValueError, TypeError, OSError):
        return {}, False


TENANT_PROBE_SCRIPT = r"""const http=require('http');let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const p=JSON.parse(s);const r=http.get({host:'127.0.0.1',port:p.port,path:'/qaap/api/cloud/runtime/busy',headers:{'x-qaap-busy-probe':p.token},timeout:3000},x=>{let b='';x.setEncoding('utf8');x.on('data',c=>b+=c);x.on('end',()=>{if(x.statusCode!==200){process.exitCode=2;return;}process.stdout.write(b);});});r.on('timeout',()=>r.destroy(new Error('probe timeout')));r.on('error',()=>{process.exitCode=3;});});"""


def probe_tenant(container: dict, login: str) -> dict | None:
    """Ask a tenant backend over its own loopback without mounting Docker into any candidate."""
    secret = container.get('secret', '')
    if not isinstance(secret, str) or len(secret.strip()) < 32:
        return None
    issued_at = int(time.time() * 1000)
    signature = hmac.new(secret.encode(), f'busy-probe\0{login}\0{issued_at}'.encode(), hashlib.sha256).digest()
    import base64
    token = f'{issued_at}.' + base64.urlsafe_b64encode(signature).decode().rstrip('=')
    try:
        result = subprocess.run(
            ['docker', 'exec', '-i', container['id'], 'node', '-e', TENANT_PROBE_SCRIPT],
            input=json.dumps({'port': int(container.get('port', '4873')), 'token': token}),
            check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5,
        )
        if result.returncode:
            return None
        status = json.loads(result.stdout)
        return status if isinstance(status, dict) else None
    except (subprocess.TimeoutExpired, ValueError, TypeError, OSError):
        return None


def tenant_activity_snapshot() -> dict:
    """Require stable identities across before/after inventory and a valid probe for every live tenant."""
    tenants, complete = tenant_inventory()
    status_by_login: dict[str, dict] = {}
    if complete:
        for login, tenant in tenants.items():
            if tenant['running']:
                status = probe_tenant(tenant, login)
                if status is None:
                    complete = False
                    continue
                status_by_login[login] = status
            elif tenant['paused']:
                complete = False
    after, after_complete = tenant_inventory()
    same_identities = set(tenants) == set(after) and all(
        (tenants[key]['id'], tenants[key]['running'], tenants[key]['paused'])
        == (after[key]['id'], after[key]['running'], after[key]['paused'])
        for key in tenants
    )
    complete = complete and after_complete and same_identities
    valid = all(
        isinstance(status.get('busy'), bool)
        and type(status.get('runningTasks')) is int and status['runningTasks'] >= 0
        and status.get('connectionCoverage') == 'observed'
        and type(status.get('activeConnections')) is int and status['activeConnections'] >= 0
        and type(status.get('activeRequests')) is int and status['activeRequests'] >= 0
        and type(status.get('observedActiveTurns')) is int and status['observedActiveTurns'] >= 0
        and status.get('turnSourceCoverage') == 'observed'
        for status in status_by_login.values()
    )
    complete = complete and valid and len(status_by_login) == sum(1 for tenant in tenants.values() if tenant['running'])
    return {
        'tenantCoverage': 'complete' if complete else 'unknown',
        'tenantInventoryCount': len(tenants) if after_complete else None,
        'tenantBusyCount': sum(1 for status in status_by_login.values() if status.get('busy') is True),
        'tenantRunningTasks': sum(status.get('runningTasks', 0) if type(status.get('runningTasks')) is int else 0 for status in status_by_login.values()),
        'tenantActiveConnections': sum(status.get('activeConnections', 0) if type(status.get('activeConnections')) is int else 0 for status in status_by_login.values()),
        'tenantActiveRequests': sum(status.get('activeRequests', 0) if type(status.get('activeRequests')) is int else 0 for status in status_by_login.values()),
        'tenantObservedActiveTurns': sum(status.get('observedActiveTurns', 0) if type(status.get('observedActiveTurns')) is int else 0 for status in status_by_login.values()),
        'tenantProbeResults': len(status_by_login),
    }


def retire_committed_candidate() -> int:
    """Drain and remove only the previous runner-owned candidate after a committed route switch."""
    state = pathlib.Path(required('QAAP_BG_STATE_FILE'))
    caddyfile = pathlib.Path(required('QAAP_BG_CADDYFILE'))
    caddy = required('QAAP_BG_CADDY_CONTAINER')
    target = required('QAAP_BG_RETIRE_CONTAINER')
    expected_version = required('QAAP_BG_RETIRE_VERSION')
    timeout = int(os.environ.get('QAAP_BG_DRAIN_TIMEOUT_SECONDS', '300'))
    if not 1 <= timeout <= 3600:
        raise DeployError('QAAP_BG_DRAIN_TIMEOUT_SECONDS must be between 1 and 3600')
    if not RETIREMENT_ADMISSION_FENCING_AVAILABLE:
        raise DeployError('retirement is disabled until new admissions can be fenced')
    with (state.with_suffix(state.suffix + '.lock')).open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not state.exists():
            raise DeployError('no committed route journal is available')
        journal = json.loads(state.read_text())
        if journal.get('phase') not in ('committed', 'retiring', 'retired'):
            raise DeployError('route journal is not committed; retiring nothing')
        retired_upstream = str(journal.get('previous_upstream', ''))
        candidate_upstream = str(journal.get('candidate_upstream', ''))
        retired_host = retired_upstream.rsplit(':', 1)[0]
        if target != retired_host or target == candidate_upstream.rsplit(':', 1)[0]:
            raise DeployError('retirement target does not match the journal previous upstream')
        if not caddyfile.is_file() or f'reverse_proxy {candidate_upstream} {{' not in caddyfile.read_text():
            raise DeployError('Caddy route evidence does not show the committed candidate as active')
        try:
            container = inspect_container(target)
        except DeployError as error:
            if ('No such object' in str(error) and journal.get('phase') in ('retiring', 'retired')
                    and journal.get('retired_container') == target):
                if journal.get('phase') == 'retired':
                    print(f'{target} was already retired')
                    return 0
                container = None
            else:
                raise
        if container is not None:
            config = container.get('Config') or {}
            labels = config.get('Labels') or {}
            if labels.get('com.qaap.blue-green.candidate') != 'true':
                raise DeployError('retirement target is not a runner-owned candidate')
            if labels.get('com.qaap.blue-green.version') != expected_version:
                raise DeployError('retirement target build identity does not match the operator expectation')
        running = container is not None and (container.get('State') or {}).get('Running') is True
        if container is not None and not running and journal.get('phase') != 'retiring':
            raise DeployError('retirement target is not running; retaining its network for review')
        if not running and not empty_drain_evidence(journal.get('drain_evidence'), expected_version):
            raise DeployError('interrupted retirement lacks complete zero-count evidence')
        networks = (container.get('NetworkSettings') or {}).get('Networks') or {} if container is not None else {os.environ.get('QAAP_BG_RETIRE_NETWORK', ''): {}}
        network = os.environ.get('QAAP_BG_RETIRE_NETWORK', '')
        if len(networks) != 1 or not network or network not in networks:
            raise DeployError('retirement target network identity is ambiguous')
        try:
            network_info = inspect_network(network)
        except DeployError as error:
            if 'No such network' in str(error) and journal.get('phase') == 'retiring' and container is None:
                journal['phase'] = 'retired'
                atomic_json(state, journal)
                print(f'{target} was already retired')
                return 0
            raise
        network_labels = (network_info.get('Labels') or {})
        if network_labels.get('com.qaap.blue-green.network') != 'true':
            raise DeployError('retirement network is not runner-owned')
        attached = {endpoint.get('Name') for endpoint in (network_info.get('Containers') or {}).values()}
        if not attached.issubset({target, caddy}) or (container is not None and target not in attached):
            raise DeployError('retirement network has unexpected or incomplete attachments')

        # Executed inside the old process: the evidence route is loopback-only and disabled by default.
        port = os.environ.get('QAAP_BG_RETIRE_PORT', retired_upstream.rsplit(':', 1)[-1])
        if not port.isdecimal() or not 1 <= int(port) <= 65535:
            raise DeployError('QAAP_BG_RETIRE_PORT is invalid')
        script = (
            "const h=require('http');h.get('http://127.0.0.1:" + port + "/qaap/internal/deploy/drain-status',r=>{"
            "let b='';r.setEncoding('utf8');r.on('data',x=>b+=x);r.on('end',()=>{"
            "if(r.statusCode!==200){process.exitCode=2;return;}process.stdout.write(b);});"
            "}).on('error',()=>{process.exitCode=3;});"
        )
        deadline = time.monotonic() + timeout
        zero_samples = int((journal.get('drain_evidence') or {}).get('samples', 0)) if journal.get('phase') == 'retiring' else 0
        while running and time.monotonic() < deadline:
            route = caddyfile.read_text()
            if (f'reverse_proxy {candidate_upstream} {{' not in route
                    or f'reverse_proxy {retired_upstream} {{' in route):
                raise DeployError('route changed during drain; retaining the old candidate')
            try:
                evidence = json.loads(run('docker', 'exec', target, 'node', '-e', script,
                                          timeout=min(5, max(1, deadline - time.monotonic()))))
                evidence.update(tenant_activity_snapshot())
                counts = [evidence.get(key) for key in ('frontendConnections', 'activeTurns', 'activeConnections', 'activeRequests')]
                if (evidence.get('build') != expected_version
                        or evidence.get('ready') is not True
                        or any(type(count) is not int or count < 0 for count in counts)
                        or evidence.get('turnCoverage') != 'complete'
                        or not persistence_evidence_ready(evidence.get('drainEvidence'))
                        or evidence.get('retirementAuthorized') is not True
                        or evidence.get('tenantCoverage') != 'complete'):
                    zero_samples = 0
                    time.sleep(1)
                    continue
                zero_samples = zero_samples + 1 if all(count == 0 for count in counts) else 0
                if zero_samples >= 2:
                    break
            except (DeployError, ValueError, OSError):
                zero_samples = 0
            time.sleep(1)
        if running and zero_samples < 2:
            raise DeployError('bounded drain timed out; retaining the old candidate and network')

        if running:
            final = json.loads(run('docker', 'exec', target, 'node', '-e', script, timeout=5))
            final.update(tenant_activity_snapshot())
            if not empty_drain_evidence(final, expected_version):
                raise DeployError('final drain evidence is not empty; retaining the old candidate')
            journal['phase'] = 'retiring'
            journal['journal_kind'] = 'retirement'
            journal['retired_container'] = target
            journal['drain_evidence'] = {
                **final,
                'samples': zero_samples + 1,
            }
            atomic_json(state, journal)
        route = caddyfile.read_text()
        if (f'reverse_proxy {candidate_upstream} {{' not in route
                or f'reverse_proxy {retired_upstream} {{' in route):
            raise DeployError('route changed before retirement; retaining the old candidate')
        if container is not None:
            if running:
                run('docker', 'stop', '--time', '30', target)
            stopped = inspect_container(target)
            stopped_labels = ((stopped.get('Config') or {}).get('Labels') or {})
            stopped_networks = (stopped.get('NetworkSettings') or {}).get('Networks') or {}
            if ((stopped.get('State') or {}).get('Running') is not False
                    or stopped_labels.get('com.qaap.blue-green.candidate') != 'true'
                    or stopped_labels.get('com.qaap.blue-green.version') != expected_version
                    or set(stopped_networks) != {network}):
                raise DeployError('stopped candidate identity changed; retaining its resources')
            run('docker', 'rm', target)
        network_info = inspect_network(network)
        attached = {endpoint.get('Name') for endpoint in (network_info.get('Containers') or {}).values()}
        if attached == {caddy}:
            run('docker', 'network', 'disconnect', '-f', network, caddy)
        elif attached:
            raise DeployError('candidate network acquired another attachment; retaining it')
        run('docker', 'network', 'rm', network)
        journal['phase'] = 'retired'
        journal['journal_kind'] = 'retirement'
        journal['retired_container'] = target
        journal['drain_evidence'] = {
            **final,
            'samples': zero_samples + 1,
        }
        atomic_json(state, journal)
        print(f'retired drained candidate {target}')
        return 0


def main() -> int:
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    if len(sys.argv) != 2 or sys.argv[1] not in ('deploy', 'retire'):
        print('usage: qaap-blue-green.py deploy|retire', file=sys.stderr)
        return 2
    if sys.argv[1] == 'retire':
        return retire_committed_candidate()
    candidate_image = required('QAAP_BG_IMAGE')
    expected_version = required('QAAP_BG_VERSION')
    candidate_port = int(os.environ.get('QAAP_BG_CONTAINER_PORT', '4874'))
    if not 1 <= candidate_port <= 65535:
        raise DeployError('QAAP_BG_CONTAINER_PORT must be between 1 and 65535')
    timeout = int(os.environ.get('QAAP_BG_TIMEOUT_SECONDS', '45'))
    state = pathlib.Path(required('QAAP_BG_STATE_FILE'))
    caddyfile = pathlib.Path(required('QAAP_BG_CADDYFILE'))
    caddy = required('QAAP_BG_CADDY_CONTAINER')
    previous_upstream = required('QAAP_BG_PREVIOUS_UPSTREAM')
    if not expected_version.replace('.', '').replace('-', '').isalnum():
        raise DeployError('QAAP_BG_VERSION must be a simple build identity')
    if not candidate_image:
        raise DeployError('candidate image is empty')
    listen = os.environ.get('QAAP_BG_CADDY_LISTEN', '8080')
    if not listen.isdecimal() or not 1 <= int(listen) <= 65535:
        raise DeployError('QAAP_BG_CADDY_LISTEN must be between 1 and 65535')
    if not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', previous_upstream):
        raise DeployError('QAAP_BG_PREVIOUS_UPSTREAM must be a DNS name or IPv4 address and port')
    state.parent.mkdir(parents=True, exist_ok=True)
    with (state.with_suffix(state.suffix + '.lock')).open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # A previous interrupted transaction is always repaired before a new one starts.
        if state.exists():
            pending = json.loads(state.read_text())
            retirement_journal = pending.get('journal_kind') == 'retirement' or pending.get('phase') in ('retiring', 'retired')
            if retirement_journal and pending.get('phase') != 'retired':
                raise DeployError('interrupted retirement journal cannot be recovered as a deployment')
            if (not retirement_journal
                    and pending.get('phase') not in ('committed', 'rolled-back', 'recovered')):
                recover_pending_route(caddyfile, pending, caddy)
                atomic_json(state, {**pending, 'phase': 'recovered'})
                print('recovered interrupted route transaction', file=sys.stderr)

        name = f"qaap-bg-{uuid.uuid4().hex[:12]}"
        network = f"qaap-bg-{uuid.uuid4().hex[:12]}"
        admission_token = secrets.token_urlsafe(32)
        run('docker', 'network', 'create', '--internal', '--label',
            'com.qaap.blue-green.network=true', network)
        started = False
        route_exposed = False
        rollback_failed = False
        candidate_upstream = f'{name}:{candidate_port}'
        pending = {'phase': 'preparing', 'previous_upstream': previous_upstream,
                   'candidate_upstream': candidate_upstream, 'image': candidate_image,
                   'version': expected_version, 'container': name, 'network': network,
                   'journal_kind': 'deployment'}
        atomic_json(state, pending)
        try:
            run('docker', 'run', '-d', '--name', name, '--network', network,
                '--label', 'com.qaap.blue-green.candidate=true',
                '--label', f'com.qaap.blue-green.version={expected_version}',
                '--read-only', '--cap-drop', 'ALL',
                '--security-opt', 'no-new-privileges', '--pids-limit', '256',
                '--memory', '2g', '--restart', 'no',
                '--tmpfs', '/home/theia/.qaap:rw,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/home/theia/.theia:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/workspace:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
                '--env', f'PORT={candidate_port}',
                '--env', 'QAAP_BG_ENABLE_DRAIN_STATUS=1',
                '--env', 'QAAP_BG_ENABLE_ADMISSION_FENCE=1',
                '--env', f'QAAP_BG_GENERATION={name}',
                '--env', f'QAAP_BG_ADMISSION_TOKEN={admission_token}',
                '--env', 'QAAP_AUTO_RESUME_TURNS=0',
                '--env', 'QAAP_TENANT_REAPER_ENABLED=0',
                '--env', 'QAAP_TASK_FANOUT=off',
                *rehearsal_oauth_args(),
                candidate_image)
            started = True
            # Caddy gets access to the private candidate network; candidate gets no host access.
            run('docker', 'network', 'connect', network, caddy)
            probe_image = os.environ.get('QAAP_BG_PROBE_IMAGE', 'curlimages/curl:8.12.1')
            health_url = f'http://{name}:{candidate_port}/qaap/api/deploy/readiness'
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    result = run('docker', 'run', '--rm', '--network', network, '--read-only',
                                 '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                                 probe_image, '-fsS', '--max-time', '2', health_url)
                    health = json.loads(result)
                    # The older isolated harness contract used ready/version only. Qaap's
                    # production-shaped endpoint additionally distinguishes preparation from
                    # serving traffic and supplies the baked `build` field. Honor that stronger
                    # contract whenever present while keeping existing harness consumers working.
                    identity = health.get('build', health.get('version'))
                    preparation_valid = (
                        health.get('prepared') is True
                        and health.get('status') == 'candidate-prepared'
                        and health.get('servesTraffic') is False
                    ) if any(key in health for key in ('prepared', 'status', 'servesTraffic')) else True
                    if health.get('ready') is True and identity == expected_version and preparation_valid:
                        break
                except (DeployError, OSError, ValueError, urllib.error.URLError):
                    time.sleep(0.25)
            else:
                # Preserve the reason for an unhealthy real candidate in CI logs. The readiness
                # endpoint intentionally returns 503 while stores are unhealthy, so curl -f
                # hides its useful JSON body during the normal polling loop.
                diagnostic = subprocess.run(
                    ['docker', 'run', '--rm', '--network', network, '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', probe_image,
                     '-sS', '--max-time', '5', health_url],
                    check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    timeout=10,
                )
                print(f'candidate readiness diagnostic: {diagnostic.stdout.strip() or diagnostic.stderr.strip()}',
                      file=sys.stderr)
                logs = subprocess.run(['docker', 'logs', '--tail', '100', name], check=False,
                                      text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                      timeout=10)
                print(f'candidate container logs:\n{logs.stdout.strip()}', file=sys.stderr)
                raise DeployError('candidate readiness or build identity timed out')

            pending['phase'] = 'switching'
            atomic_json(state, pending)
            # From this point Caddy may have opened long-lived streams to the candidate.
            # Even after rollback, do not force-remove it or its network: we have no backend
            # connection counter to prove those streams have drained.
            replace_managed_upstream(caddyfile, candidate_upstream, previous_upstream)
            os.environ['QAAP_BG_CURRENT_UPSTREAM'] = candidate_upstream
            route_exposed = True
            caddy_reload(caddyfile, caddy)
            if effective_upstream(caddy, (candidate_upstream,), caddyfile) != candidate_upstream:
                raise DeployError('loaded Caddy route does not target the journal candidate upstream')
            public_url = os.environ.get('QAAP_BG_PROXY_URL', 'http://127.0.0.1:8080')
            proxied = http_json(public_url.rstrip('/') + '/qaap/api/deploy/readiness')
            if proxied.get('ready') is not True or proxied.get('version') != expected_version:
                raise DeployError('proxy verification returned not-ready or wrong build identity')
            if os.environ.get('QAAP_BG_REHEARSAL') == '1':
                # All writes are confined to the candidate's disposable /workspace tmpfs. The
                # deterministic shell provider holds one intentional turn across the fence; a
                # second idle conversation exercises create idempotency alongside it.
                run('docker', 'exec', name, 'mkdir', '-p', '/workspace/repos/users/_dev/qaap-bg-admission/rehearsal')
                rehearse_backend_admission(name, candidate_port, name, expected_version,
                                           admission_token, caddy, listen)
                print('real backend fence and conversation rehearsal passed (2 expected records; 1 intentional turn)')
            pending['phase'] = 'committed'
            atomic_json(state, pending)
            print(f"committed {expected_version}; candidate {name} retained")
            return 0
        except BaseException:
            # Restore the previous route before removing an unsuccessful candidate.
            try:
                if route_exposed:
                    recover_route(caddyfile, pending, caddy)
                else:
                    confirm_previous_route(caddyfile, pending, caddy)
                pending['phase'] = 'rolled-back'
                atomic_json(state, pending)
            except BaseException as rollback_error:
                rollback_failed = True
                pending['phase'] = 'rollback-required'
                pending['rollback_error'] = str(rollback_error)
                atomic_json(state, pending)
                print(f'CRITICAL: automatic route rollback failed: {rollback_error}', file=sys.stderr)
            if started and not rollback_failed and not route_exposed:
                subprocess.run(['docker', 'rm', '-f', name], check=False, stdout=subprocess.DEVNULL)
            elif started and route_exposed and not rollback_failed:
                print(f'candidate {name} retained after route rollback; live streams are not observable',
                      file=sys.stderr)
            raise
        finally:
            # Keep candidate's network when committed or when Caddy might still have streams.
            committed = state.exists() and json.loads(state.read_text()).get('phase') == 'committed'
            if not committed and not rollback_failed and not route_exposed:
                subprocess.run(['docker', 'network', 'disconnect', '-f', network, caddy],
                               check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                subprocess.run(['docker', 'network', 'rm', network], check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (DeployError, ValueError, OSError, json.JSONDecodeError) as error:
        print(f'[qaap-blue-green] {error}', file=sys.stderr)
        sys.exit(1)

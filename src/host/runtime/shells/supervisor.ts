/**
 * 后台 Shell 轻量监督脚本（Linux Node PGID + Windows 随包 Python Job Object，零原生编译链）。
 *
 * 实测依据（Windows 随包 Node 22.23.5 + Python 3.12 + MSYS Bash、Linux Docker node:24-slim）：
 * - Linux：detached: true 纯 Node 监督脚本，独立于主壳强杀的 Host 进程组。
 *   - 必须挂 stdout/stderr error 监听并停写已断开的管道，防止持续输出时 Host 被强杀触发 EPIPE 崩溃；
 *   - 必须等 child.once('spawn') 才发 started，避免 EACCES/ENOENT 先发 started 导致作业停在 running；
 *   - 必须处理 stdout/stderr 背压（write 返回 false 时暂停子管道、drain 时恢复），自然退出时等待全部
 *     输出转发与写端排空后再发 childExit/cleanup，防止 5 MB 大输出丢尾；
 *   - 根进程退出或停止时对 -child.pid 发 SIGTERM，1500ms 后若 /proc/<pid>/stat 仍有非僵尸成员发 SIGKILL。
 * - Windows：随包 Python 必须以 -I -B 且受信 cwd（tmpdir）启动，避免项目同名 json.py 劫持标准库。
 *   - 独立 Job Object（仅设 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE，禁止 BREAKAWAY_OK），
 *     CREATE_SUSPENDED 启动 MSYS Bash → AssignProcessToJobObject → NtResumeProcess；
 *   - 根进程退出后仍查询 ActiveProcesses，非 0 则 TerminateJobObject 并等归零；
 *   - stdout 使用 5 字节二进制帧（1=stdout, 2=stderr, 3=ctrl JSON），泵线程用 read1 实时转发；
 *   - 结束时 flush 输出、关闭 Job 句柄后显式 os._exit(rc)，避免解释器 shutdown 与阻塞 stdin 的守护线程争锁崩溃。
 */

export const SUPERVISOR_SCRIPT = String.raw`
'use strict';
const { spawn } = require('node:child_process');
const { createWriteStream, readdirSync, readFileSync } = require('node:fs');
const readline = require('node:readline');

const GRACE_MS = 1500;
const ctrl = createWriteStream('', { fd: 3 });
let ctrlClosed = false;
let stdoutBroken = false;
let stderrBroken = false;
let hostGone = false;

ctrl.on('error', () => { ctrlClosed = true; });
process.stdout.on('error', () => { stdoutBroken = true; });
process.stderr.on('error', () => { stderrBroken = true; });

function writeWithBackpressure(dst, src, chunk, isErr) {
  if (hostGone || (isErr ? stderrBroken : stdoutBroken)) return;
  try {
    const ok = dst.write(chunk);
    if (!ok && src && !src.destroyed) {
      src.pause();
      const onDone = () => {
        dst.off('drain', onDone);
        dst.off('error', onDone);
        if (!src.destroyed) src.resume();
      };
      dst.once('drain', onDone);
      dst.once('error', onDone);
    }
  } catch {
    if (isErr) stderrBroken = true;
    else stdoutBroken = true;
  }
}

function flushStream(stream, isErr) {
  if (hostGone || (isErr ? stderrBroken : stdoutBroken)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stream.off('error', finish);
      resolve();
    };
    stream.once('error', finish);
    try {
      stream.write(Buffer.alloc(0), finish);
    } catch {
      if (isErr) stderrBroken = true;
      else stdoutBroken = true;
      finish();
    }
  });
}

function emit(event) {
  if (ctrlClosed || hostGone) return;
  try {
    ctrl.write(JSON.stringify(event) + '\n');
  } catch {
    ctrlClosed = true;
  }
}

let exiting = false;
function exitAfterFlush(code) {
  if (exiting) return;
  exiting = true;
  if (ctrlClosed || hostGone) process.exit(code);
  try {
    ctrl.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 300).unref();
  } catch {
    process.exit(code);
  }
}

function linuxGroupAlive(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return err && err.code === 'EPERM';
  }
  try {
    // 组内成员被 SIGKILL 后在父进程/PID 1 reap 前仍以 zombie 存在并让 kill(-pgid, 0) 返回 0；
    // 扫描 /proc 仅核对非僵尸活成员，兼容 glibc 2.28 / 内核 3.10+ 且不依赖 pidfd。
    const entries = readdirSync('/proc');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync('/proc/' + entry + '/stat', 'utf8');
        const closeParen = stat.lastIndexOf(')');
        if (closeParen < 0) continue;
        const fields = stat.slice(closeParen + 2).split(' ');
        const state = fields[0];
        const pgrp = Number(fields[2]);
        if (pgrp === pgid && state !== 'Z' && state !== 'X') return true;
      } catch {
        // 进程刚退出，继续检查其他条目。
      }
    }
    return false;
  } catch {
    return true;
  }
}

function sendGroup(pgid, sig) {
  try {
    process.kill(-pgid, sig);
    return { ok: true };
  } catch (err) {
    if (err && err.code === 'ESRCH') return { ok: true, missing: true };
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

let child = null;
let started = false;
let spawned = false;
let childError = false;
let pendingStopReason = null;
let cleanupPromise = null;
let cleanupEmitted = false;
let pipesDone = Promise.resolve();
let abortPipeWait = null;

function emitCleanup(result) {
  if (cleanupEmitted) return;
  cleanupEmitted = true;
  emit({ type: 'cleanup', ...result });
}

async function cleanupLinux(reason) {
  if (!child || !child.pid || !spawned) return { ok: true, reason };
  const pgid = child.pid;
  const term = sendGroup(pgid, 'SIGTERM');
  if (!term.ok) return { ok: false, reason, error: term.error };
  const start = Date.now();
  while (Date.now() - start < GRACE_MS) {
    if (!linuxGroupAlive(pgid)) return { ok: true, reason };
    await new Promise((r) => setTimeout(r, 40));
  }
  const kill = sendGroup(pgid, 'SIGKILL');
  if (!kill.ok) return { ok: false, reason, error: kill.error };
  const killStart = Date.now();
  while (Date.now() - killStart < 1500) {
    if (!linuxGroupAlive(pgid)) return { ok: true, reason };
    await new Promise((r) => setTimeout(r, 40));
  }
  return { ok: !linuxGroupAlive(pgid), reason, error: 'process group still alive after SIGKILL' };
}

function runCleanup(reason, deferEmit = false) {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      if (!child || !spawned) return { ok: true, reason };
      const result = await cleanupLinux(reason);
      if (!deferEmit) emitCleanup(result);
      return result;
    })();
  } else if (!deferEmit) {
    void cleanupPromise.then((result) => emitCleanup(result));
  }
  return cleanupPromise;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!started && msg && msg.op === 'start') {
    if (pendingStopReason !== null) return;
    started = true;
    try {
      child = spawn(msg.shellPath, ['-c', msg.command], {
        cwd: msg.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true
      });
    } catch (err) {
      childError = true;
      emit({ type: 'error', error: err && err.message ? err.message : String(err) });
      exitAfterFlush(1);
      return;
    }
    let pending = 2;
    let pipesResolved = false;
    let resolvePipes;
    pipesDone = new Promise((r) => { resolvePipes = r; });
    const donePipes = () => {
      if (pipesResolved) return;
      pipesResolved = true;
      resolvePipes();
    };
    abortPipeWait = donePipes;
    const markPipe = () => {
      pending--;
      if (pending <= 0) donePipes();
    };
    child.stdout.on('data', (chunk) => writeWithBackpressure(process.stdout, child.stdout, chunk, false));
    child.stderr.on('data', (chunk) => writeWithBackpressure(process.stderr, child.stderr, chunk, true));
    child.stdout.on('error', markPipe);
    child.stderr.on('error', markPipe);
    child.stdout.once('end', markPipe);
    child.stderr.once('end', markPipe);
    child.once('spawn', () => {
      spawned = true;
      // stop / host-gone 若落在 spawn() 调用后、异步 spawn 事件前，这里必须立即回收已创建的进程组再确认。
      if (pendingStopReason !== null) {
        if (pendingStopReason === 'host-gone') {
          void runCleanup('host-gone').then((res) => process.exit(res.ok ? 0 : 1));
        } else {
          void runCleanup('stop').then((res) => exitAfterFlush(res.ok ? 0 : 1));
        }
        return;
      }
      emit({ type: 'started', pid: child.pid, supervisorPid: process.pid });
    });
    child.once('error', (err) => {
      childError = true;
      donePipes();
      emit({ type: 'error', error: err && err.message ? err.message : String(err) });
      if (pendingStopReason === 'host-gone') {
        process.exit(0);
        return;
      }
      if (pendingStopReason === 'stop') {
        emitCleanup({ ok: true, reason: 'spawn-error' });
        exitAfterFlush(0);
        return;
      }
      if (!cleanupPromise) exitAfterFlush(1);
    });
    child.once('exit', (code, signal) => {
      if (!spawned) return;
      if (cleanupPromise) return;
      // 根进程退出后立刻并发回收同组后代并排空管道：
      // 不能等管道 EOF 再清理（否则继承 stdout/stderr 的普通子进程会卡死清理），
      // 也要等排空后再发 cleanup，保证大输出尾标记在结算前收齐。
      const drainOutput = async () => {
        if (!hostGone) {
          await pipesDone;
          await Promise.all([
            flushStream(process.stdout, false),
            flushStream(process.stderr, true)
          ]);
        }
      };
      const cleanupWork = runCleanup('natural', true);
      const outputWork = drainOutput();
      void Promise.all([cleanupWork, outputWork]).then(([res]) => {
        emit({ type: 'childExit', code, signal });
        emitCleanup(res);
        exitAfterFlush(code === null ? 1 : code);
      });
    });
  } else if (msg && msg.op === 'stop') {
    if (abortPipeWait) abortPipeWait();
    if (!started) {
      pendingStopReason = 'stop';
      emitCleanup({ ok: true, reason: 'stop-before-start' });
      exitAfterFlush(0);
      return;
    }
    if (!spawned && !childError) {
      pendingStopReason = 'stop';
      return;
    }
    if (childError) {
      emitCleanup({ ok: true, reason: 'spawn-error' });
      exitAfterFlush(0);
      return;
    }
    void runCleanup('stop').then((res) => exitAfterFlush(res.ok ? 0 : 1));
  }
});

const onChannelClose = () => {
  hostGone = true;
  stdoutBroken = true;
  stderrBroken = true;
  if (abortPipeWait) abortPipeWait();
  if (!started) {
    pendingStopReason = 'host-gone';
    process.exit(0);
    return;
  }
  if (!spawned && !childError) {
    pendingStopReason = 'host-gone';
    return;
  }
  if (childError) {
    process.exit(0);
    return;
  }
  if (cleanupPromise) {
    void cleanupPromise.then((res) => process.exit(res.ok ? 0 : 1));
    return;
  }
  void runCleanup('host-gone').then((res) => process.exit(res.ok ? 0 : 1));
};
process.stdin.on('end', onChannelClose);
process.stdin.on('close', onChannelClose);
`;

export const WINDOWS_JOB_SUPERVISOR_SCRIPT = String.raw`
import ctypes
import ctypes.wintypes as wt
import json
import os
import struct
import subprocess
import sys
import threading
import time

k32 = ctypes.WinDLL('kernel32', use_last_error=True)
nt = ctypes.WinDLL('ntdll')

class JOBOBJECT_BASIC_ACCOUNTING_INFORMATION(ctypes.Structure):
    _fields_ = [
        ('TotalUserTime', ctypes.c_longlong),
        ('TotalKernelTime', ctypes.c_longlong),
        ('ThisPeriodTotalUserTime', ctypes.c_longlong),
        ('ThisPeriodTotalKernelTime', ctypes.c_longlong),
        ('TotalPageFaultCount', wt.DWORD),
        ('TotalProcesses', wt.DWORD),
        ('ActiveProcesses', wt.DWORD),
        ('TotalTerminatedProcesses', wt.DWORD),
    ]

class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ('PerProcessUserTimeLimit', ctypes.c_longlong),
        ('PerJobUserTimeLimit', ctypes.c_longlong),
        ('LimitFlags', wt.DWORD),
        ('MinimumWorkingSetSize', ctypes.c_size_t),
        ('MaximumWorkingSetSize', ctypes.c_size_t),
        ('ActiveProcessLimit', wt.DWORD),
        ('Affinity', ctypes.c_size_t),
        ('PriorityClass', wt.DWORD),
        ('SchedulingClass', wt.DWORD),
    ]

class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in (
        'ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount',
        'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount'
    )]

class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ('BasicLimitInformation', JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ('IoInfo', IO_COUNTERS),
        ('ProcessMemoryLimit', ctypes.c_size_t),
        ('JobMemoryLimit', ctypes.c_size_t),
        ('PeakProcessMemoryUsed', ctypes.c_size_t),
        ('PeakJobMemoryUsed', ctypes.c_size_t),
    ]

JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
JobObjectBasicAccountingInformation = 1
JobObjectExtendedLimitInformation = 9
CREATE_SUSPENDED = 0x00000004
CREATE_NO_WINDOW = 0x08000000

k32.CreateJobObjectW.restype = wt.HANDLE
k32.SetInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD]
k32.QueryInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD)]
k32.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
k32.TerminateJobObject.argtypes = [wt.HANDLE, wt.UINT]
k32.CloseHandle.argtypes = [wt.HANDLE]
nt.NtResumeProcess.argtypes = [wt.HANDLE]

out_lock = threading.Lock()
out_broken = False
stop_reason = None
stop_lock = threading.Lock()

def send_frame(kind, payload):
    global out_broken
    if out_broken:
        return
    if not isinstance(payload, (bytes, bytearray)):
        payload = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    header = struct.pack('>BI', kind, len(payload))
    with out_lock:
        if out_broken:
            return
        try:
            sys.stdout.buffer.write(header)
            if payload:
                sys.stdout.buffer.write(payload)
            sys.stdout.buffer.flush()
        except OSError:
            out_broken = True

def active_count(job):
    acct = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
    ok = k32.QueryInformationJobObject(job, JobObjectBasicAccountingInformation, ctypes.byref(acct), ctypes.sizeof(acct), None)
    if not ok:
        return None
    return acct.ActiveProcesses

def terminate_and_wait(job, timeout_sec=3.0):
    k32.TerminateJobObject(job, 1)
    deadline = time.monotonic() + timeout_sec
    while True:
        cnt = active_count(job)
        if cnt == 0:
            return True, None
        if cnt is None:
            return False, f'QueryInformationJobObject failed: {ctypes.get_last_error()}'
        if time.monotonic() >= deadline:
            return False, f'job still has {cnt} active processes'
        time.sleep(0.03)

def flush_and_hard_exit(code):
    try:
        sys.stdout.buffer.flush()
    except Exception:
        pass
    try:
        sys.stderr.buffer.flush()
    except Exception:
        pass
    # 跳过解释器 shutdown，避免阻塞在 sys.stdin.buffer.readline() 的守护线程引发 _enter_buffered_busy 崩溃。
    os._exit(code)

def main():
    global stop_reason
    first = sys.stdin.buffer.readline()
    if not first:
        return 0
    try:
        msg = json.loads(first.decode('utf-8'))
    except Exception as exc:
        send_frame(3, {'type': 'error', 'error': f'invalid start frame: {exc}'})
        return 1
    if msg.get('op') != 'start':
        send_frame(3, {'type': 'error', 'error': 'expected start op'})
        return 1

    job = k32.CreateJobObjectW(None, None)
    if not job:
        send_frame(3, {'type': 'error', 'error': f'CreateJobObjectW failed: {ctypes.get_last_error()}'})
        return 1
    try:
        ext = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        # 仅设置 KILL_ON_JOB_CLOSE，禁止 BREAKAWAY_OK / SILENT_BREAKAWAY_OK。
        ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ctypes.byref(ext), ctypes.sizeof(ext)):
            send_frame(3, {'type': 'error', 'error': f'SetInformationJobObject failed: {ctypes.get_last_error()}'})
            return 1
        try:
            proc = subprocess.Popen(
                [msg['shellPath'], '-c', msg['command']],
                cwd=msg['cwd'],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=CREATE_SUSPENDED | CREATE_NO_WINDOW,
            )
        except Exception as exc:
            send_frame(3, {'type': 'error', 'error': str(exc)})
            return 1

        if not k32.AssignProcessToJobObject(job, int(proc._handle)):
            err = ctypes.get_last_error()
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass
            send_frame(3, {'type': 'error', 'error': f'AssignProcessToJobObject failed: {err}'})
            return 1

        nt.NtResumeProcess(int(proc._handle))
        send_frame(3, {'type': 'started', 'pid': proc.pid, 'supervisorPid': os.getpid()})

        def pump(stream, kind):
            try:
                while True:
                    # read1 立即返回当前管道可读字节，避免短输出（如 dev server 就绪行）被凑满 16 KiB 才转发。
                    chunk = stream.read1(16384)
                    if not chunk:
                        break
                    send_frame(kind, chunk)
            except Exception:
                pass

        t_out = threading.Thread(target=pump, args=(proc.stdout, 1), daemon=True)
        t_err = threading.Thread(target=pump, args=(proc.stderr, 2), daemon=True)
        t_out.start()
        t_err.start()

        def watch_ctrl():
            global stop_reason
            reason = 'host-gone'
            try:
                while True:
                    line = sys.stdin.buffer.readline()
                    if not line:
                        reason = 'host-gone'
                        break
                    try:
                        cmd = json.loads(line.decode('utf-8'))
                    except Exception:
                        continue
                    if cmd.get('op') == 'stop':
                        reason = 'stop'
                        break
            except Exception:
                reason = 'host-gone'
            with stop_lock:
                if stop_reason is None:
                    stop_reason = reason
            k32.TerminateJobObject(job, 1)

        t_ctrl = threading.Thread(target=watch_ctrl, daemon=True)
        t_ctrl.start()

        rc = proc.wait()
        # 根进程退出后仍等待泵线程尽量排空，同时若仍有普通后代存活必须 TerminateJobObject 并确认归零。
        with stop_lock:
            reason = stop_reason
        if reason is not None:
            ok, err = terminate_and_wait(job, 3.0)
            t_out.join(timeout=0.5)
            t_err.join(timeout=0.5)
            send_frame(3, {'type': 'childExit', 'code': rc, 'signal': None})
            payload = {'type': 'cleanup', 'ok': ok, 'reason': reason}
            if err:
                payload['error'] = err
            send_frame(3, payload)
            return 0 if ok else 1

        cnt = active_count(job)
        if cnt is None:
            t_out.join(timeout=1.5)
            t_err.join(timeout=1.5)
            send_frame(3, {'type': 'childExit', 'code': rc, 'signal': None})
            send_frame(3, {'type': 'cleanup', 'ok': False, 'reason': 'natural', 'error': f'QueryInformationJobObject failed: {ctypes.get_last_error()}'})
            return 1

        if cnt > 0:
            ok, err = terminate_and_wait(job, 3.0)
        else:
            ok, err = True, None

        t_out.join(timeout=1.5)
        t_err.join(timeout=1.5)
        send_frame(3, {'type': 'childExit', 'code': rc, 'signal': None})
        payload = {'type': 'cleanup', 'ok': ok, 'reason': 'natural'}
        if err:
            payload['error'] = err
        send_frame(3, payload)
        return 0 if ok else 1
    finally:
        k32.CloseHandle(job)

flush_and_hard_exit(main())
`;

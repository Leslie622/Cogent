// 专用 .exe 入口：只改变目标子进程，不修改 Host、用户 PATH 或系统解释器。
using System;
using System.IO;
using System.Diagnostics;
using System.Text;
using System.Runtime.InteropServices;
using System.Threading;
class Entry {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimits { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits { public BasicLimits BasicLimitInformation; public IoCounters IoInfo; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimits limits, uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  // 先把 shim 自身加入 Job，再启动子进程，消除 Start→Assign 的逃逸窗口。
  // 句柄不继承、由 OS 在 shim 退出/被杀时关闭，KILL_ON_JOB_CLOSE 回收全部后代。
  static IntPtr job;
  static void OwnProcessTree() {
    job = CreateJobObject(IntPtr.Zero, null);
    var limits = new ExtendedLimits(); limits.BasicLimitInformation.LimitFlags = 0x2000;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) || !AssignProcessToJobObject(job, GetCurrentProcess()))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Cannot own runtime process tree");
  }
  static void PythonEnvironment(ProcessStartInfo p, string root) {
    p.EnvironmentVariables.Remove("PYTHONHOME");
    p.EnvironmentVariables.Remove("PIP_TARGET");
    p.EnvironmentVariables.Remove("PIP_PREFIX");
    p.EnvironmentVariables.Remove("PIP_USER");
    p.EnvironmentVariables["PYTHONNOUSERSITE"] = "1";
    p.EnvironmentVariables["PYTHONUTF8"] = "1";
    p.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"] = "1";
    p.EnvironmentVariables["PIP_CONSTRAINT"] = new Uri(Path.Combine(root, "constraints.txt")).AbsoluteUri;
  }
  static string EnsureOverlay(string root) {
    string core = Path.Combine(root, "python", "python.exe");
    string overlay = Path.GetFullPath(Environment.GetEnvironmentVariable("COGENT_PYTHON_OVERLAY") ?? Path.Combine(root, "overlay"));
    string marker = Path.Combine(overlay, ".cogent-core");
    string identity = core + "\n" + File.ReadAllText(Path.Combine(root, "lock-id")).Trim();
    Directory.CreateDirectory(Path.GetDirectoryName(overlay));
    FileStream gate = null;
    for (int attempt=0; gate==null; attempt++) {
      try { gate = new FileStream(overlay + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
      catch (IOException) { if (attempt >= 600) throw; Thread.Sleep(100); }
    }
    using (gate) {
      if (File.Exists(marker) && File.ReadAllText(marker) != identity) throw new Exception("Overlay belongs to another core/path; create a new version overlay");
      if (!File.Exists(marker)) {
        // 最终目录现场创建，绝不搬运带绝对路径的 venv。失败允许原位重建。
        var create = new ProcessStartInfo(core, "-m venv --system-site-packages --without-pip " + Quote(overlay)); create.UseShellExecute = false;
        PythonEnvironment(create, root);
        using (var child = Process.Start(create)) { child.WaitForExit(); if (child.ExitCode != 0) throw new Exception("Cannot create Python overlay venv"); }
        File.WriteAllText(marker, identity);
      }
      if (!File.ReadAllText(Path.Combine(overlay, "pyvenv.cfg")).Contains("include-system-site-packages = true")) throw new Exception("Invalid Python overlay configuration");
    }
    return Path.Combine(overlay, "Scripts", "python.exe");
  }
  static string Quote(string arg) {
    var b = new StringBuilder("\""); int slashes = 0;
    foreach (char ch in arg) {
      if (ch == '\\') { slashes++; continue; }
      if (ch == '"') { b.Append('\\', slashes * 2 + 1); b.Append(ch); slashes = 0; continue; }
      b.Append('\\', slashes); slashes = 0; b.Append(ch);
    }
    b.Append('\\', slashes * 2); b.Append('"'); return b.ToString();
  }
  static int Main(string[] args) {
    try {
      OwnProcessTree();
      string exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
      string root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(exe), ".."));
      bool python = Path.GetFileNameWithoutExtension(exe) == "cogent-python";
      string target = python ? EnsureOverlay(root) : (Environment.GetEnvironmentVariable("COGENT_NODE") ?? Path.GetFullPath(Path.Combine(root, "..", "..", "win-x64", "bin", "node.exe")));
      var p = new ProcessStartInfo(target); p.UseShellExecute = false;
      var command = new StringBuilder();
      if (!python) {
        string tools = Path.Combine(root, "node-tools");
        p.EnvironmentVariables["NODE_PATH"] = Path.Combine(tools, "node_modules");
        command.Append("--import ").Append(Quote(new Uri(Path.Combine(tools, "esm-register.mjs")).AbsoluteUri)).Append(' ');
      } else {
        PythonEnvironment(p, root);
      }
      foreach (string arg in args) command.Append(Quote(arg)).Append(' ');
      p.Arguments = command.ToString();
      using (var child = Process.Start(p)) { child.WaitForExit(); return child.ExitCode; }
    } catch (Exception e) { Console.Error.WriteLine("Cogent runtime: " + e.Message); return 127; }
  }
}

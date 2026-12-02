// 专用 .exe 入口（cogent-node / cogent-python / cogent-office）：
// 只改变目标子进程，不修改 Host、用户 PATH 或系统解释器；常态只读直跑核心，仅按需懒初始化用户区 overlay。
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

  static readonly string[] StrippedPipVars = new string[] {
    "PYTHONHOME",
    "PIP_TARGET",
    "PIP_PREFIX",
    "PIP_USER",
    "PIP_ISOLATED",
    "PIP_REQUIRE_VIRTUALENV",
    "PIP_BREAK_SYSTEM_PACKAGES",
    "PIP_NO_INDEX",
    "PIP_FIND_LINKS",
    "PIP_CONFIG_FILE",
    "PIP_CONSTRAINT"
  };

  static void PythonEnvironment(ProcessStartInfo p, string root) {
    foreach (string key in StrippedPipVars) p.EnvironmentVariables.Remove(key);
    p.EnvironmentVariables["PYTHONNOUSERSITE"] = "1";
    p.EnvironmentVariables["PYTHONUTF8"] = "1";
    p.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"] = "1";
    // Windows 下 Python os.devnull 为精确小写 "nul"，pip/_internal/configuration.py:257 精确比对 [os.devnull] 才跳过全部系统/用户 pip.ini。
    p.EnvironmentVariables["PIP_CONFIG_FILE"] = "nul";
    p.EnvironmentVariables["PIP_CONSTRAINT"] = new Uri(Path.Combine(root, "constraints.txt")).AbsoluteUri;
    string fonts = Path.Combine(root, "fonts");
    if (string.IsNullOrEmpty(p.EnvironmentVariables["COGENT_OFFICE_FONTS_DIR"]) && Directory.Exists(fonts)) {
      p.EnvironmentVariables["COGENT_OFFICE_FONTS_DIR"] = fonts;
    }
  }

  static bool NeedsOverlayWrite(string[] args) {
    for (int i = 0; i < args.Length; i++) {
      string a = args[i];
      if (a == "--") break;
      if (a == "-c") break;
      string mod = null;
      int nextIdx = i + 1;
      if (a == "-m" && i + 1 < args.Length) { mod = args[i + 1]; nextIdx = i + 2; }
      else if (a.StartsWith("-m") && a.Length > 2) { mod = a.Substring(2); nextIdx = i + 1; }
      if (mod != null) {
        if (!string.Equals(mod, "pip", StringComparison.OrdinalIgnoreCase)) return false;
        for (int j = nextIdx; j < args.Length; j++) {
          string sub = args[j];
          if (sub.StartsWith("-")) continue;
          return string.Equals(sub, "install", StringComparison.OrdinalIgnoreCase)
              || string.Equals(sub, "uninstall", StringComparison.OrdinalIgnoreCase);
        }
        return false;
      }
      if (!a.StartsWith("-")) break;
    }
    return false;
  }

  static string ResolveOverlayPath(string lockId) {
    string fromEnv = Environment.GetEnvironmentVariable("COGENT_PYTHON_OVERLAY");
    if (!string.IsNullOrWhiteSpace(fromEnv)) return Path.GetFullPath(fromEnv);
    string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    return Path.GetFullPath(Path.Combine(localAppData, "Cogent", "runtime-overlay", lockId));
  }

  static int RunVenv(string core, string root, string venvArgs) {
    var create = new ProcessStartInfo(core, venvArgs);
    create.UseShellExecute = false;
    PythonEnvironment(create, root);
    using (var child = Process.Start(create)) { child.WaitForExit(); return child.ExitCode; }
  }

  static void CleanStaleVenvAnchors(string overlay) {
    string cfg = Path.Combine(overlay, "pyvenv.cfg");
    if (File.Exists(cfg)) File.Delete(cfg);
    string scripts = Path.Combine(overlay, "Scripts");
    if (Directory.Exists(scripts)) {
      foreach (string exe in Directory.GetFiles(scripts, "python*.exe")) {
        File.Delete(exe);
      }
    }
  }

  static string EnsureOverlay(string root, string core, string lockId, string overlay) {
    string marker = Path.Combine(overlay, ".cogent-core");
    string identity = core + "\n" + lockId;
    Directory.CreateDirectory(Path.GetDirectoryName(overlay));
    FileStream gate = null;
    for (int attempt = 0; gate == null; attempt++) {
      try { gate = new FileStream(overlay + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
      catch (IOException) { if (attempt >= 600) throw; Thread.Sleep(100); }
    }
    using (gate) {
      if (File.Exists(marker)) {
        string raw = File.ReadAllText(marker);
        if (raw != identity) {
          string[] lines = raw.Replace("\r\n", "\n").Split('\n');
          string savedLockId = lines.Length >= 2 ? lines[1].Trim() : "";
          if (savedLockId != lockId) {
            throw new Exception("Overlay belongs to another toolchain version (lockId mismatch)");
          }
          // 同 lockId 换安装目录重装：保留 site-packages 与已装 CLI 脚本，清理旧锚点后原地重定位。
          bool relocated = false;
          try {
            CleanStaleVenvAnchors(overlay);
            int code = RunVenv(core, root, "-m venv --system-site-packages --without-pip --upgrade " + Quote(overlay));
            string cfgPath = Path.Combine(overlay, "pyvenv.cfg");
            if (code == 0 && File.Exists(cfgPath) && File.ReadAllText(cfgPath).Contains("include-system-site-packages = true")) {
              File.WriteAllText(marker, identity);
              relocated = true;
            }
          } catch {
            relocated = false;
          }
          if (!relocated) {
            if (Directory.Exists(overlay)) Directory.Delete(overlay, true);
            int code = RunVenv(core, root, "-m venv --system-site-packages --without-pip " + Quote(overlay));
            if (code != 0) throw new Exception("Cannot rebuild Python overlay venv after relocation");
            File.WriteAllText(marker, identity);
          }
        }
      } else {
        // 首次懒初始化（或在缺失 marker 的半成品目录安全重建）
        if (Directory.Exists(overlay)) Directory.Delete(overlay, true);
        int code = RunVenv(core, root, "-m venv --system-site-packages --without-pip " + Quote(overlay));
        if (code != 0) throw new Exception("Cannot create Python overlay venv");
        File.WriteAllText(marker, identity);
      }
      string pyvenv = Path.Combine(overlay, "pyvenv.cfg");
      if (!File.Exists(pyvenv) || !File.ReadAllText(pyvenv).Contains("include-system-site-packages = true")) {
        throw new Exception("Invalid Python overlay configuration");
      }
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
      string name = Path.GetFileNameWithoutExtension(exe).ToLowerInvariant();
      string nodeBin = Environment.GetEnvironmentVariable("COGENT_NODE") ?? Path.GetFullPath(Path.Combine(root, "..", "..", "win-x64", "bin", "node.exe"));

      string target;
      var p = new ProcessStartInfo();
      p.UseShellExecute = false;
      var command = new StringBuilder();

      bool isPip = name == "pip" || name == "pip3";
      if (isPip) {
        string[] forwarded = new string[args.Length + 2];
        forwarded[0] = "-m"; forwarded[1] = "pip";
        Array.Copy(args, 0, forwarded, 2, args.Length);
        args = forwarded;
      }
      if (name == "cogent-python" || name == "python" || name == "python3" || isPip) {
        string core = Path.Combine(root, "python", "python.exe");
        string lockId = File.ReadAllText(Path.Combine(root, "lock-id")).Trim();
        string overlay = ResolveOverlayPath(lockId);
        bool overlayPresent = File.Exists(Path.Combine(overlay, ".cogent-core")) || File.Exists(Path.Combine(overlay, "pyvenv.cfg"));
        target = (overlayPresent || NeedsOverlayWrite(args)) ? EnsureOverlay(root, core, lockId, overlay) : core;
        PythonEnvironment(p, root);
      } else if (name == "cogent-office") {
        target = nodeBin;
        string fonts = Path.Combine(root, "fonts");
        if (string.IsNullOrEmpty(p.EnvironmentVariables["COGENT_OFFICE_FONTS_DIR"]) && Directory.Exists(fonts)) {
          p.EnvironmentVariables["COGENT_OFFICE_FONTS_DIR"] = fonts;
        }
        command.Append(Quote(Path.Combine(root, "office-entry.mjs"))).Append(' ');
      } else if (name == "cogent-node" || name == "node") {
        target = nodeBin;
        string tools = Path.Combine(root, "node-tools");
        p.EnvironmentVariables["NODE_PATH"] = Path.Combine(tools, "node_modules");
        command.Append("--import ").Append(Quote(new Uri(Path.Combine(tools, "esm-register.mjs")).AbsoluteUri)).Append(' ');
      }

      else { throw new Exception("Unsupported runtime entry: " + name); }

      p.FileName = target;
      foreach (string arg in args) command.Append(Quote(arg)).Append(' ');
      p.Arguments = command.ToString();
      using (var child = Process.Start(p)) { child.WaitForExit(); return child.ExitCode; }
    } catch (Exception e) { Console.Error.WriteLine("Cogent runtime: " + e.Message); return 127; }
  }
}

/**
 * Windows 系统关联查询/启动脚本（PowerShell 内联 C#，随包只用系统自带组件）。
 *
 * 枚举与启动都走 Shell 的关联处理器：`SHAssocEnumHandlers` 给出与资源管理器
 * 「打开方式」同一批 handler，`IAssocHandler::Invoke` 由 Shell 激活（覆盖 UWP/DelegateExecute），
 * 因此不读注册表 command、不拼命令行。文件路径与选中 handler 经环境变量传入，不插值进源码。
 *
 * 输出走 UTF-8 JSON；图标在查询进程内批量提取，PNG 上限 64 KiB，失败返回 null，
 * 不回退成普通 exe 图标（可能与应用资源不符）。
 */
const CSHARP = `
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

[ComImport, Guid("973810AE-9599-4B88-9E4D-6EE98C9552DA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEnumAssocHandlers {
  [PreserveSig] int Next(uint count, [MarshalAs(UnmanagedType.Interface)] out IAssocHandler handler, out uint fetched);
}
[ComImport, Guid("F04061AC-1659-4A3F-A954-775AA57FC083"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAssocHandler {
  [PreserveSig] int GetName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int GetUIName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] out string path, out int index);
  [PreserveSig] int IsRecommended();
  [PreserveSig] int MakeDefault([MarshalAs(UnmanagedType.LPWStr)] string description);
  [PreserveSig] int Invoke([MarshalAs(UnmanagedType.Interface)] IDataObject data);
}
[ComImport, Guid("71E806FB-8DEE-46FC-BF8C-7748A8A1AE13"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IObjectWithProgID {
  [PreserveSig] int SetProgID([MarshalAs(UnmanagedType.LPWStr)] string id);
  [PreserveSig] int GetProgID([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("36DB0196-9665-46D1-9BA7-D3709EECF9ED"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IObjectWithAppUserModelID {
  [PreserveSig] int SetAppID([MarshalAs(UnmanagedType.LPWStr)] string id);
  [PreserveSig] int GetAppID([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("4E530B0A-E611-4C77-A3AC-9031D022281B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IApplicationAssociationRegistration {
  [PreserveSig] int QueryCurrentDefault([MarshalAs(UnmanagedType.LPWStr)] string query, int type, int level, [MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
  [PreserveSig] int BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IDataObject data);
}

public class FileAppRecord {
  public string key;
  public string identity;
  public string name;
  public string iconDataUrl;
  public string progId;
  public string appId;
  public bool isDefault;
}
public class DefaultAssociation {
  public string progId;
  public string appId;
  public string executable;
}
public class FileApplicationQuery {
  public List<FileAppRecord> applications = new List<FileAppRecord>();
  public DefaultAssociation defaultAssociation;
}

public static class IconReader {
  const int Size = 48;
  [DllImport("shell32.dll", EntryPoint = "SHDefExtractIconW", CharSet = CharSet.Unicode)]
  static extern int SHDefExtractIcon(string file, int index, uint flags, out IntPtr large, out IntPtr small, uint size);
  [DllImport("shlwapi.dll", EntryPoint = "SHLoadIndirectString", CharSet = CharSet.Unicode)]
  static extern int SHLoadIndirectString(string source, StringBuilder output, uint length, IntPtr reserved);
  [DllImport("user32.dll")]
  static extern bool DestroyIcon(IntPtr icon);

  static string Encode(System.Drawing.Image image) {
    using (var output = new MemoryStream()) {
      image.Save(output, System.Drawing.Imaging.ImageFormat.Png);
      if (output.Length > 65536) return null;
      return "data:image/png;base64," + Convert.ToBase64String(output.ToArray());
    }
  }
  static string FromResource(string path, int index) {
    IntPtr large = IntPtr.Zero, small = IntPtr.Zero;
    try {
      if (SHDefExtractIcon(path, index, 0, out large, out small, Size | (16u << 16)) != 0 || large == IntPtr.Zero) return null;
      using (var icon = (System.Drawing.Icon)System.Drawing.Icon.FromHandle(large).Clone())
      using (var bitmap = icon.ToBitmap()) return Encode(bitmap);
    } finally {
      if (large != IntPtr.Zero) DestroyIcon(large);
      if (small != IntPtr.Zero && small != large) DestroyIcon(small);
    }
  }
  public static string Read(string raw, int index) {
    try {
      if (String.IsNullOrWhiteSpace(raw)) return null;
      string path = raw.Trim();
      if (path.StartsWith("@", StringComparison.Ordinal)) {
        var resolved = new StringBuilder(32768);
        if (SHLoadIndirectString(path, resolved, (uint)resolved.Capacity, IntPtr.Zero) != 0) return null;
        path = resolved.ToString();
      }
      path = Environment.ExpandEnvironmentVariables(path);
      if (path.Length < 3 || !Char.IsLetter(path[0]) || path[1] != ':' || (path[2] != '\\\\' && path[2] != '/')) return null;
      if (!File.Exists(path)) return null;
      string extension = Path.GetExtension(path).ToLowerInvariant();
      if (extension == ".exe" || extension == ".dll" || extension == ".icl" || extension == ".ico") return FromResource(path, index);
      if (new FileInfo(path).Length > 8 * 1024 * 1024) return null;
      using (var source = System.Drawing.Image.FromFile(path)) {
        if (source.Width < 1 || source.Height < 1 || source.Width > 1024 || source.Height > 1024) return null;
        using (var bitmap = new System.Drawing.Bitmap(Size, Size, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) {
          using (var graphics = System.Drawing.Graphics.FromImage(bitmap)) {
            graphics.Clear(System.Drawing.Color.Transparent);
            graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            double scale = Math.Min((double)Size / source.Width, (double)Size / source.Height);
            int width = Math.Max(1, (int)Math.Round(source.Width * scale));
            int height = Math.Max(1, (int)Math.Round(source.Height * scale));
            graphics.DrawImage(source, (Size - width) / 2, (Size - height) / 2, width, height);
          }
          return Encode(bitmap);
        }
      }
    } catch { return null; }
  }
}

public static class NativeFileApps {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHAssocEnumHandlers(string extension, uint filter, out IEnumAssocHandlers handlers);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  static extern uint AssocQueryString(uint flags, uint kind, string assoc, string extra, StringBuilder output, ref uint length);

  static string Association(string progId, uint kind) {
    if (String.IsNullOrWhiteSpace(progId)) return null;
    uint length = 32768;
    var value = new StringBuilder((int)length);
    return AssocQueryString(0, kind, progId, null, value, ref length) == 0 ? value.ToString() : null;
  }
  static DefaultAssociation EffectiveDefault(string extension) {
    object registration = null;
    try {
      registration = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("591209C7-767B-42B2-9FBA-44EE4615F2C7")));
      string progId;
      // AL_EFFECTIVE = 1：Shell 实际会打开的关联，UserChoice 注册值可能没有生效。
      if (((IApplicationAssociationRegistration)registration).QueryCurrentDefault(extension, 0, 1, out progId) != 0 || String.IsNullOrWhiteSpace(progId)) return null;
      return new DefaultAssociation { progId = progId, appId = Association(progId, 21), executable = Association(progId, 2) };
    } catch { return null; }
    finally { if (registration != null) Marshal.ReleaseComObject(registration); }
  }
  static string ProgIdOf(IAssocHandler handler) {
    try { string value; return ((IObjectWithProgID)handler).GetProgID(out value) == 0 ? value : null; } catch { return null; }
  }
  static string AppIdOf(IAssocHandler handler) {
    try { string value; return ((IObjectWithAppUserModelID)handler).GetAppID(out value) == 0 ? value : null; } catch { return null; }
  }

  public static FileApplicationQuery Query(string path, bool includeIcons) {
    var result = new FileApplicationQuery();
    string extension = Path.GetExtension(path);
    if (String.IsNullOrEmpty(extension)) return result;
    result.defaultAssociation = EffectiveDefault(extension);
    IEnumAssocHandlers handlers;
    if (SHAssocEnumHandlers(extension, 1, out handlers) < 0 || handlers == null) return result;
    try {
      IAssocHandler handler; uint fetched;
      while (handlers.Next(1, out handler, out fetched) == 0 && fetched == 1) {
        try {
          string key, name, icon; int index;
          if (handler.GetName(out key) < 0 || handler.GetUIName(out name) < 0) continue;
          int iconResult = handler.GetIconLocation(out icon, out index);
          if (String.IsNullOrEmpty(key) || String.IsNullOrEmpty(name)) continue;
          result.applications.Add(new FileAppRecord {
            key = key,
            name = name,
            identity = File.Exists(key) ? "windows-executable:" + Path.GetFullPath(key).ToLowerInvariant() : "windows-handler:" + key.ToLowerInvariant(),
            iconDataUrl = includeIcons && iconResult == 0 ? IconReader.Read(icon, index) : null,
            progId = ProgIdOf(handler),
            appId = AppIdOf(handler),
            isDefault = false
          });
        } finally { Marshal.ReleaseComObject(handler); }
      }
    } finally { Marshal.ReleaseComObject(handlers); }
    return result;
  }

  public static void Open(string path, string selected) {
    path = Path.GetFullPath(path);
    IEnumAssocHandlers handlers;
    Marshal.ThrowExceptionForHR(SHAssocEnumHandlers(Path.GetExtension(path), 1, out handlers));
    try {
      IAssocHandler handler; uint fetched;
      while (handlers.Next(1, out handler, out fetched) == 0 && fetched == 1) {
        try {
          string key;
          if (handler.GetName(out key) < 0 || !String.Equals(key, selected, StringComparison.Ordinal)) continue;
          var itemId = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
          IShellItem item;
          Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref itemId, out item));
          try {
            var handlerId = new Guid("B8C0BD9F-ED24-455C-83E6-D5390C4FE8C4");
            var dataId = new Guid("0000010E-0000-0000-C000-000000000046");
            IDataObject data;
            Marshal.ThrowExceptionForHR(item.BindToHandler(IntPtr.Zero, ref handlerId, ref dataId, out data));
            try { Marshal.ThrowExceptionForHR(handler.Invoke(data)); }
            finally { Marshal.ReleaseComObject(data); }
          } finally { Marshal.ReleaseComObject(item); }
          return;
        } finally { Marshal.ReleaseComObject(handler); }
      }
      throw new InvalidOperationException("application_not_available");
    } finally { Marshal.ReleaseComObject(handlers); }
  }
}
`

/** 压缩成单行脚本：`-EncodedCommand` 的总长受 Windows 命令行上限约束。 */
export const WINDOWS_FILE_APP_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
${CSHARP}
'@
if ($env:COGENT_FILE_APP_ACTION -eq 'open') {
  [NativeFileApps]::Open($env:COGENT_FILE_APP_PATH, $env:COGENT_FILE_APP_HANDLER)
} else {
  $result = [NativeFileApps]::Query($env:COGENT_FILE_APP_PATH, ($env:COGENT_FILE_APP_INCLUDE_ICONS -ne '0'))
  ConvertTo-Json -InputObject $result -Depth 6 -Compress
}
`.split('\n').map(line => line.trim()).filter(line => line.length > 0).join('\n')
